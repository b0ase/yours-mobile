/** Which change isn't counted when two payments here use one coin (services/sameCoin.ts). Made-up payments. */
import { expect, test } from 'bun:test';
import { Script, Transaction } from '@bsv/sdk';
import { sameCoin, type SameCoinStore } from './sameCoin';

const COIN = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
let salt = 0;
const pay = (...from: [string, number][]) => {
  const tx = new Transaction();
  for (const [sourceTXID, sourceOutputIndex] of from)
    tx.addInput({ sourceTXID, sourceOutputIndex, unlockingScript: Script.fromHex('') } as never);
  for (let i = 0; i < 2; i++) tx.addOutput({ satoshis: 100 + ++salt, lockingScript: Script.fromHex('51') });
  return { txid: tx.id('hex'), rawTx: tx.toBinary() };
};
type Row = Record<string, unknown>;
const store = (txs: Row[], outs: Row[]): SameCoinStore => {
  const find =
    (rows: Row[]) =>
    async ({ partial }: { partial: Row }) =>
      rows.filter((r) => Object.entries(partial).every(([k, v]) => k === 'userId' || r[k] === v)) as never;
  return { findTransactions: find(txs), findOutputs: find(outs) };
};
const change = (t: { transactionId: number; txid: string }, over: Row = {}) => ({
  transactionId: t.transactionId,
  txid: t.txid,
  vout: 1,
  satoshis: 1_000 * t.transactionId,
  change: true,
  spendable: true,
  ...over,
});

const p = { transactionId: 1, status: 'nosend', ...pay([COIN, 0], [OTHER, 3]) };
/** Built on the first one's change, and another on that. */
const q = { transactionId: 2, status: 'nosend', ...pay([p.txid, 1]) };
const r = { transactionId: 3, status: 'nosend', ...pay([q.txid, 1]) };
const coin = (spentBy?: number) => ({ transactionId: 9, txid: COIN, vout: 0, satoshis: 5, spentBy, spendable: false });
const rows = (spentBy?: number) => [
  coin(spentBy),
  change(p, { spendable: false, spentBy: 2 }),
  change(q, { spendable: false, spentBy: 3 }),
  change(r),
];

test('the coin’s row says a payment in a block has it: every unsent payment built on it is out, and that is settled', async () => {
  const rival = { transactionId: 7, status: 'completed', txid: 'ef'.repeat(32) };
  const t = await sameCoin(store([p, q, r, rival], rows(7)), 1);
  expect([[...t.change], [...t.open], [...t.payments.keys()]]).toEqual([[[`${r.txid}.1`, 3_000]], [], [1, 2, 3]]);
  expect([...t.payments.get(1)!]).toEqual([`${COIN}.0`]);
});

test('the rival is known by its bytes alone: open while it is going out, settled once the network has it', async () => {
  for (const [status, open] of [
    ['sending', 1],
    ['unproven', 0],
  ] as const) {
    const rival = { transactionId: 7, status, ...pay([COIN, 0]) };
    const t = await sameCoin(store([p, q, r, rival], rows(1)), 1);
    expect([t.change.size, t.open.size]).toEqual([1, open]);
  }
});

test('every rival unsent: the one that leaves the least stays counted, with what is built on it', async () => {
  // p and what is built on it leave 3,000; the other leaves `sats`.
  for (const [sats, outOf, kept] of [
    [5_000, 7, [1, 2, 3]],
    [2_000, 1, [7]],
  ] as const) {
    const other = { transactionId: 7, status: 'nosend', ...pay([COIN, 0]) };
    const t = await sameCoin(store([p, q, r, other], [...rows(1), change(other, { satoshis: sats })]), 1);
    expect(t.payments.has(outOf)).toBe(true);
    for (const id of kept) expect(t.payments.has(id)).toBe(false);
    expect([...t.change.values()]).toEqual([outOf === 7 ? sats : 3_000]);
    expect([t.open.size, [...t.contested]]).toEqual([0, [`${COIN}.0`]]);
  }
});

test('the other one’s change isn’t counted here as it is: nothing is left out, and it isn’t settled', async () => {
  const copy = { transactionId: 7, status: 'nosend', ...pay([COIN, 0]) };
  const t = await sameCoin(store([p, q, r, copy], [...rows(1), change(copy, { spendable: false })]), 1);
  expect([t.change.size, t.open.size, [...t.contested]]).toEqual([0, 0, [`${COIN}.0`]]);
  expect(t.payments.has(1)).toBe(false);
});

test('three unsent, and then one of them goes out: one counted, then none of the other two', async () => {
  const a = { transactionId: 4, status: 'nosend', ...pay([COIN, 0]) };
  const b = { transactionId: 5, status: 'nosend', ...pay([COIN, 0]) };
  const c = { transactionId: 6, status: 'nosend', ...pay([COIN, 0]) };
  const outs = [coin(4), change(a), change(b), change(c)];
  const t = await sameCoin(store([a, b, c], outs), 1);
  expect([...t.payments.keys()]).toEqual([5, 6]);
  const gone = await sameCoin(store([a, { ...b, status: 'sending' }, c], outs), 1);
  expect([...gone.payments.keys()]).toEqual([4, 6]);
  expect([gone.open.size, gone.contested.size]).toEqual([2, 0]);
});

test('no rival, or one that failed: nothing', async () => {
  const failed = { transactionId: 7, status: 'failed', ...pay([COIN, 0]) };
  for (const by of [1, 7, undefined])
    expect((await sameCoin(store([p, q, r, failed], rows(by)), 1)).payments.size).toBe(0);
});
