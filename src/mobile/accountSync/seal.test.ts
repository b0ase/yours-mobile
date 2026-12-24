import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { getKeys, getKeysFromWifs, type Keys } from '../../utils/keys';
import { DEFAULT_AGENT_DAILY_CAP_USD } from '../agents/agentAccounts';
import { cleanMeta, emptyBundle, packKeys, parseBundle, rebuildKeys, type Bundle, type Meta } from './bundle';
import { freeName, mergeMeta } from './merge';
import { ACCOUNT_SYNC_PROTOCOL, SEAL_KEY_ID, SyncError } from './protocol';
import { openBundle, sealBundle } from './seal';

const code = async (p: Promise<unknown>) =>
  p.then(
    () => 'opened',
    (e) => (e instanceof SyncError ? e.code : String(e)),
  );

const one = (k: Keys): Bundle => ({
  v: 1,
  accounts: {
    [k.identityAddress]: {
      ...packKeys(k.identityAddress, k)!,
      order: 1,
      meta: { name: 'A', icon: 'https://example.com/a.png', agent: null, pot: null },
    },
  },
});

describe('sealing', () => {
  const main = PrivateKey.fromRandom();

  test('round trip, and two seals of the same thing differ', async () => {
    const b = one(getKeys());
    const s = await sealBundle(b, main, 3);
    expect(await openBundle(s, main, 3)).toEqual(b);
    expect(await sealBundle(b, main, 3)).not.toBe(s);
  });

  test('another key, another number, or any changed part does not open', async () => {
    const s = await sealBundle(one(getKeys()), main, 3);
    const j = JSON.parse(s);
    const other = PrivateKey.fromRandom();
    expect(await code(openBundle(s, other, 3))).toBe('damaged');
    // Claiming to be the other user's copy: the header is authenticated, and the key differs anyway.
    const claimed = JSON.stringify({ ...j, key: other.toPublicKey().toString() });
    expect(await code(openBundle(claimed, other, 3))).toBe('damaged');
    expect(await code(openBundle(s, main, 4))).toBe('damaged');
    expect(await code(openBundle(JSON.stringify({ ...j, n: 4 }), main, 4))).toBe('damaged');
    const flip = (x: string) => (x[5] === 'A' ? `${x.slice(0, 5)}B${x.slice(6)}` : `${x.slice(0, 5)}A${x.slice(6)}`);
    for (const f of ['ct', 'iv', 'salt'])
      expect(await code(openBundle(JSON.stringify({ ...j, [f]: flip(j[f]) }), main, 3))).toBe('damaged');
    for (const bad of ['', '{}', 'null', JSON.stringify({ ...j, kind: 'x' }), JSON.stringify({ ...j, v: 0 })])
      expect(await code(openBundle(bad, main, 3))).toBe('damaged');
    expect(await code(openBundle(JSON.stringify({ ...j, v: 2 }), main, 3))).toBe('newer');
  });

  test('the size does not give the number of accounts away', async () => {
    const none = await sealBundle(emptyBundle(), main, 1);
    const some = await sealBundle(one(getKeys()), main, 1);
    expect(some.length).toBe(none.length);
  });

  test("the sealing key is the wallet's own derivation, and 'anyone' or another counterparty doesn't get it", async () => {
    // The same BRC-42 key a wallet's encrypt() would use: proves which derivation the reserved protocol protects.
    const w = new ProtoWallet(main);
    const args = { protocolID: ACCOUNT_SYNC_PROTOCOL, keyID: SEAL_KEY_ID };
    const { ciphertext } = await w.encrypt({ ...args, counterparty: 'self', plaintext: [1, 2, 3] });
    expect((await w.decrypt({ ...args, counterparty: 'self', ciphertext })).plaintext).toEqual([1, 2, 3]);
    await expect(
      new ProtoWallet(PrivateKey.fromRandom()).decrypt({
        ...args,
        counterparty: main.toPublicKey().toString(),
        ciphertext,
      }),
    ).rejects.toThrow();
  });
});

