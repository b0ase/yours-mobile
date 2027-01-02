import { expect, test } from 'bun:test';
import { outsideItems, type OutsideStores } from './outsideItems';

const stores = (kv: Record<string, unknown>, more: Partial<OutsideStores> = {}): OutsideStores => ({
  account: 'acct',
  identityKey: '02aa',
  kv: {
    get: (k) => (k in kv ? (typeof kv[k] === 'string' ? (kv[k] as string) : JSON.stringify(kv[k])) : null),
    keys: () => Object.keys(kv),
  },
  secureKeys: [],
  ...more,
});

test('nothing noted: nothing outside', () => {
  expect(outsideItems(stores({}))).toEqual([]);
  expect(outsideItems(stores({ 'bwallet.sell.listings': [], 'btrust.plans.v1': [] }))).toEqual([]);
});

test('each kind is counted', () => {
  const s = stores(
    {
      'bwx.tokenLocks.acct': [{ outpoint: 'a.0' }, { outpoint: 'b.0', unlockedTxid: 'x' }],
      'btrust.plans.v1': [{ txid: 't' }],
      'bwallet.sell.listings': [{ outpoint: 'l.0' }, { outpoint: 'l.1' }],
      'bwx.bmusic.sessions': [{ id: '1', identityKey: '02aa' }, { id: '2', identityKey: '02bb' }, { id: '3' }],
      'bwx.vestPlan.tok_0': { keepBps: 1 },
    },
    { secureKeys: ['bwx.xinvites.room', 'bio:1'], savedTokenLocks: [{ outpoint: 'a.0' }, { outpoint: 'c.0' }] },
  );
  expect(outsideItems(s)).toEqual([
    { kind: 'token-lock', count: 2 },
    { kind: 'inheritance', count: 1 },
    { kind: 'listing', count: 2 },
    { kind: 'listening', count: 2 },
    { kind: 'launch', count: 1 },
    { kind: 'invite', count: 1 },
  ]);
});

test('an MNEE balance is not in the list of coins, so it is named', () => {
  expect(outsideItems(stores({}, { mnee: 12.5 }))).toEqual([{ kind: 'mnee', count: 12.5 }]);
  expect(outsideItems(stores({}, { mnee: 0 }))).toEqual([]);
});

test('a lock one copy knows is opened is not counted for the other copy’s sake', () => {
  const s = stores(
    { 'bwx.tokenLocks.acct': [{ outpoint: 'a.0', unlockedTxid: 'x' }] },
    { savedTokenLocks: [{ outpoint: 'a.0' }] },
  );
  expect(outsideItems(s)).toEqual([]);
});

test('a note that can’t be read counts as one, never as none', () => {
  for (const broken of ['{oops', '{"a":1}', 'null'])
    expect(outsideItems(stores({ 'btrust.plans.v1': broken }))).toEqual([{ kind: 'inheritance', count: 1 }]);
});
