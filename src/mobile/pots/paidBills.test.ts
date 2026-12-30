/** The list of paid bills every window shares: what happens when something stops half-way, or can't be read. */
import { beforeEach, expect, setSystemTime, test } from 'bun:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { keepGlobals, stubGlobals } from '../../testing/stubGlobals';

keepGlobals('localStorage', 'IDBKeyRange');
const mem = new Map<string, string>();
stubGlobals({
  IDBKeyRange,
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
});
const { addSubscription, claimPeriod, getPending, getSub, makePot, pauseSub, savePending, saveSub } =
  await import('./pots');
const { payDue } = await import('./payDue');
const { catchUp, openPaidBills, TAKEN_TTL_MS } = await import('./paidBills');
type PaidBills = ReturnType<typeof openPaidBills>;

const DAY = 86_400_000;
const NOW = Date.parse('2026-03-10T12:00:00Z');
let bills: PaidBills;
let id = '';
let signed = 0;
let sent: string[] = [];
let answer = true;
const pay = (over: Partial<PaidBills> = {}, now = NOW) =>
  payDue(
    {
      bsvUsd: 50,
      bills: { ...bills, ...over },
      resolve: async () => '1L',
      sign: async () => ({ rawTx: `raw${++signed}`, txid: `tx${signed}` }),
      broadcast: async (raw) => {
        sent.push(raw);
        if (!answer) throw new Error('no answer');
      },
      spendingPaused: async () => false,
    },
    now,
  );
const bad = () => Promise.reject(new Error('not readable'));

beforeEach(() => {
  mem.clear();
  bills = openPaidBills(new IDBFactory());
  signed = 0;
  sent = [];
  answer = true;
  makePot('1Pot', 'Rent', undefined, NOW);
  id = addSubscription(
    {
      potId: '1Pot',
      payee: { name: 'Landlord', address: '1L' },
      amount: { value: 10, currency: 'USD' },
      period: 'day',
      start: NOW - 1000,
      maxCount: null,
    },
    50,
    NOW,
  ).id;
});

test('an older copy written back over a payment: not paid again, and put right', async () => {
  const old = new Map(mem);
  await pay();
  expect(sent).toEqual(['raw1']);
  mem.clear();
  for (const [k, v] of old) mem.set(k, v);
  expect(getSub(id)).toMatchObject({ periodIndex: 0, paidCount: 0 });
  await pay();
  expect(sent).toEqual(['raw1']);
  expect(getSub(id)).toMatchObject({ periodIndex: 1, paidCount: 1, status: 'active', lastReceipt: { txid: 'tx1' } });
  await pay({}, NOW + DAY);
  expect(getSub(id)).toMatchObject({ periodIndex: 2, paidCount: 2 });
});

test('paused, in an older copy: the count is put right and it stays paused', async () => {
  const old = mem.get('bwallet.subs')!;
  await pay();
  mem.set('bwallet.subs', old);
  pauseSub(id, NOW);
  await pay();
  expect(getSub(id)).toMatchObject({ status: 'paused', periodIndex: 1, paidCount: 1 });
});

test('the last of a fixed number, in an older copy: over', async () => {
  saveSub({ ...getSub(id)!, maxCount: 1 });
  const old = mem.get('bwallet.subs')!;
  await pay();
  mem.set('bwallet.subs', old);
  await pay();
  expect(getSub(id)).toMatchObject({ status: 'ended', periodIndex: 1 });
  expect(signed).toBe(1);
});

for (const step of ['signed', 'take', 'sign', 'isFor'] as const)
  test(`the list can’t be used (${step}): nothing is sent, and it is paid the next time, once`, async () => {
    expect((await pay({ [step]: bad }))[0].ok).toBe(false);
    expect(sent).toEqual([]);
    // Nor signed, when it is known before.
    if (step === 'signed' || step === 'take') expect(signed).toBe(0);
    expect((await pay())[0].ok).toBe(true);
    await pay();
    expect(sent).toHaveLength(1);
    expect(getSub(id)).toMatchObject({ periodIndex: 1, paidCount: 1 });
  });

test('sent, but it can’t be written down as done: its record stays, and it is counted once', async () => {
  expect((await pay({ done: bad }))[0].ok).toBe(false);
  expect(getPending(id)?.txid).toBe('tx1');
  await pay();
  await pay();
  expect(signed).toBe(1);
  expect(getSub(id)).toMatchObject({ periodIndex: 1, paidCount: 1 });
});