describe('what an account is', () => {
  test('custom paths and WIF accounts rebuild to exactly the same keys', () => {
    const relay = getKeys(undefined, null, "m/44'/236'/0'/2/0");
    expect(rebuildKeys(relay.identityAddress, packKeys(relay.identityAddress, relay)!)).toEqual(relay);
    const src = getKeys();
    const wif = getKeysFromWifs({ payPk: src.walletWif, ordPk: src.ordWif, identityPk: '' }) as Keys;
    expect(rebuildKeys(wif.identityAddress, packKeys(wif.identityAddress, wif)!)).toEqual(wif);
  });

  test("keys that wouldn't come back the same are not packed", () => {
    const k = getKeys();
    const id = k.identityAddress;
    expect(packKeys(id, { ...k, identityWif: undefined })).toBeNull();
    expect(packKeys(id, { ...k, walletDerivationPath: undefined })).toBeNull();
    expect(packKeys(id, { ...k, ordWif: getKeys().ordWif })).toBeNull();
    expect(packKeys(getKeys().identityAddress, k)).toBeNull();
  });

  test('extra secrets kept beside the keys are left out', () => {
    const k = { ...getKeys(), twetchWif: 'extra-secret' } as Keys;
    expect(JSON.stringify(packKeys(k.identityAddress, k))).not.toContain('extra-secret');
  });

  test('unreadable details fail safe; a broken entry refuses the whole copy', () => {
    expect(cleanMeta({ agent: { dailyCapUsd: 'lots', stopped: 'no' }, icon: 'data:image/png;base64,AA' })).toEqual({
      name: 'Account',
      icon: '',
      agent: {
        kind: 'agent',
        labels: [],
        stopped: true,
        dailyCapUsd: DEFAULT_AGENT_DAILY_CAP_USD,
        createdAt: 0,
      },
      pot: null,
    });
    expect(parseBundle('{"v":1,"accounts":{"x":{}}}')).toBeNull();
    expect(parseBundle('{"v":2,"accounts":{}}')).toBe('newer');
    expect(parseBundle('[]')).toBeNull();
  });
});

describe('merging details', () => {
  const agent = { kind: 'agent' as const, labels: ['a'], stopped: false, dailyCapUsd: 10, createdAt: 1 };
  const m = (over: Partial<Meta> = {}): Meta => ({ name: 'N', icon: '', agent: null, pot: null, ...over });

  test('one side changed: that side; both: this one, which the other device then takes', () => {
    expect(mergeMeta(m(), m({ name: 'L' }), m(), false).remote.name).toBe('L');
    expect(mergeMeta(m(), m(), m({ name: 'R' }), false).local.name).toBe('R');
    expect(mergeMeta(m(), m({ name: 'L' }), m({ name: 'R' }), false).remote.name).toBe('L');
    expect(mergeMeta(undefined, m({ name: 'L' }), m({ name: 'R' }), false).local.name).toBe('R');
  });

  test('caps: a clash takes the lower, and no cap never beats a cap', () => {
    const cap = (dailyCapUsd: number | null) => m({ agent: { ...agent, dailyCapUsd } });
    expect(mergeMeta(cap(10), cap(50), cap(20), false).local.agent?.dailyCapUsd).toBe(20);
    expect(mergeMeta(cap(10), cap(null), cap(20), false).local.agent?.dailyCapUsd).toBe(20);
    expect(mergeMeta(undefined, cap(5), cap(null), false).local.agent?.dailyCapUsd).toBe(5);
    expect(mergeMeta(cap(10), cap(10), cap(null), false).local.agent?.dailyCapUsd).toBeNull(); // the user's own change
  });

  test('no merge ever turns a stopped agent back on here', () => {
    const at = (stopped: boolean) => m({ agent: { ...agent, stopped } });
    for (const base of [undefined, m(), at(true), at(false)])
      for (const remote of [m(), at(true), at(false)])
        for (const paused of [true, false]) {
          const { local } = mergeMeta(base, at(true), remote, paused);
          expect(local.agent === null || local.agent.stopped).toBe(true);
        }
    // And one that becomes an agent account elsewhere starts here stopped.
    expect(mergeMeta(m(), m(), at(false), false)).toMatchObject({
      local: { agent: { stopped: true } },
      remote: { agent: { stopped: false } },
      pausedHere: true,
    });
  });

  test('names that are taken get a number and stay within the limit', () => {
    expect(freeName('A', ['b'])).toBe('A');
    expect(freeName('A', ['a', 'A (2)'])).toBe('A (3)');
    expect(freeName('x'.repeat(40), ['x'.repeat(40)])).toHaveLength(40);
  });
});
