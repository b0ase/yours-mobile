/**
 * Key linkage reveals (BRC-69) ask every time, say what they reveal, and are recorded (services/keyLinkage.ts).
 *
 * Craig Wright, wallet privacy, 5 Dec 2026: "Disclosure of a counterparty-wide shared secret is much more
 * consequential... The wallet should explain that scope before authorisation and record the disclosure. Information
 * already given to an auditor cannot be cryptographically recalled by revoking a permission later."
 *
 * Real LocalWalletPermissionsManager over a ProtoWallet with an in-memory grant store, wrapped as initWallet.ts wraps
 * it (reserved protocols → cross-site → shared-key signing). The sheet is the callback, answering the way
 * background.ts does: a "once:" request with oneUseGrant, anything else with a standing grant.
 */
import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { oneUseGrant } from './oneShotGrant';
import { guardCrossSiteSigning } from './crossSiteSignGuard';
import { guardReservedProtocols } from './reservedProtocols';
import { guardSharedKeySigning, isOneUseRequestID, LINKAGE_INVALID } from './sharedKeySigning';
import {
  disclosureText,
  keyLinkInfoOf,
  keyLinkLineText,
  linkageProtocolID,
  type KeyLinkDisclosure,
  type KeyLinkInfo,
} from './keyLinkage';
import { buildSheetModel, isRiskyRequest, type BundleRequest } from './permissionBundle';
import { approvalKindForSheet } from './approvalKind';
import { MAX_DISCLOSURES, mergeConnections, recordDisclosure } from '../mobile/wallet/connectionLog';

const ADMIN = 'admin.bwalletx.invalid';
const SITE = 'auditor-app.example';
const VERIFIER = PrivateKey.fromRandom().toPublicKey().toString();
const BOB = PrivateKey.fromRandom().toPublicKey().toString();

type Req = BundleRequest & { linkage?: KeyLinkInfo };
type Revealer = {
  revealCounterpartyKeyLinkage: (a: unknown, o?: string) => Promise<Record<string, unknown>>;
  revealSpecificKeyLinkage: (a: unknown, o?: string) => Promise<Record<string, unknown>>;
};

