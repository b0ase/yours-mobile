/**
 * More than one payment of an order is due (the wallet wasn't opened for a while): the person says which are paid. The
 * payment run (payDue.ts) only asks `agreed`; it never waits, and without a yes it pays none of them.
 *
 * A yes is for exactly the payments that were shown. If another falls due since, or some were paid in another window,
 * they are asked again. It is kept in memory only: a payment that didn't go through is tried again with the same yes
 * until the wallet is locked or closed. Closing the question is no answer: nothing is paid or skipped, and it comes back
 * the next time the wallet is opened, or from the order's own card.
 */
import { catchUp, paidBills, type PaidBills } from './paidBills';
import { billsToAsk, getPending, getSub, keepLatest, noteBills, pauseSub, saveSub, type Subscription } from './pots';

export type Bills = { id: string; from: number; due: number[] };
export type BillsAnswer = 'all' | 'latest' | 'none' | null;

let queue: readonly Bills[] = [];
const yes = new Set<string>();
const closed = new Set<string>();
const listeners = new Set<() => void>();
const keyOf = (b: Bills) => `${b.id}|${b.from}|${b.due.length}`;
const show = (next: readonly Bills[]) => {
  queue = next;
  listeners.forEach((l) => l());
};
const put = (b: Bills) => {
  if (queue.some((x) => keyOf(x) === keyOf(b))) return;
  // What is on the screen changes only when it is about the same order.
  show(queue.some((x) => x.id === b.id) ? queue.map((x) => (x.id === b.id ? b : x)) : [...queue, b]);
};

/** payDue: has the person said to pay all of these? If not, they are asked, once each time the wallet is opened. */
export const agreedToPay = (s: Subscription, due: number[]): boolean => {
  const b = { id: s.id, from: s.periodIndex, due };
  if (yes.has(keyOf(b))) return true;
  if (!closed.has(keyOf(b))) put(b);
  return false;
};

/**
 * A payment that was signed for these bills before the wallet was closed can be in the list of paid bills only. It is
 * brought back first, and then there is nothing to ask: it is sent as it was agreed. False: the list can't be read.
 */
const upToDate = async (id: string, bills: PaidBills | null): Promise<boolean> => {
  try {
    if (bills) await catchUp(bills, id);
    return true;
  } catch {
    noteBills(false, true); // nothing is paid now, whatever the answer; the card says why
    return false;
  }
};

/**
 * From the order's own card: the question again. True: a run should start now, since the list can't be read (it is what
 * finds out when it can) or a payment that was agreed to is waiting.
 */
export const askWhichToPay = async (
  id: string,
  now = Date.now(),
  bills: PaidBills | null = paidBills(),
): Promise<boolean> => {
  if (!(await upToDate(id, bills))) return true;
  const s = getSub(id);
  const due = s ? billsToAsk(s, now) : [];
  if (s && due.length) put({ id, from: s.periodIndex, due });
  return !!s && !!getPending(id);
};

/** Still what is due: not paid, paused, cancelled or skipped since, here or in another window. */
export const stillDue = (b: Bills, now = Date.now()): Subscription | null => {
  const s = getSub(b.id);
  return s && s.periodIndex === b.from && billsToAsk(s, now).length >= b.due.length ? s : null;
};

const answering = new WeakSet<Bills>();
/**
 * "None": it is paused first, whatever else is found. What was signed and never left is dropped; what may have left is
 * kept to be counted, and isn't sent again while the order is paused.
 */
const none = (id: string, now: number) => {
  const s = getSub(id);
  if (!s || (s.status !== 'active' && s.status !== 'lowFunds')) return;
  saveSub({ ...s, dropUnsent: true });
  pauseSub(id, now);
};

/** True: a run should start now. While one answer is looked at, a second tap is no answer. */
export const answerBills = async (
  b: Bills,
  answer: BillsAnswer,
  now = Date.now(),
  bills: PaidBills | null = paidBills(),
): Promise<boolean> => {
  if (answering.has(b)) return false;
  answering.add(b);
  show(queue.filter((x) => x !== b));
  try {
    if (answer === 'none') none(b.id, now);
    if (answer !== null && !(await upToDate(b.id, bills))) return true;
    if (answer === 'none') return false;
    if (!stillDue(b, now)) return answer !== null && !!getPending(b.id);
    if (answer === null) closed.add(keyOf(b));
    if (answer === 'all') yes.add(keyOf(b));
    if (answer === 'latest') return keepLatest(b.id, b.from, b.due.length, now);
    return answer === 'all';
  } finally {
    answering.delete(b);
  }
};

export const watchBills = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const billsWaiting = () => queue;
/** Locked: no question stays on the screen and no yes stays good. */
export const forgetBills = () => {
  yes.clear();
  closed.clear();
  show([]);
};
