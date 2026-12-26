import { describe, expect, test } from 'bun:test';
import { emptyListMeansAny, guardProveCertificate, provenCertificateArgs } from './certificateLookup';

const cert = { type: 't', serialNumber: 's', certifier: 'c', signature: 'g', subject: 'u', fields: { over18: 'x' } };
const args = { certificate: cert, fieldsToReveal: ['over18'], verifier: 'v' };

describe('a site names its certificate in full', () => {
  const make = () => {
    const seen: unknown[] = [];
    const wallet = {
      proveCertificate: async (a: unknown, _o?: string) => {
        seen.push(a);
        return 'ok' as unknown;
      },
    };
    return { wallet: guardProveCertificate(wallet, { adminOriginator: 'admin' }), seen };
  };
  test('empty, blank, padded, missing or not text: refused before the permission check', async () => {
    const { wallet, seen } = make();
    for (const k of ['type', 'serialNumber', 'certifier', 'signature'])
      for (const v of ['', '  ', ' x', 'x\n', undefined, null, 1, ['x']])
        await expect(
          wallet.proveCertificate({ ...args, certificate: { ...cert, [k]: v } }, 'a.example'),
        ).rejects.toMatchObject({ code: 'ERR_INVALID_PARAMETER' });
    for (const bad of [undefined, null, {}, { certificate: [] }, { certificate: 'x' }])
      await expect(wallet.proveCertificate(bad, 'a.example')).rejects.toMatchObject({ code: 'ERR_INVALID_PARAMETER' });
    // No originator is not the wallet's own call.
    await expect(wallet.proveCertificate({ certificate: {} })).rejects.toMatchObject({ code: 'ERR_INVALID_PARAMETER' });
    expect(seen).toEqual([]);
  });
  test('an empty subject or outpoint is refused too; leaving them out is fine', () => {
    expect(provenCertificateArgs({ ...args, certificate: { ...cert, subject: '' } })).toBeNull();
    expect(provenCertificateArgs({ ...args, certificate: { ...cert, revocationOutpoint: ' ' } })).toBeNull();
    expect(provenCertificateArgs({ ...args, certificate: { ...cert, subject: undefined } })).not.toBeNull();
  });
  test('later steps get a copy of the checked values, read once', async () => {
    const { wallet, seen } = make();
    let reads = 0;
    const shifting = {
      ...cert,
      get type() {
        return reads++ ? 'other' : 't';
      },
    };
    expect(await wallet.proveCertificate({ ...args, certificate: shifting }, 'a.example')).toBe('ok');
    expect(seen).toEqual([args]);
  });
  test('the wallet’s own call is unchanged', async () => {
    const { wallet, seen } = make();
    const own = { certificate: {} };
    await wallet.proveCertificate(own, 'admin');
    expect(seen[0]).toBe(own);
  });
});

describe('an empty list means any only for one named certificate', () => {
  const looked = async (a: object) => {
    let got: unknown;
    const s = { listCertificates: async (x: object) => void (got = x) };
    await emptyListMeansAny(s).listCertificates(a);
    return got;
  };
  const partial = { type: 't', serialNumber: 's', certifier: 'c' };
  test('named: the empty lists are left out, a filled one stays', async () => {
    expect(await looked({ partial, certifiers: [], types: [], limit: 2 })).toEqual({ partial, limit: 2 });
    expect(await looked({ partial, certifiers: ['c'], types: [] })).toEqual({ partial, certifiers: ['c'] });
  });
  test('not named, or named loosely: untouched', async () => {
    for (const p of [undefined, {}, { ...partial, type: '' }, { ...partial, serialNumber: ' ' }, { type: 't' }]) {
      const a = { partial: p, certifiers: [], types: [] };
      expect(await looked(a)).toBe(a);
    }
  });
});
