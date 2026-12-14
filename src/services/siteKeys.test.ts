/**
 * The site-only key and the never-fake rule (services/siteKeys.ts, docs/SITE-IDENTITY.md; RB, 14 Dec 2026).
 * Run against a real LocalWalletPermissionsManager over a throwaway ProtoWallet (a random key made here; no wallet data).
 */
import { describe, expect, test } from 'bun:test';
import { KeyDeriver, PrivateKey, ProtoWallet, PublicKey, Signature, Utils } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import {
  guardSiteKeys,
  SITE_KEY_COUNTERPARTY_REFUSAL,
  SITE_KEY_ID_REFUSAL,
  SITE_KEY_LEVEL_REFUSAL,
  SITE_KEY_LINKAGE_REFUSAL,
  SITE_KEY_PRIVILEGED_REFUSAL,
  SITE_KEY_RAW_HASH_REFUSAL,
  siteKeyID,
  siteKeyRefusal,
} from './siteKeys';
import { SITE_KEY_PROTOCOL } from './siteIdentity';
import { EXTERNAL_OK } from './reservedProtocolList';

const ADMIN = 'admin.test';
const SHOP = 'shop.example';
const OTHER = 'other.example';
const P: [2, string] = [SITE_KEY_PROTOCOL[0], SITE_KEY_PROTOCOL[1]];
const bytes = (s: string) => Utils.toArray(s, 'utf8');
const settle = () => new Promise((r) => setTimeout(r, 20));

const siteKey = (keyID: string, extra: Record<string, unknown> = {}) => ({
  protocolID: P,
  keyID,
  counterparty: 'self',
  ...extra,
});

describe('the rules', () => {
  test('keyID is the caller host: lower case, port kept, default port dropped', () => {
    expect(siteKeyID('shop.example')).toBe('shop.example');
    expect(siteKeyID('https://Shop.Example/path')).toBe('shop.example');
    expect(siteKeyID('https://shop.example:443')).toBe('shop.example');
    expect(siteKeyID('shop.example:8443')).toBe('shop.example:8443');
  });

  test('a correct call goes on to the normal sheet', () => {
    for (const m of [
      'getPublicKey',
      'createSignature',
      'verifySignature',
      'encrypt',
      'decrypt',
      'createHmac',
      'verifyHmac',
    ])
      expect(siteKeyRefusal(m, siteKey(SHOP), SHOP)).toBeNull();
    // Any spelling the key deriver reads as this protocol is held to the same rules.
    expect(siteKeyRefusal('getPublicKey', siteKey(SHOP, { protocolID: [2, ' Site Identity Key'] }), SHOP)).toBeNull();
  });

  test('another site’s keyID is refused, and the refusal names the right one', () => {
    expect(siteKeyRefusal('getPublicKey', siteKey(OTHER), SHOP)).toBe(`${SITE_KEY_ID_REFUSAL} ("${SHOP}")`);
    expect(siteKeyRefusal('createSignature', siteKey('Shop.Example'), SHOP)).toStartWith(SITE_KEY_ID_REFUSAL);
    expect(siteKeyRefusal('getPublicKey', siteKey('shop.example:8443'), SHOP)).toStartWith(SITE_KEY_ID_REFUSAL);
    expect(siteKeyRefusal('getPublicKey', siteKey(SHOP), '')).toStartWith(SITE_KEY_ID_REFUSAL);
  });

  test('only level 2, counterparty self, not privileged, no raw hash, no linkage', () => {
    expect(siteKeyRefusal('getPublicKey', siteKey(SHOP, { protocolID: [1, P[1]] }), SHOP)).toBe(SITE_KEY_LEVEL_REFUSAL);
    expect(siteKeyRefusal('getPublicKey', siteKey(SHOP, { counterparty: 'anyone' }), SHOP)).toBe(
      SITE_KEY_COUNTERPARTY_REFUSAL,
    );
    expect(siteKeyRefusal('getPublicKey', siteKey(SHOP, { counterparty: '02'.padEnd(66, '1') }), SHOP)).toBe(
      SITE_KEY_COUNTERPARTY_REFUSAL,
    );
    expect(siteKeyRefusal('encrypt', siteKey(SHOP, { privileged: true }), SHOP)).toBe(SITE_KEY_PRIVILEGED_REFUSAL);
    expect(siteKeyRefusal('createSignature', siteKey(SHOP, { hashToDirectlySign: [1, 2, 3] }), SHOP)).toBe(
      SITE_KEY_RAW_HASH_REFUSAL,
    );
    expect(siteKeyRefusal('revealSpecificKeyLinkage', siteKey(SHOP), SHOP)).toBe(SITE_KEY_LINKAGE_REFUSAL);
  });

  test('other protocols are untouched', () => {
    expect(
      siteKeyRefusal('getPublicKey', { protocolID: [2, 'shop orders'], keyID: 'x', counterparty: 'anyone' }, SHOP),
    ).toBeNull();
    expect(siteKeyRefusal('getPublicKey', { identityKey: true }, SHOP)).toBeNull();
    expect(siteKeyRefusal('getPublicKey', null, SHOP)).toBeNull();
  });

  test('registered as a protocol outside apps may use', () => {
    expect(EXTERNAL_OK.some(([level, name]) => level === 2 && name === P[1])).toBe(true);
  });
});

