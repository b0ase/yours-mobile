/** More than one payment due: nothing is paid until the person has said which, and then exactly those. */
import { beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bills, BillsAnswer } from './billsDue';
import { keepGlobals } from '../../testing/stubGlobals';

keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
const {
  addSubscription,
  billsToAsk,
  cancelSub,
  claimPeriod,
  getPending,
  getSub,
  isPaying,
  keepLatest,
  listSubs,
  makePot,
  pauseSub,
  resumeSub,
  saveSub,
} = await import('./pots');
const { payDue: withList } = await import('./payDue');
/** Without the list of paid bills: this file is about the rest (paidBills.test.ts has the list). */
const payDue: typeof withList = (deps, now) => withList({ bills: null, ...deps }, now);
const asks = await import('./billsDue');
const { agreedToPay, billsWaiting, forgetBills } = asks;
const answerBills = (b: Bills, a: BillsAnswer, now: number) => asks.answerBills(b, a, now, null);
const askWhichToPay = (id: string, now: number) => asks.askWhichToPay(id, now, null);
const { BillsDueCard } = await import('./BillsDueHost');
const { SubscriptionCard } = await import('./SubscriptionCard');
const { getAgentLog, setAgentDailyCap, setAgentStopped } = await import('../agents/agentAccounts');

const DAY = 86_400_000;
const NOW = Date.parse('2026-03-10T12:00:00Z');
let paid: number[] = [];
let short = false;
let told: string[] = [];
/** What reached the payee: which payment paid each bill. */
let bills: [bill: number, tx: string][] = [];
let send: 'ok' | 'arrives, no answer' | 'lost' = 'ok';
let whileSigning: () => unknown = () => undefined;
const run = (now = NOW) =>
  payDue(
    {
      bsvUsd: 50,
      agreed: agreedToPay,
      resolve: async () => '1L',
      sign: async (_p, outs) => {
        if (short) throw new Error('Not enough in the pot');
        await whileSigning();
        paid.push(outs.length);
        return { rawTx: `tx${paid.length}`, txid: `tx${paid.length}` };
      },
      broadcast: async (tx) => {
        const p = listSubs()
          .map((s) => getPending(s.id))
          .find((x) => x?.rawTx === tx)!;
        if (send !== 'lost' && !bills.some(([, t]) => t === tx))
          for (let i = 0; i < p.count; i++) bills.push([p.periodIndex + i, tx]);
        if (send !== 'ok') throw new Error('no answer');
      },
      spendingPaused: async () => false,
      notify: (t) => void told.push(t),
      bills: null, // no shared list, also when another test file left an indexedDB behind (the list: twoWindows.test.ts)
    },
    now,
  );
type New = Partial<Parameters<typeof addSubscription>[0]>;
/** Three due unless said otherwise. */
const order = (p: New = {}) => {
  makePot('1Pot', 'Rent', undefined, NOW);
  setAgentDailyCap('1Pot', null);
  return addSubscription(
    {
      potId: '1Pot',
      payee: { name: 'Landlord', address: '1L' },
      amount: { value: 10, currency: 'USD' },
      period: 'day',
      start: NOW - 2 * DAY - 1000,
      maxCount: null,
      ...p,
    },
    50,
    NOW,
  );
};
const shown = () => billsWaiting().map((b) => [getSub(b.id)?.payee.name, b.due.length]);

beforeEach(() => {
  mem.clear();
  forgetBills();
  paid = [];
  told = [];
  short = false;
  bills = [];
  send = 'ok';
  whileSigning = () => undefined;
});

test('one due is paid without a question; from two on, nothing is until the person answers', async () => {
  order({ start: NOW - 1000 });
  await run();
  expect([paid, shown()]).toEqual([[1], []]);
  mem.clear();
  const s = order({ start: NOW - DAY - 1000 });
  for (let i = 0; i < 3; i++) expect((await run())[0].ok).toBe(false);
  expect([paid, shown()]).toEqual([[1], [['Landlord', 2]]]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 0, paidCount: 0, status: 'active' });
  expect(told).toEqual([]); // waiting for an answer is no failed payment
});

test('pay all: in one payment', async () => {
  const s = order();
  await run();
  expect(await answerBills(billsWaiting()[0], 'all', NOW)).toBe(true);
  await run();
  expect(paid).toEqual([3]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 3, paidCount: 3 });
  expect(shown()).toEqual([]);
});

