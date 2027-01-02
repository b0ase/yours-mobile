/**
 * Is this page in the middle of a payment? A tapped notice waits for it: the screen it was started from is where the
 * person sees whether it went out. Payments go on whatever is on the screen; this is only about what is shown.
 */
import { useEffect } from 'react';
import { forAnother, noticeOwner, stillFor, type NoticeOwner } from '../chat/noticeOwner';

/** A payment that never answers must not hold a notice for ever. */
const LONGEST_MS = 10 * 60_000;
/** Between the parts of one job, and for its screen to say how it went. */
const BEAT_MS = 400;
const holds = new Map<number, number>();
let last = 0;
let waiting: { what: string; open: () => void; who: NoticeOwner; say: (words: string) => void } | null = null;

export const payingNow = (now = Date.now()) => [...holds.values()].some((at) => now - at < LONGEST_MS);

const openWaiting = () => {
  if (!waiting || payingNow()) return;
  const { open, who, say } = waiting;
  waiting = null;
  if (stillFor(who)) return open();
  say(forAnother(who));
};

/** A payment has begun. Call what it returns when it is over. */
export const holdForPayment = (): (() => void) => {
  const id = ++last;
  holds.set(id, Date.now());
  return () => {
    if (holds.delete(id) && waiting) setTimeout(openWaiting, BEAT_MS);
  };
};

/** Holds while `active`: a payment in parts, or one whose outcome is still to be read on this screen. */
export const useHoldForPayment = (active: boolean) =>
  useEffect(() => (active ? holdForPayment() : undefined), [active]);

export const PAYING_WAIT = 'A payment is going through. This opens when it’s done. Tap it again to open it now.';

/**
 * Open what a tapped notice is about: at once, or after the payment that is under way. The same notice tapped again
 * opens it straight away; another one takes its place. `what` names the notice's target.
 */
export const openAfterPaying = (what: string, open: () => void, say: (words: string) => void): void => {
  if (!payingNow() || waiting?.what === what) {
    waiting = null;
    return open();
  }
  waiting = { what, open, who: noticeOwner(), say };
  say(PAYING_WAIT);
};
