/** A public-key approval and what it covers (services/keyOnlyGrants.ts), over the real permissions manager. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEY_ONLY_GRANTS_KEY, chromeKeyOnlyStore } from './keyOnlyGrants';
import { SITE, THEM, siteWallet as setup } from '../testing/siteKeyWallet';

const call = (
  level: number,
  extra: object = {},
  name = 'shop orders',
  counterparty: string = level === 1 ? 'self' : THEM,
) => ({
  protocolID: [level, name],
  keyID: '1',
  counterparty,
  ...extra,
});

describe('a yes to a public key covers the public key only', () => {
  for (const level of [1, 2]) {
    test(`level ${level}: signing, decrypting and codes each need a yes of their own first; then it is remembered`, async () => {
      for (const [method, extra] of [
        ['createSignature', { data: [1] }],
        ['createHmac', { data: [1] }],
        ['decrypt', null],
      ] as const) {
        const d = setup();
        const args = call(level, extra ?? {});
        if (!extra)
          Object.assign(args, { ciphertext: (await d.keys.encrypt({ ...args, plaintext: [7] } as never)).ciphertext });
        await d.wallet.getPublicKey(call(level), SITE);
        await d.wallet.getPublicKey(call(level, { keyID: '2' }), SITE);
        expect(d.uses()).toEqual(['publicKey']);
        await d.wallet[method](args, SITE);
        await d.wallet[method](args, SITE);
        await d.wallet.getPublicKey(call(level), SITE);
        const use = { createSignature: 'signing', createHmac: 'hmac', decrypt: 'encrypting' }[method];
        expect(d.uses()).toEqual(['publicKey', use]);
      }
    });
  }

  test('a no to signing signs nothing, and the public key still answers without a sheet', async () => {
    const d = setup({ answer: (r) => r.usageType === 'publicKey' });
    await d.wallet.getPublicKey(call(2), SITE);
    await expect(d.wallet.createSignature(call(2, { data: [1] }), SITE)).rejects.toThrow('denied');
    expect(((await d.wallet.getPublicKey(call(2), SITE)) as { publicKey: string }).publicKey).toHaveLength(66);
    expect(d.uses()).toEqual(['publicKey', 'signing']);
  });

  test('a yes for this time only covers this time only', async () => {
    const d = setup({ remember: (r) => r.usageType === 'publicKey' });
    await d.wallet.getPublicKey(call(2), SITE);
    for (const n of [1, 2]) {
      await d.wallet.createSignature(call(2, { data: [n] }), SITE);
      expect(d.sheets).toHaveLength(1 + n);
    }
    const never = setup({ remember: () => false });
    await never.wallet.getPublicKey(call(2), SITE);
    await new Promise((r) => setTimeout(r, 5));
    await never.wallet.createSignature(call(2, { data: [1] }), SITE);
    expect(never.sheets.length).toBeLessThanOrEqual(2);
  });

  test('asked for signing first, or with both waiting at once: no second sheet for it', async () => {
    const d = setup();
    await d.wallet.createSignature(call(2, { data: [1] }), SITE);
    await d.wallet.getPublicKey(call(2), SITE);
    await d.wallet.createSignature(call(2, { data: [2] }), SITE);
    expect(d.uses()).toEqual(['signing']);
    // The person takes a moment to answer: signing asked for meanwhile gets its own line, whichever came first.
    for (const later of [0, 10]) {
      const both = setup({ slow: 40 });
      await Promise.all([
        both.wallet.getPublicKey(call(2), SITE),
        new Promise((r) => setTimeout(r, later)).then(() => both.wallet.createSignature(call(2, { data: [1] }), SITE)),
      ]);
      expect(both.uses().sort()).toEqual(['publicKey', 'signing']);
      await both.wallet.createSignature(call(2, { data: [2] }), SITE);
      expect(both.sheets).toHaveLength(2);
    }
  });

  test('a grant from before this version, our sign-ins, a site’s own key and a site’s own protocol ask nothing more', async () => {
    const old = setup({ keyOnly: false });
    await old.wallet.getPublicKey(call(2), SITE);
    await old.wallet.createSignature(call(2, { data: [1] }), SITE);
    expect(old.uses()).toEqual(['publicKey']); // no note was kept, so the wallet can't know
    const d = setup();
    await d.wallet.getPublicKey(call(2, {}, 'bwallet sign in'), SITE);
    await d.wallet.createSignature(call(2, { data: [1] }, 'bwallet sign in'), SITE);
    await d.wallet.getPublicKey(call(2, {}, 'bmintx archive', 'self'), 'bmintx.com');
    await d.wallet.createHmac(call(2, { data: [1] }, 'bmintx archive', 'self'), 'bmintx.com');
    expect(d.uses()).toEqual(['publicKey', 'publicKey']);
  });

  test('the note outlives a restart, per account', async () => {
    const kv: Record<string, unknown> = {};
    const area = () => ({
      get: async (k: string) => ({ [k]: kv[k] }),
      set: async (i: object) => void Object.assign(kv, i),
    });
    await chromeKeyOnlyStore('a', area).add('x');
    expect(kv[KEY_ONLY_GRANTS_KEY('a')]).toEqual(['x']);
    expect(await chromeKeyOnlyStore('a', area).has('x')).toBe(true);
    expect(await chromeKeyOnlyStore('b', area).has('x')).toBe(false);
    await chromeKeyOnlyStore('a', area).delete('x');
    expect(await chromeKeyOnlyStore('a', area).has('x')).toBe(false);
  });
});

test('wiring: initWallet puts it on the manager every site call goes through', () => {
  const src = readFileSync(join(import.meta.dir, '../initWallet.ts'), 'utf8');
  const at = (s: string) => src.indexOf(s);
  expect(at('guardKeyOnlyGrants(sitePermissions')).toBeGreaterThan(at('const sitePermissions ='));
  expect(at('guardKeyOnlyGrants(sitePermissions')).toBeLessThan(at('const siteWallet ='));
});