test('only the latest: one payment, and the others are never asked for again', async () => {
  const s = order();
  await run();
  expect(await answerBills(billsWaiting()[0], 'latest', NOW)).toBe(true);
  await run();
  await run();
  expect(paid).toEqual([1]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 3, paidCount: 1 });
  expect(getAgentLog('1Pot').some((l) => l.detail === 'Skipped 2 missed payments to Landlord')).toBe(true);
  expect(shown()).toEqual([]);
});

test('none, and pause it: nothing is paid, also after it is resumed', async () => {
  const s = order();
  await run();
  expect(await answerBills(billsWaiting()[0], 'none', NOW)).toBe(false);
  expect(getSub(s.id)?.status).toBe('paused');
  await run();
  resumeSub(s.id, NOW);
  await run();
  expect([paid, shown()]).toEqual([[], []]);
  await run(NOW + DAY); // the next one, by itself
  expect(paid).toEqual([1]);
});

test('closed: nothing is paid or skipped, it isn’t asked over and over, and it is asked at the next opening', async () => {
  const s = order();
  await run();
  expect(await answerBills(billsWaiting()[0], null, NOW)).toBe(false);
  for (let i = 0; i < 3; i++) await run();
  expect([paid, shown()]).toEqual([[], []]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 0, paidCount: 0, status: 'active' });
  // From its own card.
  await askWhichToPay(s.id, NOW);
  expect(shown()).toEqual([['Landlord', 3]]);
  await answerBills(billsWaiting()[0], null, NOW);
  forgetBills(); // locked, or the app started again
  await run();
  expect(shown()).toEqual([['Landlord', 3]]);
  expect(paid).toEqual([]);
});

test('pay all, but the pot is short: tried again with the same answer, never fewer and never with a new question', async () => {
  const s = order();
  await run();
  await answerBills(billsWaiting()[0], 'all', NOW);
  short = true;
  expect((await run())[0].ok).toBe(false);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 0, status: 'lowFunds' });
  short = false;
  await run();
  expect([paid, shown()]).toEqual([[3], []]);
});

test('a yes is only for what was shown: with one more due since, it is asked again', async () => {
  order();
  await run();
  short = true;
  await answerBills(billsWaiting()[0], 'all', NOW);
  await run();
  short = false;
  await run(NOW + DAY);
  expect([paid, shown()]).toEqual([[], [['Landlord', 4]]]);
});

test('a question that is out of date does nothing', async () => {
  for (const change of [
    (id: string) => cancelSub(id, NOW),
    (id: string) => pauseSub(id, NOW),
    (id: string) => void saveSub({ ...getSub(id)!, periodIndex: 3, paidCount: 3 }), // paid in another window
  ])
    for (const answer of ['all', 'latest', 'none'] as const) {
      mem.clear();
      forgetBills();
      const s = order();
      await run();
      const [b] = billsWaiting();
      change(s.id);
      const was = getSub(s.id)!;
      expect(await answerBills(b, answer, NOW)).toBe(false);
      // "None, and pause it" pauses, whatever happened to the bills it was about.
      if (answer === 'none' && was.status === 'active')
        expect(getSub(s.id)).toMatchObject({ status: 'paused', periodIndex: 3, paidCount: 3 });
      else expect(getSub(s.id)).toEqual(was);
      await run();
      expect(paid).toEqual([]);
    }
});

test('two orders: each has its own question, and an answer is for that one', async () => {
  const a = order();
  const b = order({ payee: { name: 'Gym', address: '1G' } });
  await run();
  expect(shown().sort()).toEqual([
    ['Gym', 3],
    ['Landlord', 3],
  ]);
  await answerBills(billsWaiting().find((x) => x.id === a.id)!, 'all', NOW);
  await run();
  expect(paid).toEqual([3]);
  expect(getSub(b.id)?.periodIndex).toBe(0);
});

test('an app subscription owes the latest only: that one is paid, without a question', async () => {
  const s = order({ catchUp: 'latest' });
  await askWhichToPay(s.id, NOW);
  expect(shown()).toEqual([]);
  await run();
  await run();
  expect([paid, shown()]).toEqual([[1], []]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 3, paidCount: 1 });
});

test('a stopped pot: no question, since nothing could be paid', async () => {
  order();
  setAgentStopped('1Pot', true);
  expect((await run())[0].ok).toBe(false);
  expect([paid, shown()]).toEqual([[], []]);
});