describe('inside the permissions manager', () => {
  /** A real manager over a throwaway ProtoWallet. manual: the test answers each sheet. */
  const realManager = (root = PrivateKey.fromRandom()) => {
    const pw = new ProtoWallet(root);
    const base = new Proxy(pw as unknown as Record<string | symbol, unknown>, {
      get(t, k) {
        if (k in t) return typeof t[k] === 'function' ? (t[k] as (...a: unknown[]) => unknown).bind(t) : t[k];
        // Token look-ups the toolbox makes (no on-chain grants here).
        return async () => ({ outputs: [], totalOutputs: 0, actions: [], totalActions: 0 });
      },
    });
    const m = new LocalWalletPermissionsManager(base as never, ADMIN, {}, { store: new InMemoryPermissionStore() });
    const ids: string[] = [];
    m.bindCallback('onProtocolPermissionRequested', async (r: { requestID: string }) => {
      ids.push(r.requestID);
    });
    guardSiteKeys(m, ADMIN);
    return { m, ids, root };
  };
  const waitForSheet = async (ids: string[], n: number) => {
    for (let i = 0; i < 100 && ids.length < n; i++) await settle();
    expect(ids.length).toBe(n);
  };

  test('never fake: an unticked identity line is a denial, never another key', async () => {
    const { m, ids } = realManager();
    const p = m.getPublicKey({ identityKey: true }, SHOP);
    await waitForSheet(ids, 1);
    await m.denyPermission(ids[0]);
    const err = await p.then(
      () => null,
      (e: unknown) => e as { code?: string; message?: string },
    );
    expect(err).not.toBeNull();
    expect(err?.code).toBe('ERR_PERMISSION_DENIED');
  });

  test('a ticked identity line gives the real identity key', async () => {
    const { m, ids, root } = realManager();
    const p = m.getPublicKey({ identityKey: true }, SHOP);
    await waitForSheet(ids, 1);
    await m.grantPermission({ requestID: ids[0], expiry: 0 });
    expect((await p).publicKey).toBe(root.toPublicKey().toString());
  });

  test('the site key is the BRC-42 key with keyID = host, signs, verifies, and survives a restore', async () => {
    const root = PrivateKey.fromRandom();
    const { m, ids } = realManager(root);
    const pub = m.getPublicKey(siteKey(SHOP), SHOP);
    await waitForSheet(ids, 1);
    await m.grantPermission({ requestID: ids[0], expiry: 0 });
    const key = (await pub).publicKey;
    const expected = new KeyDeriver(root).derivePrivateKey(P, SHOP, 'self').toPublicKey().toString();
    expect(key).toBe(expected);
    // Not the identity key, and not another site's.
    expect(key).not.toBe(root.toPublicKey().toString());
    expect(key).not.toBe(new KeyDeriver(root).derivePrivateKey(P, OTHER, 'self').toPublicKey().toString());

    // Signs with it (the grant covers the protocol now), and anyone can check with the public key alone.
    const data = bytes('sign in to shop.example, nonce 42');
    const { signature } = await m.createSignature({ ...siteKey(SHOP), data }, SHOP);
    expect(PublicKey.fromString(key).verify(data, Signature.fromDER(signature))).toBe(true);
    expect(PublicKey.fromString(key).verify(bytes('something else'), Signature.fromDER(signature))).toBe(false);
    const { valid } = await m.verifySignature({ ...siteKey(SHOP), data, signature, forSelf: true }, SHOP);
    expect(valid).toBe(true);

    // The same 12 words (same root) after a restore: the same key, from a fresh wallet with no records.
    const again = realManager(root);
    const pub2 = again.m.getPublicKey(siteKey(SHOP), SHOP);
    await waitForSheet(again.ids, 1);
    await again.m.grantPermission({ requestID: again.ids[0], expiry: 0 });
    expect((await pub2).publicKey).toBe(key);
  });

  test('another keyID is refused before any sheet', async () => {
    const { m, ids } = realManager();
    await expect(m.getPublicKey(siteKey(OTHER), SHOP)).rejects.toThrow(SITE_KEY_ID_REFUSAL);
    await expect(m.createSignature({ ...siteKey(OTHER), data: bytes('x') }, SHOP)).rejects.toThrow(SITE_KEY_ID_REFUSAL);
    await expect(m.getPublicKey(siteKey(SHOP, { counterparty: 'anyone' }), SHOP)).rejects.toThrow(
      SITE_KEY_COUNTERPARTY_REFUSAL,
    );
    await settle();
    expect(ids).toEqual([]);
  });

  test('linkage reveals are refused on it', async () => {
    const { m, ids } = realManager();
    const verifier = PrivateKey.fromRandom().toPublicKey().toString();
    await expect(
      m.revealSpecificKeyLinkage({ ...siteKey(SHOP), counterparty: verifier, verifier } as never, SHOP),
    ).rejects.toThrow(SITE_KEY_LINKAGE_REFUSAL);
    await settle();
    expect(ids).toEqual([]);
  });

  test('the wallet itself is not held to the site rules', async () => {
    const { m } = realManager();
    // The admin originator never raises a sheet and may use any keyID.
    const { publicKey } = await m.getPublicKey(siteKey(OTHER), ADMIN);
    expect(publicKey.length).toBe(66);
  });
});
