/**
 * A site adding or deleting a certificate asks every time and names it (services/certificateCalls.ts, b-Aware 908).
 *
 * Real LocalWalletPermissionsManager with an in-memory grant store, wrapped as initWallet.ts wraps it (reserved
 * protocols → cross-site → shared-key signing). The sheet is the callback, answering the way background.ts does: a
 * "once:" request with oneUseGrant, anything else with a standing grant.
 */
import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { oneUseGrant } from './oneShotGrant';
import { guardCrossSiteSigning } from './crossSiteSignGuard';
import { guardReservedProtocols } from './reservedProtocols';
import { guardSharedKeySigning, isOneUseRequestID } from './sharedKeySigning';
import {
  CERTIFICATE_CALL_INVALID,
  certificateCallInfoOf,
  certificateProtocolID,
  type CertificateCallInfo,
} from './certificateCalls';
import { buildSheetModel, isCertificateDelete, type BundleRequest } from './permissionBundle';
import { approvalKindForSheet } from './approvalKind';

const ADMIN = 'admin.bwalletx.invalid';
const SITE = 'cert-app.example';
const TYPE = 'z40BOInXkI8m7f/wBrv4MJ09bZfzZbTj2fJqCtONqCY=';
const CERTIFIER = PrivateKey.fromRandom().toPublicKey().toString();
const OTHER_CERTIFIER = PrivateKey.fromRandom().toPublicKey().toString();

type Req = BundleRequest & { certificateCall?: CertificateCallInfo };
type CertWallet = {
  acquireCertificate: (a: unknown, o?: string) => Promise<unknown>;
  relinquishCertificate: (a: unknown, o?: string) => Promise<unknown>;
};

const setup = (opts: { guard?: boolean; answer?: (r: Req, n: number) => boolean } = {}) => {
  const store = new InMemoryPermissionStore();
  const made: { method: string; args: unknown }[] = [];
  const underlying = {
    acquireCertificate: async (a: unknown) => (made.push({ method: 'acquireCertificate', args: a }), { type: TYPE }),
    relinquishCertificate: async (a: unknown) => (
      made.push({ method: 'relinquishCertificate', args: a }),
      { relinquished: true }
    ),
    listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
  };
  const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
  const sheets: Req[] = [];
  const answer = opts.answer ?? (() => true);
  mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
    sheets.push(r);
    if (!answer(r, sheets.length)) return void (await mgr.denyPermission(r.requestID));
    await mgr.grantPermission(
      isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry: 0 },
    );
  }) as never);
  const inner = opts.guard === false ? mgr : guardSharedKeySigning(mgr, { adminOriginator: ADMIN });
  const wallet = guardReservedProtocols(guardCrossSiteSigning(inner, ADMIN), ADMIN) as unknown as CertWallet;
  return { store, wallet, sheets, made };
};

const del = (serialNumber = 'c2VyaWFsLW9uZQ==', certifier = CERTIFIER) => ({ type: TYPE, certifier, serialNumber });
const add = (certifier = CERTIFIER) => ({
  type: TYPE,
  certifier,
  acquisitionProtocol: 'direct',
  serialNumber: 'c2VyaWFsLXR3bw==',
  fields: { name: 'x', email: 'y' },
  keyringForSubject: {},
  revocationOutpoint: '00'.repeat(32) + '.0',
  signature: '00',
});