describe('while a payment for these bills is on its way', () => {
  const two = () => order({ start: NOW - DAY - 1000 });
  /** Asked, "Pay all", and the sending gives no answer. */
  const waiting = async (how: typeof send) => {
    const s = two();
    await run();
    const [asked] = billsWaiting();
    await answerBills(asked, 'all', NOW);
    send = how;
    expect((await run())[0].ok).toBe(false);
    expect(getPending(s.id)).toMatchObject({ periodIndex: 0, count: 2 });
    return { s, asked };
  };

  for (const how of ['arrives, no answer', 'lost'] as const)
    test(`no question, and no answer is taken (${how}); then it is counted, each bill once`, async () => {
      const { s, asked } = await waiting(how);
      expect(billsToAsk(getSub(s.id)!, NOW)).toEqual([]);
      await askWhichToPay(s.id, NOW);
      expect(shown()).toEqual([]);
      const was = getSub(s.id);
      // It changes nothing; the one that waits is looked at now.
      for (const a of ['all', 'latest'] as const) expect(await answerBills(asked, a, NOW)).toBe(true);
      expect(keepLatest(s.id, 0, 2, NOW)).toBe(false);
      expect(getSub(s.id)).toEqual(was);
      send = 'ok';
      await run();
      await run();
      expect(bills.map(([b]) => b)).toEqual([0, 1]);
      expect(getSub(s.id)).toMatchObject({ periodIndex: 2, paidCount: 2 });
    });

  test('its card says so, without the button to choose', async () => {
    const card = (id: string) => renderToStaticMarkup(createElement(SubscriptionCard, { sub: getSub(id)! }));
    const s = order({ start: Date.now() - DAY - 1000 });
    expect(card(s.id)).toContain('2 payments are due. Choose which to pay');
    expect(card(s.id)).not.toContain('waiting to go through');
    claimPeriod(s.id, 0, 'some window');
    expect(card(s.id)).toContain('A payment is waiting to go through.');
    expect(card(s.id)).not.toContain('Choose which to pay');
  });

  test('two windows: one is signing "Pay all" when "Only the latest" is picked in the other', async () => {
    const s = two();
    await run();
    const [asked] = billsWaiting();
    await answerBills(asked, 'all', NOW);
    let took: boolean | null = null;
    whileSigning = async () => void (took = await answerBills(asked, 'latest', NOW));
    await run();
    whileSigning = () => undefined;
    await run();
    expect(took as boolean | null).toBe(false);
    expect(bills.map(([b]) => b)).toEqual([0, 1]);
    expect(getSub(s.id)).toMatchObject({ periodIndex: 2, paidCount: 2 });
  });

  test('another window is paying them: nothing is asked here', async () => {
    const s = two();
    claimPeriod(s.id, 0, 'the other window', NOW);
    await run();
    expect([paid, shown()]).toEqual([[], []]);
    // It was closed half-way: its claim runs out.
    await run(NOW + 3 * 60_000);
    expect(shown()).toEqual([['Landlord', 2]]);
  });

  test('moved on while it was being signed: that payment is never recorded or sent', async () => {
    const s = two();
    await run();
    await answerBills(billsWaiting()[0], 'all', NOW);
    // Signed for longer than a claim lasts, so the other window could decide.
    whileSigning = () => void saveSub({ ...getSub(s.id)!, periodIndex: 1 });
    expect((await run())[0].ok).toBe(false);
    expect([getPending(s.id), bills]).toEqual([null, []]);
    whileSigning = () => undefined;
    await run();
    expect(bills.map(([b]) => b)).toEqual([1]);
  });

  test('paused and resumed meanwhile: the one that waits is counted, and pays for no bill twice', async () => {
    const { s } = await waiting('lost');
    pauseSub(s.id, NOW);
    resumeSub(s.id, NOW);
    send = 'ok';
    await run();
    await run(NOW + DAY);
    expect(bills.map(([b]) => b)).toEqual([0, 1, 2]);
    expect(getSub(s.id)).toMatchObject({ periodIndex: 3, paidCount: 3 });
  });

  test('the last of a fixed number waits, and it is paused and resumed: still settled, and then it is over', async () => {
    const s = order({ start: NOW - 1000, maxCount: 1 });
    send = 'arrives, no answer';
    await run();
    pauseSub(s.id, NOW);
    resumeSub(s.id, NOW);
    send = 'ok';
    await run();
    expect(getPending(s.id)).toBeNull();
    expect(getSub(s.id)).toMatchObject({ status: 'ended', periodIndex: 1, paidCount: 1 });
  });

  test('one bill sent without an answer, and the next falls due: not counted as two unpaid', async () => {
    const s = order({ start: NOW - 1000 });
    send = 'arrives, no answer';
    await run();
    expect(isPaying(s.id, NOW + DAY)).toBe(true);
    expect(billsToAsk(getSub(s.id)!, NOW + DAY)).toEqual([]);
    send = 'ok';
    await run(NOW + DAY);
    expect(shown()).toEqual([]);
    expect(bills.map(([b]) => b)).toEqual([0, 1]);
  });

  test('anything in any order: no bill is ever paid twice, and what was paid is what is counted', async () => {
    let waited = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      mem.clear();
      forgetBills();
      paid = [];
      bills = [];
      let x = seed * 2654435761;
      const pick = (n: number) => {
        x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
        return (x >>> 8) % n;
      };
      let now = NOW;
      const s = order({ start: NOW - pick(4) * DAY - 1000, maxCount: pick(3) ? null : 5 });
      const asked: ReturnType<typeof billsWaiting>[number][] = [];
      const act = async () => {
        const b = asked[pick(asked.length || 1)];
        const what = pick(8);
        if (what < 5 && b) {
          if (isPaying(s.id, now)) waited++;
          await answerBills(b, (['all', 'all', 'latest', 'latest', 'none'] as const)[what], now);
        } else if (what === 5) pauseSub(s.id, now);
        else if (what === 6) resumeSub(s.id, now);
        else await askWhichToPay(s.id, now);
      };
      for (let i = 0; i < 12; i++) {
        send = (['ok', 'ok', 'arrives, no answer', 'lost'] as const)[pick(4)];
        whileSigning = pick(3) ? () => undefined : act;
        await run(now);
        asked.push(...billsWaiting());
        act();
        if (!pick(3)) now += DAY;
        if (!pick(6)) forgetBills();
      }
      send = 'ok';
      whileSigning = () => undefined;
      resumeSub(s.id, now);
      await run(now);
      const each = bills.map(([b]) => b);
      const end = getSub(s.id)!;
      expect({
        seed,
        twice: each.length - new Set(each).size,
        counted: end.paidCount,
        waiting: getPending(s.id),
      }).toEqual({ seed, twice: 0, counted: each.length, waiting: null });
    }
    expect(waited).toBeGreaterThan(500); // it did answer while one was on its way
  });
});

