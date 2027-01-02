/** What a site can learn from a certificate list, and what opening a field takes (services/certificateListing.ts). */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Certificate, MasterCertificate, PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { ADMIN, SITE, THEM, siteWallet as setup } from '../testing/siteKeyWallet';
import { buildSheetModel, CERTIFICATE_LIST_LINE } from './permissionBundle';
import { isOneUseRequestID } from './sharedKeySigning';

describe('a certificate opens only the field that was asked for', () => {
  const withCertificate = async (d: ReturnType<typeof setup>) => {
    const certifier = new ProtoWallet(PrivateKey.fromRandom());
    const { publicKey: subject } = await d.keys.getPublicKey({ identityKey: true });
    const c = await MasterCertificate.issueCertificateForSubject(
      certifier as never,
      subject,
      { name: 'Alice', birthday: '1990-01-01' },
      Utils.toBase64(Array(32).fill(1)),
    );
    d.certs.push({ ...c, keyring: c.masterKeyring, masterKeyring: undefined });
    return c;
  };

  test('a site’s list has no opening keys; the wallet’s own has', async () => {
    const d = setup();
    const c = await withCertificate(d);
    const [seen] = (await d.wallet.listCertificates({ certifiers: [], types: [] }, SITE)).certificates as object[];
    expect(JSON.stringify(seen)).not.toContain(c.masterKeyring.birthday);
    expect(seen).toMatchObject({ serialNumber: c.serialNumber, fields: c.fields, signature: c.signature });
    expect('keyring' in seen).toBe(false);
    const [ours] = (await d.wallet.listCertificates({ certifiers: [], types: [] }, ADMIN)).certificates as object[];
    expect(ours).toMatchObject({ keyring: c.masterKeyring });
  });

  test('a site that has an opening key from before still asks for every field', async () => {
    const d = setup();
    const c = await withCertificate(d);
    const open = (field: string) =>
      d.wallet.decrypt(
        {
          ...Certificate.getCertificateFieldEncryptionDetails(field),
          counterparty: c.certifier,
          ciphertext: Utils.toArray(c.masterKeyring[field], 'base64'),
        },
        SITE,
      );
    await open('name');
    await open('birthday');
    await open('name');
    expect(d.sheets).toHaveLength(3);
    expect(d.sheets.every((s) => isOneUseRequestID(s.requestID) && s.counterparty === c.certifier)).toBe(true);
  });

  test('fields someone else showed this wallet keep one yes for that person', async () => {
    const d = setup();
    const serial = Utils.toBase64(Array(32).fill(9));
    for (const field of ['name', 'birthday']) {
      const key = { ...Certificate.getCertificateFieldEncryptionDetails(field, serial), counterparty: THEM };
      const { ciphertext } = await d.keys.encrypt({ ...key, plaintext: [1] });
      await d.wallet.decrypt({ ...key, ciphertext }, SITE);
    }
    expect(d.sheets).toHaveLength(1);
  });
});

test('wiring: initWallet puts it on the manager every site call goes through', () => {
  const src = readFileSync(join(import.meta.dir, '../initWallet.ts'), 'utf8');
  expect(src.indexOf('guardCertificateListing(sitePermissions')).toBeGreaterThan(
    src.indexOf('const sitePermissions ='),
  );
});

describe('the line for a certificate list', () => {
  const item = (requestID: string, protocolID: [number, string], usageType: string) =>
    ({ requestID, type: 'protocol', originator: SITE, protocolID, counterparty: 'self', usageType }) as never;
  const list = item('list', [1, 'certificate list'], 'generic');
  const identity = item('id', [1, 'identity key retrieval'], 'identityKey');
  const line = (items: never[]) =>
    buildSheetModel({ originator: SITE, items }).lines.find((l) => l.requestID === 'list')!;

  test('says what the site learns; beside anything else the person ticks it, alone the button answers it', () => {
    expect(line([list]).text).toBe(CERTIFICATE_LIST_LINE);
    expect(line([list]).checked).toBe(true);
    expect(line([identity, list]).checked).toBe(false);
  });
});
