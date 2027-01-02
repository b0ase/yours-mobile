import { describe, expect, test } from 'bun:test';
import { coinState, type CoinRow, type SpenderStatus } from './coinState';

/** An ordinary coin of the wallet's, in transaction 1. */
const coin = (r: Partial<CoinRow> = {}): CoinRow => ({
  transactionId: 1,
  spendable: true,
  spentBy: null,
  basketId: 7,
  derivationPrefix: 'cHJl',
  derivationSuffix: 'c3Vm',
  customInstructions: null,
  ...r,
});
const hidden = (r: Partial<CoinRow> = {}) => coin({ spendable: false, ...r });
const known: Record<number, string> = {
  1: 'completed',
  2: 'completed',
  3: 'failed',
  4: 'sending',
  5: 'unproven',
  6: 'nosend',
  7: 'unfail',
  8: 'nonfinal',
  9: 'unprocessed',
  10: 'unsigned',
};
const status: SpenderStatus = (id) => known[id];
const ask = (r: CoinRow, voided = false) => {
  const a = coinState(r, { status, money: true, voided });
  return a.state === 'unsure' ? a.why : a.state;
};

describe('what this device can say about one coin', () => {
  test('held: it can be spent and nothing says otherwise', () => {
    expect(ask(coin())).toBe('counted');
    expect(
      ask(coin({ derivationPrefix: null, derivationSuffix: null, customInstructions: '{"keyID":"1sat 0"}' })),
    ).toBe('counted');
  });
  test('spent: only by a different payment that is completed', () => {
    expect(ask(hidden({ spentBy: 2 }))).toBe('spent');
  });
  test('in use: only by a different payment that is under way', () => {
    for (const id of [4, 5, 6, 9, 10]) expect(ask(hidden({ spentBy: id }))).toBe('in-use');
  });
  test('hidden for any other reason: unsure, and says which', () => {
    expect(ask(hidden())).toBe('no-spender');
    expect(ask(hidden({ spentBy: undefined }))).toBe('no-spender');
    expect(ask(hidden({ spentBy: 1 }))).toBe('spender-itself');
    expect(ask(hidden({ spentBy: 3 }))).toBe('spender-failed');
    expect(ask(hidden({ spentBy: 7 }))).toBe('spender-failed');
    expect(ask(hidden({ spentBy: 8 }))).toBe('spender-unknown');
    expect(ask(hidden({ spentBy: 99 }))).toBe('spender-unknown');
  });
  test('a path but no basket: unsure, hidden or not', () => {
    expect(ask(hidden({ basketId: null }))).toBe('no-basket');
    expect(ask(coin({ basketId: null }))).toBe('no-basket');
    expect(ask(hidden({ basketId: null, derivationSuffix: null }))).toBe('no-basket'); // half a path
    // Spent is spent, whatever else is missing.
    expect(ask(hidden({ basketId: null, spentBy: 2 }))).toBe('spent');
  });
  test('money with no path to its key: unsure', () => {
    const r = { derivationPrefix: null, derivationSuffix: '' };
    expect(ask(coin(r))).toBe('no-path');
    expect(ask(hidden(r))).toBe('no-spender');
    expect(coinState(coin(r), { status, money: false }).state).toBe('counted');
  });
  test('marked spendable and spent at the same time: unsure', () => {
    expect(ask(coin({ spentBy: 2 }))).toBe('contradiction');
    expect(ask(coin({ spentBy: 4 }))).toBe('contradiction');
    expect(ask(coin({ spentBy: 3 }))).toBe('counted');
  });
  test('what a payment sent to somebody else isn’t this wallet’s', () => {
    expect(ask(hidden({ basketId: null, derivationPrefix: null, derivationSuffix: null }))).toBe('not-ours');
  });
  test('change of a payment that failed: unsure, until the chain shows it can never be', () => {
    const r = hidden({ transactionId: 3 });
    expect(ask(r)).toBe('no-spender');
    expect(ask(r, true)).toBe('never-was');
    // That proof is about the payment the coin is in. It says nothing when that one didn't fail.
    expect(ask(hidden(), true)).toBe('no-spender');
  });
});

test('no combination is ever quietly dropped', () => {
  const dropped = new Set<string>();
  for (const spendable of [true, false])
    for (const spentBy of [null, undefined, 1, 2, 3, 4, 7, 8, 99])
      for (const basketId of [null, 7])
        for (const path of [null, 'x'])
          for (const transactionId of [1, 3]) {
            const r = coin({
              spendable,
              spentBy,
              basketId,
              derivationPrefix: path,
              derivationSuffix: path,
              transactionId,
            });
            const { state } = coinState(r, { status, money: true });
            if (state === 'counted' || state === 'unsure') continue;
            dropped.add(state);
            const byOther = spentBy != null && spentBy !== transactionId;
            const settled = byOther && ['completed', 'sending'].includes(known[spentBy] ?? '');
            expect(settled || (basketId == null && path == null)).toBe(true);
            expect(spendable && state !== 'not-ours').toBe(false);
          }
  expect([...dropped].sort()).toEqual(['in-use', 'not-ours', 'spent']);
});