describe('what the question shows', () => {
  const html = (p: New = {}, blocked?: string) => {
    const sub = order(p);
    const due = [2, 1, 0].map((d) => NOW - d * DAY - 1000);
    return renderToStaticMarkup(
      createElement(BillsDueCard, { sub, due, potName: 'Rent', blocked, onAnswer: () => undefined }),
    );
  };
  const buttons = (h: string) => h.match(/<button[^>]*>.*?<\/button>/g)!;

  test('every date and amount, the total, and three answers that look the same', () => {
    const h = html();
    expect(h.match(/<li/g)).toHaveLength(3);
    expect(h.match(/\$10\.00/g)).toHaveLength(4); // three rows, and the latest
    const [close, ...three] = buttons(h);
    expect(close).toContain('Close');
    expect(
      three.map((b) =>
        b
          .replace(/<[^>]+>/g, ' ')
          .trim()
          .replace(/ +/g, ' '),
      ),
    ).toEqual(['Pay all 3 $30.00', 'Only the latest $10.00', 'None, and pause it']);
    expect(new Set(three.map((b) => b.match(/<button[^>]*>/)![0])).size).toBe(1);
    expect(h).not.toMatch(/autofocus/i);
  });

  test('a fixed number of payments: skipped ones still count', () => {
    expect(html({ maxCount: 12 })).toContain('still count towards the 12');
    expect(html()).not.toContain('still count');
  });

  test('all of them can’t be paid: said why, and only that answer is off', () => {
    const [, all, latest, none] = buttons(html({}, 'Over the daily limit'));
    expect(all).toContain('disabled=""');
    expect(latest + none).not.toContain('disabled=""');
  });
});