const setup = (opts: { guard?: boolean; answer?: (r: Req, n: number) => boolean } = {}) => {
  const store = new InMemoryPermissionStore();
  const keys = new ProtoWallet(PrivateKey.fromRandom());
  const underlying = {
    getPublicKey: (a: never, o?: string) => keys.getPublicKey(a, o),
    createSignature: (a: never, o?: string) => keys.createSignature(a, o),
    revealCounterpartyKeyLinkage: (a: never, o?: string) => keys.revealCounterpartyKeyLinkage(a, o),
    revealSpecificKeyLinkage: (a: never, o?: string) => keys.revealSpecificKeyLinkage(a, o),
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
  const recorded: { site: string; d: KeyLinkDisclosure }[] = [];
  const inner =
    opts.guard === false
      ? mgr
      : guardSharedKeySigning(mgr, {
          adminOriginator: ADMIN,
          onKeyLinkRevealed: (site, d) => recorded.push({ site, d }),
        });
  const wallet = guardReservedProtocols(guardCrossSiteSigning(inner, ADMIN), ADMIN) as unknown as Revealer;
  return { mgr, store, keys, wallet, sheets, recorded };
};

const everything = (counterparty = BOB) => ({ counterparty, verifier: VERIFIER });
const oneKey = (keyID = '7f3a9c21d4e5b6a7') => ({
  protocolID: [2, 'acme chat'] as [2, string],
  keyID,
  counterparty: BOB,
  verifier: VERIFIER,
});

describe('a key link reveal asks every time', () => {
  test('control, the old wiring: one approval, then the next reveal goes through with no sheet', async () => {
    const { wallet, sheets } = setup({ guard: false });
    await wallet.revealCounterpartyKeyLinkage(everything(), SITE);
    await wallet.revealCounterpartyKeyLinkage(everything(), SITE);
    expect(sheets.length).toBe(1); // the standing grant this fix stops
  });

  test('counterparty-wide: every reveal is its own one-use request, and a No refuses the second', async () => {
    const { wallet, sheets } = setup({ answer: (_r, n) => n === 1 });
    const first = await wallet.revealCounterpartyKeyLinkage(everything(), SITE);
    expect(Array.isArray(first.encryptedLinkage)).toBe(true);
    await expect(wallet.revealCounterpartyKeyLinkage(everything(), SITE)).rejects.toThrow('Permission denied');
    expect(sheets.length).toBe(2);
    expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
    expect(new Set(sheets.map((s) => s.requestID)).size).toBe(2);
  });

  test('specific: every reveal asks, and the request names the key and the verifier', async () => {
    const { wallet, sheets } = setup();
    await wallet.revealSpecificKeyLinkage(oneKey(), SITE);
    await wallet.revealSpecificKeyLinkage(oneKey(), SITE);
    expect(sheets.length).toBe(2);
    const r = sheets[0];
    expect(r.usageType).toBe('linkageRevelation');
    expect(r.counterparty).toBe(VERIFIER);
    expect(r.linkage).toEqual({
      scope: 'specific',
      verifier: VERIFIER,
      counterparty: BOB,
      protocolID: [2, 'acme chat'],
      keyID: '7f3a9c21d4e5b6a7',
    });
  });

  test('a stored grant (sheet or manifest, in the toolbox shape) never answers a reveal', async () => {
    const { wallet, store, sheets } = setup();
    for (const info of [
      keyLinkInfoOf('revealCounterpartyKeyLinkage', everything())!,
      keyLinkInfoOf('revealSpecificKeyLinkage', oneKey())!,
    ]) {
      const [level, name] = linkageProtocolID(info);
      await store.putGrant({
        key: {
          type: 'protocol',
          originator: SITE,
          privileged: false,
          protocolLevel: level,
          protocolName: name,
          counterparty: VERIFIER,
        },
        expiry: 0,
        grantedAt: Date.now(),
      });
    }
    await wallet.revealCounterpartyKeyLinkage(everything(), SITE);
    await wallet.revealSpecificKeyLinkage(oneKey(), SITE);
    expect(sheets.length).toBe(2);
    expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
  });

  test('the one-use answer stores nothing', async () => {
    const { wallet, store } = setup();
    await wallet.revealCounterpartyKeyLinkage(everything(), SITE);
    await wallet.revealSpecificKeyLinkage(oneKey(), SITE);
    expect(await store.listGrants({ type: 'protocol' })).toEqual([]);
  });

  test("the wallet's own calls (admin) are unchanged: no sheet", async () => {
    const { wallet, sheets, recorded } = setup();
    await wallet.revealCounterpartyKeyLinkage(everything(), ADMIN);
    await wallet.revealSpecificKeyLinkage(oneKey(), ADMIN);
    expect(sheets.length).toBe(0);
    expect(recorded.length).toBe(0);
  });

  test('an incomplete reveal is refused before any sheet, never left to a stored grant', async () => {
    const { wallet, sheets } = setup();
    await expect(wallet.revealCounterpartyKeyLinkage({ counterparty: BOB }, SITE)).rejects.toThrow(LINKAGE_INVALID);
    await expect(wallet.revealSpecificKeyLinkage({ ...oneKey(), keyID: 5 }, SITE)).rejects.toThrow(LINKAGE_INVALID);
    expect(sheets.length).toBe(0);
  });
});

describe('each approved reveal is recorded, public data only', () => {
  test('recorded after the reveal, with no linkage bytes; a refused one is not recorded', async () => {
    const { wallet, recorded } = setup({ answer: (_r, n) => n !== 3 });
    const before = Date.now();
    await wallet.revealCounterpartyKeyLinkage(everything(), SITE);
    await wallet.revealSpecificKeyLinkage(oneKey(), SITE);
    await expect(wallet.revealCounterpartyKeyLinkage(everything(), SITE)).rejects.toThrow('Permission denied');
    expect(recorded.length).toBe(2);
    expect(recorded.every((x) => x.site === SITE)).toBe(true);
    expect(recorded[0].d).toMatchObject({ scope: 'counterparty', verifier: VERIFIER, counterparty: BOB });
    expect(recorded[0].d.at).toBeGreaterThanOrEqual(before);
    expect(recorded[1].d).toMatchObject({ scope: 'specific', protocolID: [2, 'acme chat'], keyID: '7f3a9c21d4e5b6a7' });
    for (const { d } of recorded) expect(Object.keys(d).sort()).not.toContain('encryptedLinkage');
  });

  test('the connection log keeps only public fields, newest first, capped per site', () => {
    const d = (at: number): KeyLinkDisclosure => ({
      at,
      scope: 'counterparty',
      verifier: VERIFIER,
      counterparty: BOB,
    });
    let log = recordDisclosure({}, `https://${SITE}/path`, {
      ...d(1),
      encryptedLinkage: [1, 2, 3],
      secret: 'x',
    } as KeyLinkDisclosure);
    expect(log[SITE].disclosures).toEqual([d(1)]);
    for (let i = 2; i <= MAX_DISCLOSURES + 5; i++) log = recordDisclosure(log, SITE, d(i));
    expect(log[SITE].disclosures!.length).toBe(MAX_DISCLOSURES);
    expect(log[SITE].disclosures![0].at).toBe(MAX_DISCLOSURES + 5);
    const [row] = mergeConnections(log, [], []);
    expect(row.disclosures?.length).toBe(MAX_DISCLOSURES);
    expect(disclosureText(row.disclosures![0])).toBe(
      `Every key with ${BOB.slice(0, 8)}…, shown to ${VERIFIER.slice(0, 8)}…`,
    );
  });
});

describe('the sheet says what it reveals, to whom, and is never pre-ticked', () => {
  const req = (linkage: KeyLinkInfo, id = 'once:x:1'): BundleRequest => ({
    requestID: id,
    type: 'protocol',
    originator: SITE,
    protocolID: linkageProtocolID(linkage),
    counterparty: linkage.verifier,
    usageType: 'linkageRevelation',
    oneUse: true,
    linkage,
  });
  const v = VERIFIER.slice(0, 8);
  const b = BOB.slice(0, 8);

  test('counterparty-wide wording', () => {
    const info = keyLinkInfoOf('revealCounterpartyKeyLinkage', everything())!;
    const model = buildSheetModel({ originator: SITE, items: [req(info)] });
    expect(model.lines[0].text).toBe(
      `Let ${v}… see every key you use with ${b}… (asked by ${SITE}). This can't be taken back.`,
    );
    expect(model.lines[0].detail).toContain(VERIFIER);
    expect(model.lines[0].detail).toContain(BOB);
  });

  test('specific wording, key id shortened', () => {
    const info = keyLinkInfoOf('revealSpecificKeyLinkage', oneKey())!;
    const model = buildSheetModel({ originator: SITE, items: [req(info)] });
    expect(model.lines[0].text).toBe(
      `Let ${v}… see how one key ("acme chat", key 7f3a9c21…) links to you (asked by ${SITE}). This can't be taken back.`,
    );
  });

  test("'anyone' as the verifier reads as anyone", () => {
    expect(keyLinkLineText({ scope: 'counterparty', verifier: 'anyone', counterparty: BOB }, SITE)).toBe(
      `Let anyone see every key you use with ${b}… (asked by ${SITE}). This can't be taken back.`,
    );
  });

  test('alone on its sheet: the careful card, unticked (not the one-tap SIGN ONCE card)', () => {
    const info = keyLinkInfoOf('revealCounterpartyKeyLinkage', everything())!;
    const model = buildSheetModel({ originator: SITE, items: [req(info)] });
    expect(model.lines[0].checked).toBe(false);
    expect(model.lines[0].risky).toBe(true);
    expect(model.lines[0].once).toBeUndefined();
    expect(approvalKindForSheet(model)).toBe('careful');
  });

  test("a reveal the manager raised itself still names its scope and isn't pre-ticked", () => {
    const r: BundleRequest = {
      requestID: 'proto:x',
      type: 'protocol',
      originator: SITE,
      protocolID: [2, `counterparty key linkage revelation ${BOB}`],
      counterparty: VERIFIER,
      usageType: 'linkageRevelation',
    };
    expect(isRiskyRequest(r)).toBe(true);
    const model = buildSheetModel({ originator: SITE, items: [r] });
    expect(model.lines[0].text).toBe(
      `Let ${v}… see every key you use with ${b}… (asked by ${SITE}). This can't be taken back.`,
    );
    expect(model.lines[0].checked).toBe(false);
  });
});