describe('a certificate add or delete asks every time', () => {
  test('control, the old wiring: one approval, then another delete of that type goes through with no sheet', async () => {
    const { wallet, sheets, made } = setup({ guard: false });
    await wallet.relinquishCertificate(del(), SITE);
    await wallet.relinquishCertificate(del('b3RoZXI=', OTHER_CERTIFIER), SITE);
    expect(sheets.length).toBe(1); // the type-only grant this fix stops
    expect(made.length).toBe(2);
  });

  test('every delete is its own one-use request naming the certificate, and a No refuses the second', async () => {
    const { wallet, sheets, made } = setup({ answer: (_r, n) => n === 1 });
    await wallet.relinquishCertificate(del(), SITE);
    await expect(wallet.relinquishCertificate(del('b3RoZXI=', OTHER_CERTIFIER), SITE)).rejects.toThrow(
      'Permission denied',
    );
    expect(sheets.length).toBe(2);
    expect(made.length).toBe(1);
    expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
    expect(sheets[1].certificateCall).toEqual({
      call: 'relinquish',
      type: TYPE,
      certifier: OTHER_CERTIFIER,
      serialNumber: 'b3RoZXI=',
    });
  });

  test('every add asks too, and names the certifier and the field names (never their values)', async () => {
    const { wallet, sheets, made } = setup();
    await wallet.acquireCertificate(add(), SITE);
    await wallet.acquireCertificate(add(OTHER_CERTIFIER), SITE);
    expect(sheets.length).toBe(2);
    expect(made.length).toBe(2);
    expect(sheets[1].certificateCall).toEqual({
      call: 'acquire',
      type: TYPE,
      certifier: OTHER_CERTIFIER,
      serialNumber: 'c2VyaWFsLXR3bw==',
      acquisitionProtocol: 'direct',
      fields: ['name', 'email'],
    });
  });

  test('a stored type-only grant (sheet or manifest, in the toolbox shape) never answers', async () => {
    const { wallet, store, sheets } = setup();
    for (const call of ['acquire', 'relinquish'] as const) {
      const [level, name] = certificateProtocolID({ call, type: TYPE, certifier: CERTIFIER });
      await store.putGrant({
        key: {
          type: 'protocol',
          originator: SITE,
          privileged: false,
          protocolLevel: level,
          protocolName: name,
          counterparty: '',
        },
        expiry: 0,
        grantedAt: Date.now(),
      });
    }
    await wallet.acquireCertificate(add(), SITE);
    await wallet.relinquishCertificate(del(), SITE);
    expect(sheets.length).toBe(2);
    expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
  });

  test('the one-use answer stores nothing', async () => {
    const { wallet, store } = setup();
    await wallet.acquireCertificate(add(), SITE);
    await wallet.relinquishCertificate(del(), SITE);
    expect(await store.listGrants({ type: 'protocol' })).toEqual([]);
  });

  test("the wallet's own calls (admin) are unchanged: no sheet", async () => {
    const { wallet, sheets, made } = setup();
    await wallet.acquireCertificate(add(), ADMIN);
    await wallet.relinquishCertificate(del(), ADMIN);
    expect(sheets.length).toBe(0);
    expect(made.length).toBe(2);
  });

  test('a call the sheet cannot name is refused before any sheet, never left to a stored grant', async () => {
    const { wallet, sheets, made } = setup();
    await expect(wallet.relinquishCertificate({ type: TYPE, certifier: CERTIFIER }, SITE)).rejects.toThrow(
      CERTIFICATE_CALL_INVALID,
    );
    await expect(wallet.acquireCertificate({ ...add(), certifier: 5 }, SITE)).rejects.toThrow(CERTIFICATE_CALL_INVALID);
    await expect(wallet.relinquishCertificate({ ...del(), type: 'x'.repeat(201) }, SITE)).rejects.toThrow(
      CERTIFICATE_CALL_INVALID,
    );
    expect(sheets.length).toBe(0);
    expect(made.length).toBe(0);
  });
});

