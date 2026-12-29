/** More than one payment due: nothing is paid until the person has said which, and then exactly those. */
import { beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { keepGlobals } from '../../testing/stubGlobals';

keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
const { addSubscription, cancelSub, getSub, makePot, pauseSub, resumeSub, saveSub } = await import('./pots');
const { payDue } = await import('./payDue');
const { agreedToPay, answerBills, askWhichToPay, billsWaiting, forgetBills } = await import('./billsDue');
const { BillsDueCard } = await import('./BillsDueHost');
const { getAgentLog, setAgentDailyCap, setAgentStopped } = await import('../agents/agentAccounts');

const DAY = 86_400_000;
const NOW = Date.parse('2026-03-10T12:00:00Z');
let paid: number[] = [];
let short = false;
let told: string[] = [];
const run = (now = NOW) =>
  payDue(
    {
      bsvUsd: 50,
      agreed: agreedToPay,
      resolve: async () => '1L',
      sign: async (_p, outs) => {
        if (short) throw new Error('Not enough in the pot');
        paid.push(outs.length);
        return { rawTx: 'raw', txid: `tx${paid.length}` };
      },
      broadcast: async () => undefined,
      spendingPaused: async () => false,
      notify: (t) => void told.push(t),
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
  expect(answerBills(billsWaiting()[0], 'all', NOW)).toBe(true);
  await run();
  expect(paid).toEqual([3]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 3, paidCount: 3 });
  expect(shown()).toEqual([]);
});

test('only the latest: one payment, and the others are never asked for again', async () => {
  const s = order();
  await run();
  expect(answerBills(billsWaiting()[0], 'latest', NOW)).toBe(true);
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
  expect(answerBills(billsWaiting()[0], 'none', NOW)).toBe(false);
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
  expect(answerBills(billsWaiting()[0], null, NOW)).toBe(false);
  for (let i = 0; i < 3; i++) await run();
  expect([paid, shown()]).toEqual([[], []]);
  expect(getSub(s.id)).toMatchObject({ periodIndex: 0, paidCount: 0, status: 'active' });
  // From its own card.
  askWhichToPay(s.id, NOW);
  expect(shown()).toEqual([['Landlord', 3]]);
  answerBills(billsWaiting()[0], null, NOW);
  forgetBills(); // locked, or the app started again
  await run();
  expect(shown()).toEqual([['Landlord', 3]]);
  expect(paid).toEqual([]);
});

test('pay all, but the pot is short: tried again with the same answer, never fewer and never with a new question', async () => {
  const s = order();
  await run();
  answerBills(billsWaiting()[0], 'all', NOW);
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
  answerBills(billsWaiting()[0], 'all', NOW);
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
      const was = getSub(s.id);
      expect(answerBills(b, answer, NOW)).toBe(false);
      expect(getSub(s.id)).toEqual(was);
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
  answerBills(billsWaiting().find((x) => x.id === a.id)!, 'all', NOW);
  await run();
  expect(paid).toEqual([3]);
  expect(getSub(b.id)?.periodIndex).toBe(0);
});

test('an app subscription owes the latest only: that one is paid, without a question', async () => {
  const s = order({ catchUp: 'latest' });
  askWhichToPay(s.id, NOW);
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