test('closed between writing the signed payment down and keeping it: that same one is sent, no other is signed', async () => {
  const before = mem.get('bwallet.pots.pending');
  answer = false;
  await pay();
  if (before === undefined) mem.delete('bwallet.pots.pending');
  else mem.set('bwallet.pots.pending', before);
  expect(getPending(id)).toBeNull();
  answer = true;
  await pay();
  expect([signed, new Set(sent)]).toEqual([1, new Set(['raw1'])]);
  expect(getSub(id)).toMatchObject({ periodIndex: 1, paidCount: 1 });
});

test('another window has taken it: left alone, until that one is long gone', async () => {
  setSystemTime(NOW);
  try {
    expect(await bills.take(id, 0, 1, 'the other')).toBe(true);
    expect((await pay())[0].ok).toBe(false);
    expect(signed).toBe(0);
    setSystemTime(NOW + TAKEN_TTL_MS + 1);
    await pay();
    expect(sent).toEqual(['raw1']);
  } finally {
    setSystemTime();
  }
});

test('taken from a window that was asleep while it signed: what that one signed is not sent', async () => {
  setSystemTime(NOW);
  try {
    const slow = pay({
      sign: async (p, by, before) => {
        setSystemTime(NOW + TAKEN_TTL_MS + 1);
        expect(await bills.take(id, 0, 1, 'the other')).toBe(true);
        return bills.sign(p, by, before);
      },
    });
    expect((await slow)[0].ok).toBe(false);
    expect([sent, getPending(id)]).toEqual([[], null]);
  } finally {
    setSystemTime();
  }
});

const waiting = (txid: string) => ({
  subId: id,
  potId: '1Pot',
  periodIndex: 0,
  count: 1,
  dueTimes: [NOW - 1000],
  rawTx: `raw ${txid}`,
  txid,
  usd: 10,
  at: NOW,
});
test('a payment waiting from before there was a list goes out, and is in it from then on', async () => {
  savePending(waiting('old'));
  await pay();
  expect([signed, sent]).toEqual([0, ['raw old']]);
  expect((await bills.signed(id)).map((r) => [r.period, r.p?.txid, !!r.done])).toEqual([[0, 'old', true]]);
});

test('one from before there was a list, and the list can’t be read: it is kept, and goes out later', async () => {
  savePending(waiting('old'));
  await pay({ isFor: bad });
  expect([sent, getPending(id)?.txid]).toEqual([[], 'old']);
  await pay();
  expect([signed, sent]).toEqual([0, ['raw old']]);
});

test('a bill that is paid can’t be taken, by anyone, however long ago', async () => {
  await pay();
  setSystemTime(Date.now() + 10 * TAKEN_TTL_MS);
  try {
    expect(await bills.take(id, 0, 1, 'the other')).toBe(false);
    expect(await bills.take(id, 0, 2, 'the other')).toBe(false); // nor together with one that isn't
    expect(await bills.take(id, 1, 1, 'the other')).toBe(true);
  } finally {
    setSystemTime();
  }
});

test('a waiting payment for a bill that another one has paid is never sent', async () => {
  await pay();
  savePending(waiting('other'));
  await pay();
  expect(sent).toEqual(['raw1']);
  expect(getPending(id)).toBeNull();
  expect(getSub(id)).toMatchObject({ periodIndex: 1, paidCount: 1 });
});

test('paid before there was a list: those are kept in the count', async () => {
  saveSub({ ...getSub(id)!, start: NOW - 7 * DAY - 1000, periodIndex: 7, paidCount: 5 });
  await pay();
  expect(getSub(id)).toMatchObject({ periodIndex: 8, paidCount: 6 });
  // Also when the copy that comes back has fewer.
  saveSub({ ...getSub(id)!, periodIndex: 7, paidCount: 0 });
  await catchUp(bills, id);
  expect(getSub(id)).toMatchObject({ periodIndex: 8, paidCount: 6 });
  // Or more: two windows counted the same payment.
  saveSub({ ...getSub(id)!, paidCount: 7 });
  await catchUp(bills, id);
  expect(getSub(id)).toMatchObject({ periodIndex: 8, paidCount: 6 });
});

test('a note that it is being paid, brought back by an old copy, doesn’t hold the bill up', async () => {
  expect(claimPeriod(id, 0, 'long done', NOW)).toBe(true);
  expect((await pay())[0].ok).toBe(true);
  expect(sent).toEqual(['raw1']);
});
