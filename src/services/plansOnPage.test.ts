/** What a page for, or from, the backup leaves out of a payment that is only planned (services/plansOnPage.ts). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  _forgetPlans,
  _relaunchPlans,
  heldAsRead,
  holdPlans,
  leaveOutPlans,
  PLAN_YOUNG_MS,
  planClock,
  planGoesIn,
  youngFor,
} from './plansOnPage';

const plan = { transactionId: 1, status: 'unsigned', reference: 'p', updated_at: new Date() };
const paid = { transactionId: 2, status: 'unproven', txid: 'ab', reference: 'q' };
const store = (rows: object[] = []) => ({
  findTransactions: async ({ partial, status }: { partial: Record<string, unknown>; status?: string[] }) =>
    rows.filter(
      (r) =>
        (!status || status.includes((r as typeof plan).status)) &&
        Object.entries(partial).every(([k, v]) => k === 'userId' || (r as never)[k] === v),
    ),
});
const page = () => ({
  transactions: [{ ...plan }, { ...paid }],
  outputs: [
    { outputId: 1, transactionId: 1 }, // the plan's own
    { outputId: 2, transactionId: 2, spentBy: 1, spendable: false }, // a coin it sets aside
    { outputId: 3, transactionId: 2, spendable: true },
  ],
  commissions: [{ commissionId: 1, transactionId: 1 }],
  txLabelMaps: [
    { txLabelId: 1, transactionId: 1 },
    { txLabelId: 1, transactionId: 2 },
  ],
  outputTagMaps: [
    { outputTagId: 1, outputId: 2 },
    { outputTagId: 1, outputId: 3 },
  ],
});
const clock = { ...planClock };
beforeEach(() => {
  _forgetPlans();
  _relaunchPlans();
});
afterEach(() => void Object.assign(planClock, clock));

test('a push: the plan and every row that names it stay, a coin’s tags with it', async () => {
  const p = page();
  const read = await holdPlans(store([plan, paid]), p);
  expect(p).toEqual({
    transactions: [paid],
    outputs: [{ outputId: 3, transactionId: 2, spendable: true }],
    commissions: [],
    txLabelMaps: [{ txLabelId: 1, transactionId: 2 }],
    outputTagMaps: [{ outputTagId: 1, outputId: 3 }],
  } as never);
  expect(Object.fromEntries(Object.entries(read).map(([k, r]) => [k, r.filter((x) => x.held).length]))).toEqual({
    transactions: 1,
    outputs: 2,
    commissions: 1,
    txLabelMaps: 1,
    outputTagMaps: 1,
  });
  // A page with none of it is not touched; a plan that isn't on the page is looked up.
  const o = { outputs: [{ outputId: 9, transactionId: 2, spentBy: 1 }] };
  expect(Object.keys(await holdPlans(store([plan, paid]), o))).toEqual(['outputs']);
  // A site's payment left unsigned for longer goes, so that its coins are held back elsewhere too.
  const now = planClock.running();
  planClock.running = () => now + 3 * 60_000;
  expect(await holdPlans(store([plan, paid]), page())).toEqual({});
  const signed = { transactions: [{ ...plan, txid: 'cd' }], outputs: [{ outputId: 1, transactionId: 1 }] };
  expect(await holdPlans(store([{ ...plan, txid: 'cd' }]), signed)).toEqual({});
});

test('paging: a held row counts as read only when nothing before it still waits for the next page', () => {
  const read = [1, 2, 3, 4].map((n) => ({ id: String(n), held: n % 2 === 0, row: {} }));
  const sent = (...ids: number[]) => ids.map((outputId) => ({ outputId }));
  expect(heldAsRead('outputs', read, sent(1, 3))).toBe(2);
  expect(heldAsRead('outputs', read, sent(1))).toBe(1); // 3 waits: 4 must not count
  expect(heldAsRead('outputs', read, [])).toBe(0);
});

describe('how long a plan stays here', () => {
  const MIN = 60_000;
  let ran = 0; // the clock that only goes forward
  let date = 0; // the one a person, or the network, can set
  beforeEach(() => {
    ran = 1_000;
    date = Date.UTC(2027, 0, 2);
    Object.assign(planClock, { running: () => ran, date: () => date });
    _relaunchPlans();
  });
  const made = () => ({ ...plan, updated_at: new Date(date) });

  for (const [name, jump] of [
    ['set a year on', 365 * 24 * 60 * MIN],
    ['set a year back', -365 * 24 * 60 * MIN],
  ] as const)
    test(`the date ${name} while it is being signed: it still waits its two minutes, and no longer`, () => {
      const t = made();
      expect(youngFor('s', t)).toBe(PLAN_YOUNG_MS);
      date += jump;
      ran += MIN;
      expect(youngFor('s', t)).toBe(MIN);
      ran += MIN;
      expect(youngFor('s', t)).toBe(0);
    });

  test('left by a run before this one: it goes at once when its date is old enough, and after two minutes whatever its date', () => {
    const t = made();
    date += 10 * MIN;
    _relaunchPlans();
    expect(youngFor('s', t)).toBe(0);
    for (const ahead of [-MIN, 365 * 24 * 60 * MIN]) {
      const other = { ...t, reference: `dated ${ahead}`, updated_at: new Date(date + ahead) };
      expect(youngFor('s', other)).toBe(PLAN_YOUNG_MS);
      ran += 2 * MIN;
      expect(youngFor('s', other)).toBe(0);
    }
  });

  test('a push that kept one here says when to push again, once', async () => {
    await holdPlans(store([made()]), page(), 's|b|me');
    ran += MIN;
    expect(planGoesIn()).toBe(MIN);
    expect(planGoesIn()).toBe(undefined);
  });
});

describe('a pull', () => {
  test('another device’s plan stays out, and the coin it sets aside comes as used by it', async () => {
    const p = page();
    expect(await leaveOutPlans(store(), 1, 'k', p)).toBe(1);
    expect(p.transactions).toEqual([paid]);
    expect(p.outputs.map((o) => [o.outputId, o.spentBy, o.spendable])).toEqual([
      [2, 1, false], // used by it, and held back here (inboundSync.ts)
      [3, undefined, true],
    ]);
    // Its outputs may come on a page of their own.
    const next = { outputs: [{ outputId: 1, transactionId: 1 }] };
    await leaveOutPlans(store(), 1, 'k', next);
    expect(next.outputs).toEqual([]);
    // Signed: it comes whole.
    const whole = {
      transactions: [{ ...plan, status: 'unproven', txid: 'cd' }],
      outputs: [{ outputId: 1, transactionId: 1 }],
    };
    expect(await leaveOutPlans(store(), 1, 'k', whole)).toBe(0);
    expect([whole.transactions.length, whole.outputs.length]).toEqual([1, 1]);
  });
  test('this device’s own, back from the backup, is left as it is', async () => {
    const p = page();
    expect(await leaveOutPlans(store([plan]), 1, 'k', p)).toBe(0);
    expect(p).toEqual(page());
  });
});
