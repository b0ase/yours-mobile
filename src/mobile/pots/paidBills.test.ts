/** The list of paid bills every window shares: what happens when something stops half-way, or can't be read. */
import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
const {
  BILLS_UNREAD_TEXT,
  addSubscription,
  billsToAsk,
  billsUnread,
  cancelSub,
  claimPeriod,
  getPending,
  getSub,
  makePot,
  noteBills,
  pauseSub,
  savePending,
  saveSub,
} = await import('./pots');
const { agreedToPay, answerBills, askWhichToPay, billsWaiting, forgetBills } = await import('./billsDue');
const { SubscriptionCard } = await import('./SubscriptionCard');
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
let told: boolean[] = [];
const pay = (over: Partial<PaidBills> = {}, now = NOW, more: Partial<Parameters<typeof payDue>[0]> = {}) =>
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
      agreed: agreedToPay,
      tellUnread: (unread) => void told.push(unread),
      ...more,
    },
    now,
  );
const bad = () => Promise.reject(new Error('not readable'));

beforeEach(() => {
  mem.clear();
  noteBills(true);
  forgetBills();
  told = [];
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

describe('the list can’t be used', () => {
  const card = () => renderToStaticMarkup(createElement(SubscriptionCard, { sub: getSub(id)! }));

  test('no IndexedDB at all: nothing is signed or sent', async () => {
    const had = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    delete (globalThis as Record<string, unknown>).indexedDB;
    try {
      expect((await pay({}, NOW, { bills: undefined }))[0].ok).toBe(false);
      expect([signed, sent]).toEqual([0, []]);
    } finally {
      if (had) Object.defineProperty(globalThis, 'indexedDB', had);
    }
  });

  for (const step of ['signed', 'take', 'sign', 'isFor', 'done'] as const)
    test(`${step}: said after the second run, once, and no more when it is back`, async () => {
      await pay({ [step]: bad });
      expect([billsUnread(), told]).toEqual([false, []]);
      for (let i = 0; i < 3; i++) await pay({ [step]: bad });
      expect([billsUnread(), told]).toEqual([true, [true]]);
      expect(card()).toContain(BILLS_UNREAD_TEXT);
      await pay();
      expect([billsUnread(), told]).toEqual([false, [true, false]]);
      expect(card()).not.toContain('Payments are paused');
      expect(getSub(id)).toMatchObject({ periodIndex: 1, paidCount: 1 });
    });

  test('one bad run now and then is no news', async () => {
    for (let i = 0; i < 3; i++) {
      await pay({ signed: bad });
      await pay();
    }
    expect(told).toEqual([]);
  });

  test('a cancelled order doesn’t say it', () => {
    noteBills(false, true);
    cancelSub(id);
    expect(card()).not.toContain('Payments are paused');
  });

  test('locked or being removed: nothing more is started, and nothing is said', async () => {
    expect(await pay({ signed: bad }, NOW, { stopped: () => true })).toEqual([]);
    let stop = false;
    await pay({}, NOW, { resolve: async () => ((stop = true), '1L'), stopped: () => stop });
    expect([signed, told]).toEqual([0, []]);
    // Removed while one was on its way: the list is closed by then, which is no news either.
    stop = false;
    for (let i = 0; i < 3; i++) {
      stop = false;
      await pay({ done: () => ((stop = true), bad()) }, NOW, { stopped: () => stop });
    }
    expect([told, billsUnread()]).toEqual([[], false]);
  });
});

test('counted by an older version that stopped before it cleared the record: not one too many', async () => {
  saveSub({
    ...getSub(id)!,
    start: NOW - 6 * DAY - 1000,
    periodIndex: 7,
    paidCount: 7,
    lastReceipt: { at: NOW, txid: 'old', usd: 10, sats: 1 },
  });
  savePending({ ...waiting('old'), periodIndex: 6 });
  for (let i = 0; i < 3; i++) await pay();
  expect(getSub(id)).toMatchObject({ periodIndex: 7, paidCount: 7 });
  expect(getPending(id)).toBeNull();
  await pay({}, NOW + DAY);
  expect(getSub(id)).toMatchObject({ periodIndex: 8, paidCount: 8 });
});

describe('a payment for several that was signed before the wallet was closed', () => {
  const three = () => saveSub({ ...getSub(id)!, start: NOW - 2 * DAY - 1000 });
  /** Agreed to and signed, written in the list, and closed before anything else was. */
  const crash = async () => {
    three();
    await pay();
    await answerBills(billsWaiting()[0], 'all', NOW, bills);
    answer = false;
    await pay();
    mem.delete('bwallet.pots.pending');
    forgetBills();
    sent = [];
    answer = true;
    expect(billsToAsk(getSub(id)!, NOW)).toHaveLength(3); // nothing here knows of it
  };
  const once = async () => {
    await pay();
    expect([signed, sent]).toEqual([1, ['raw1']]);
    expect(getSub(id)).toMatchObject({ periodIndex: 3, paidCount: 3 });
  };

  test('from its card: it isn’t asked again, and that payment goes out', async () => {
    await crash();
    await askWhichToPay(id, NOW, bills);
    expect(billsWaiting()).toEqual([]);
    await once();
  });

  for (const a of ['all', 'latest', 'none'] as const)
    test(`a question that was still on the screen: "${a}" changes nothing`, async () => {
      three();
      await pay();
      const [asked] = billsWaiting();
      await crash();
      expect(await answerBills(asked, a, NOW, bills)).toBe(false);
      expect(getSub(id)).toMatchObject({ periodIndex: 0, status: 'active' });
      await once();
    });

  test('cancelled instead: it is not sent', async () => {
    await crash();
    cancelSub(id);
    await pay();
    expect(sent).toEqual([]);
  });

  test('the list can’t be read: no question and no answer, and the card says why', async () => {
    three();
    await pay();
    const [asked] = billsWaiting();
    const unread = { ...bills, signed: bad };
    expect(await answerBills(asked, 'latest', NOW, unread)).toBe(false);
    expect(getSub(id)).toMatchObject({ periodIndex: 0 });
    await askWhichToPay(id, NOW, unread);
    expect([billsWaiting(), billsUnread()]).toEqual([[], true]);
  });

  test('a second tap while the first is looked at is no answer', async () => {
    three();
    await pay();
    const [asked] = billsWaiting();
    const first = answerBills(asked, 'all', NOW, bills);
    expect(await answerBills(asked, 'latest', NOW, bills)).toBe(false);
    expect(await first).toBe(true);
    expect(getSub(id)?.periodIndex).toBe(0);
  });
});