describe('review of #700: what the sheet shows is what the call does', () => {
  const issuance = (certifierUrl?: unknown) => ({
    type: TYPE,
    certifier: CERTIFIER,
    acquisitionProtocol: 'issuance',
    ...(certifierUrl === undefined ? {} : { certifierUrl }),
    fields: { name: 'x' },
  });

  test('an issuance names the host the wallet signs in to; without an https certifierUrl it is refused', async () => {
    const { wallet, sheets, made } = setup();
    await wallet.acquireCertificate(issuance('https://certs.example.com/issue'), SITE);
    expect(sheets[0].certificateCall?.certifierHost).toBe('certs.example.com');
    const model = buildSheetModel({ originator: SITE, items: [sheets[0] as BundleRequest] });
    expect(model.lines[0].text).toContain('issued by certs.example.com');
    expect(model.lines[0].detail).toContain('signs in to certs.example.com');
    for (const bad of [undefined, 'http://certs.example.com', 'not a url', 7])
      await expect(wallet.acquireCertificate(issuance(bad), SITE)).rejects.toThrow(CERTIFICATE_CALL_INVALID);
    await expect(wallet.acquireCertificate({ ...add(), acquisitionProtocol: 'other' }, SITE)).rejects.toThrow(
      CERTIFICATE_CALL_INVALID,
    );
    expect(sheets.length).toBe(1);
    expect(made.length).toBe(1);
  });

  test('a field list the sheet cannot show whole is refused, never shown cut short', async () => {
    const { wallet, sheets, made } = setup();
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, 'v']));
    await expect(wallet.acquireCertificate({ ...add(), fields: many }, SITE)).rejects.toThrow(CERTIFICATE_CALL_INVALID);
    await expect(wallet.acquireCertificate({ ...add(), fields: { ['n'.repeat(65)]: 'v' } }, SITE)).rejects.toThrow(
      CERTIFICATE_CALL_INVALID,
    );
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, 'v']));
    await wallet.acquireCertificate({ ...add(), fields: twenty }, SITE);
    expect(sheets.length).toBe(1);
    expect(sheets[0].certificateCall?.fields).toHaveLength(20);
    expect(made.length).toBe(1);
  });

  test('a value padded with spaces is refused (the sheet would show it trimmed, the call would not)', async () => {
    const { wallet, sheets, made } = setup();
    await expect(wallet.relinquishCertificate({ ...del(), type: ` ${TYPE}` }, SITE)).rejects.toThrow(
      CERTIFICATE_CALL_INVALID,
    );
    await expect(wallet.relinquishCertificate({ ...del(), serialNumber: 'abc ' }, SITE)).rejects.toThrow(
      CERTIFICATE_CALL_INVALID,
    );
    expect(sheets.length).toBe(0);
    expect(made.length).toBe(0);
  });

  test('privileged goes on exactly as the sheet showed it (a truthy non-true is not privileged)', async () => {
    const { wallet, sheets, made } = setup();
    await wallet.relinquishCertificate({ ...del(), privileged: 'yes' }, SITE);
    expect(sheets[0].privileged).toBe(false);
    expect((made[0].args as { privileged: unknown }).privileged).toBe(false);
    await wallet.relinquishCertificate({ ...del(), privileged: true }, SITE);
    expect((made[1].args as { privileged: unknown }).privileged).toBe(true);
  });
});

describe('the sheet names the certificate and is never pre-ticked', () => {
  const req = (info: CertificateCallInfo, id = 'once:x:1'): BundleRequest => ({
    requestID: id,
    type: 'protocol',
    originator: SITE,
    protocolID: certificateProtocolID(info),
    counterparty: '',
    usageType: 'generic',
    oneUse: true,
    oneUseCall: info.call === 'acquire' ? 'acquireCertificate' : 'relinquishCertificate',
    certificateCall: info,
  });

  test('a delete: its own words, the whole type, certifier and serial under details, the careful card', () => {
    const info = certificateCallInfoOf('relinquishCertificate', del())!;
    const model = buildSheetModel({ originator: SITE, items: [req(info)] });
    expect(model.lines[0].text).toBe(
      `Delete one certificate (type ${TYPE.slice(0, 12)}…) from your wallet for ${SITE}. It can't be undone`,
    );
    expect(model.lines[0].detail).toContain(TYPE);
    expect(model.lines[0].detail).toContain(CERTIFIER);
    expect(model.lines[0].detail).toContain('c2VyaWFsLW9uZQ==');
    expect(model.lines[0].checked).toBe(false);
    expect(model.lines[0].risky).toBe(true);
    expect(model.lines[0].once).toBeUndefined();
    expect(approvalKindForSheet(model)).toBe('careful');
    expect(isCertificateDelete(req(info))).toBe(true);
  });

  test('an add: its own words, field names under details, the careful card', () => {
    const info = certificateCallInfoOf('acquireCertificate', add())!;
    const model = buildSheetModel({ originator: SITE, items: [req(info)] });
    expect(model.lines[0].text).toBe(`Add one certificate (type ${TYPE.slice(0, 12)}…) to your wallet for ${SITE}`);
    expect(model.lines[0].detail).toContain('fields: name, email');
    expect(model.lines[0].detail).not.toContain('"y"');
    expect(approvalKindForSheet(model)).toBe('careful');
    expect(isCertificateDelete(req(info))).toBe(false);
  });

  test('a request the manager raised itself still reads as a certificate, not as "keys"', () => {
    const r: BundleRequest = {
      requestID: 'proto:x',
      type: 'protocol',
      originator: SITE,
      protocolID: [1, `certificate relinquishment ${TYPE}`],
      counterparty: 'self',
      usageType: 'generic',
    };
    const model = buildSheetModel({ originator: SITE, items: [r] });
    expect(model.lines[0].text).toContain('Delete one certificate');
    expect(model.lines[0].text).not.toContain('keys');
    expect(model.lines[0].checked).toBe(false);
  });
});
