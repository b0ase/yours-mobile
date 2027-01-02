import { describe, expect, test } from 'bun:test';
import { InMemoryPermissionStore } from '@1sat/wallet';
import { endListAccess, REVOKE_LATER_KEY, revokeLater, revokeWaiting } from './revokeLater';

const memory = () => {
  const m: Record<string, unknown> = {};
  return {
    m,
    get: async (k: string) => ({ [k]: structuredClone(m[k]) }),
    set: async (v: Record<string, unknown>) => void Object.assign(m, structuredClone(v)),
  };
};

describe('what a site lost while the account was not open', () => {
  test('waits for its own account, is done once, and what fails is tried again', async () => {
    const kv = memory();
    await Promise.all([
      revokeLater(kv, ['a', 'b'], 'chain', 'one.example'),
      revokeLater(kv, ['a'], 'chain', 'two.example'),
      revokeLater(kv, ['a'], 'chain', 'one.example'),
      revokeLater(kv, ['a'], 'lists', 'three.example'),
    ]);
    const seen: string[] = [];
    const revoke = async (s: string) => {
      seen.push(s);
      if (s === 'two.example' && seen.length < 3) throw new Error('offline');
    };
    expect(await revokeWaiting(kv, 'c', 'chain', revoke)).toBe(0);
    expect(await revokeWaiting(kv, 'a', 'chain', revoke)).toBe(1);
    expect(await revokeWaiting(kv, 'a', 'chain', revoke)).toBe(1);
    expect(seen).toEqual(['two.example', 'one.example', 'two.example']);
    expect(kv.m[REVOKE_LATER_KEY]).toEqual({ a: { lists: ['three.example'] }, b: { chain: ['one.example'] } });
  });

  test('a site making up names can only fill so much', async () => {
    const kv = memory();
    for (let i = 0; i < 205; i++) await revokeLater(kv, ['a'], 'lists', `s${i}.example`);
    const q = kv.m[REVOKE_LATER_KEY] as { a: { lists: string[] } };
    expect(q.a.lists).toHaveLength(200);
    expect(q.a.lists.at(-1)).toBe('s204.example');
  });
});

test("disconnect ends the lists a site may read, and keeps a block, don't-ask-again and other sites", async () => {
  const store = new InMemoryPermissionStore();
  const put = (originator: string, basket: string) =>
    store.putGrant({ key: { type: 'basket', originator, basket }, expiry: 0, grantedAt: 1 } as never);
  for (const b of ['game items', 'bwalletx.balance-read', 'bwalletx.trust-site', 'bwalletx.block-site'])
    await put('site.example', b);
  await put('other.example', 'game items');
  expect(await endListAccess(store as never, 'site.example')).toBe(2);
  const left = (await store.listGrants()).map((g) => `${g.key.originator} ${(g.key as { basket: string }).basket}`);
  expect(left.sort()).toEqual([
    'other.example game items',
    'site.example bwalletx.block-site',
    'site.example bwalletx.trust-site',
  ]);
});
