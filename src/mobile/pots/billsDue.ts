/**
 * More than one payment of an order is due (the wallet wasn't opened for a while): the person says which are paid. The
 * payment run (payDue.ts) only asks `agreed`; it never waits, and without a yes it pays none of them.
 *
 * A yes is for exactly the payments that were shown. If another falls due since, or some were paid in another window,
 * they are asked again. It is kept in memory only: a payment that didn't go through is tried again with the same yes
 * until the wallet is locked or closed. Closing the question is no answer: nothing is paid or skipped, and it comes back
 * the next time the wallet is opened, or from the order's own card.
 */
import { billsToAsk, getSub, keepLatest, pauseSub, type Subscription } from './pots';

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

/** From the order's own card: the question again. */
export const askWhichToPay = (id: string, now = Date.now()) => {
  const s = getSub(id);
  const due = s ? billsToAsk(s, now) : [];
  if (s && due.length) put({ id, from: s.periodIndex, due });
};

/** Still what is due: not paid, paused, cancelled or skipped since, here or in another window. */
export const stillDue = (b: Bills, now = Date.now()): Subscription | null => {
  const s = getSub(b.id);
  return s && s.periodIndex === b.from && billsToAsk(s, now).length >= b.due.length ? s : null;
};

/** True: there is something to pay now. */
export const answerBills = (b: Bills, answer: BillsAnswer, now = Date.now()): boolean => {
  show(queue.filter((x) => x !== b));
  if (!stillDue(b, now)) return false;
  if (answer === null) closed.add(keyOf(b));
  if (answer === 'all') yes.add(keyOf(b));
  if (answer === 'none') pauseSub(b.id, now);
  if (answer === 'latest') return keepLatest(b.id, b.from, b.due.length, now);
  return answer === 'all';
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
