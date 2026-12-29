/**
 * bPhone, callee side: a receipt is a claim until this wallet has seen the money itself (29 Dec 2026).
 *
 * The caller's app sends a receipt after each payment (rateCard.ts PayNotice). It names a transaction; what it says about
 * the amount and how long that buys is never used. This wallet looks the transaction up (receiptLookup.ts) and counts
 * what it really brought in, in the money the card asks for, each transaction once. The call is paid through as far as
 * that total buys, from the start of the call, and no further.
 *
 * While a payment is being looked up the call may run on, for CHECK_S in all until the caller has caught up again. So
 * receipts for nothing can't carry a call: the most that is ever owed is that long.
 *
 * When this wallet could not look (no connection, or no list of what was there before), that is not the caller's fault
 * and not a No: the callee is asked, and can go on for free. No answer for ASK_S ends the call.
 *
 * Pure: no wallet, no network.
 */
import { FIRST_PAYMENT_S, FOREVER_S, GRACE_S, perSeconds, type PayNotice, type RateCard } from './rateCard';

/** How long the call goes on past what is paid while a payment is looked up. */
export const CHECK_S = 45;
/** How long the callee has to choose, when a payment could not be checked. */
export const ASK_S = 30;
/** Receipts looked up at once; more than that is not a caller paying as they go. */
export const MAX_PENDING = 5;
/** Transactions one call counts or refuses: every 10 seconds for four hours, twice over. */
export const MAX_RECEIPTS = 3000;
/** The server ends a call after four hours, so nothing buys more than that. */
export const MAX_PAID_S = 4 * 3600;
/**
 * BSV is priced in dollars, and each wallet turns them into satoshis at its own rate, a few minutes apart: this much less
 * still counts as the price.
 */
export const RATE_SLACK = 0.05;

export interface Charging {
  card: RateCard;
  /** What this wallet has seen arrive, in the card's units. */
  paidUnits: number;
  /** Seconds of call that buys. */
  paidThroughS: number;
  /** Named by the caller, not found yet: which, and since when (seconds into the call). */
  pending: { txid: string; atS: number }[];
  /** Every transaction named so far: each is looked up and counted once. */
  named: string[];
  /** Since when the call has run on a payment that isn't there yet; null when it is paid up. */
  waitingSinceS: number | null;
  /** The last look could not tell whether a named payment is good. */
  unsure: boolean;
  /** Since when the callee is asked whether to go on for free; null when they aren't. */
  askedAtS: number | null;
  /** They chose to. */
  free: boolean;
}
export const startCharging = (card: RateCard): Charging => ({
  card,
  paidUnits: 0,
  paidThroughS: 0,
  pending: [],
  named: [],
  waitingSinceS: null,
  unsure: false,
  askedAtS: null,
  free: false,
});

/** Seconds of call that `units` buy. A flat price buys the whole call, and only in full. */
export const secondsFor = (card: RateCard, units: number): number => {
  if (!(units > 0) || !(card.amount > 0)) return 0;
  const worth = units / (card.asset.kind === 'bsv' ? 1 - RATE_SLACK : 1) + 1e-9;
  if (card.per === 'call') return worth >= card.amount ? FOREVER_S : 0;
  return Math.min(MAX_PAID_S, Math.floor((worth * perSeconds(card.per)) / card.amount));
};

const late = (c: Charging, elapsedS: number): boolean =>
  c.paidThroughS <= 0 ? elapsedS > FIRST_PAYMENT_S : elapsedS > c.paidThroughS + GRACE_S;

/**
 * The caller named a transaction. The same object back when it is one already named, or one too many. One that was not
 * found for CHECK_S makes room for a new one; it stays named, so it is not asked about again.
 */
export const claimed = (c: Charging, txid: string | null, elapsedS: number): Charging => {
  if (!txid || c.named.includes(txid) || c.named.length >= MAX_RECEIPTS) return c;
  const pending = c.pending.filter((p) => elapsedS - p.atS <= CHECK_S);
  if (pending.length >= MAX_PENDING) return c;
  return {
    ...c,
    pending: [...pending, { txid, atS: elapsedS }],
    named: [...c.named, txid],
    waitingSinceS: c.waitingSinceS ?? elapsedS,
  };
};

/** It was looked up: `units` came in with it (0: it brought nothing here). */
export const settled = (c: Charging, txid: string, units: number, elapsedS: number): Charging => {
  if (!c.pending.some((p) => p.txid === txid)) return c;
  const paidUnits = c.paidUnits + (Number.isFinite(units) && units > 0 ? units : 0);
  const paidThroughS = secondsFor(c.card, paidUnits);
  const pending = c.pending.filter((p) => p.txid !== txid);
  // Only a caller who has caught up may run on a payment again: a false receipt never buys a second wait.
  const paidUp = paidThroughS > 0 && paidThroughS + GRACE_S >= elapsedS;
  const waitingSinceS = !paidUp ? c.waitingSinceS : pending.length ? elapsedS : null;
  return { ...c, pending, paidUnits, paidThroughS, waitingSinceS, askedAtS: paidUp ? null : c.askedAtS };
};

/** What the last round of looking came to: could every payment still open be looked up? */
export const looked = (c: Charging, unsure: boolean): Charging => (c.unsure === unsure ? c : { ...c, unsure });
/** The callee is being asked. */
export const asking = (c: Charging, elapsedS: number): Charging =>
  c.askedAtS === null && !c.free ? { ...c, askedAtS: elapsedS } : c;
/** They go on for free, for the rest of this call. */
export const goFree = (c: Charging): Charging => ({ ...c, free: true, askedAtS: null });

/**
 * What to do now. 'ask': it isn't paid for, but only because this wallet couldn't check. Once asked, the question stands
 * until it is answered, paid, or ASK_S have gone by.
 */
export const verdict = (c: Charging, elapsedS: number): 'go' | 'ask' | 'end' => {
  if (c.free || !unpaid(c, elapsedS)) return 'go';
  if (c.askedAtS !== null) return elapsedS - c.askedAtS > ASK_S ? 'end' : 'ask';
  return c.unsure && c.pending.length ? 'ask' : 'end';
};

/** Is more owed than the caller may owe? */
export const unpaid = (c: Charging, elapsedS: number): boolean => {
  if (!late(c, elapsedS)) return false;
  return !c.pending.length || c.waitingSinceS === null || elapsedS > c.waitingSinceS + CHECK_S;
};

/**
 * Caller side: receipts are said again. The other side only hears them once it has joined the call, which can take a while
 * after the answer, and a flat price sends just one. Naming a payment twice changes nothing there.
 */
export const REPEAT_S = 5;
export class SentReceipts {
  private sent: PayNotice[] = [];
  private last = 0;
  constructor(readonly callId: string) {}
  add(n: PayNotice, elapsedS: number): PayNotice {
    this.sent = [...this.sent, n].slice(-MAX_PENDING);
    this.last = elapsedS;
    return n;
  }
  due(elapsedS: number): PayNotice[] {
    if (!this.sent.length || elapsedS - this.last < REPEAT_S) return [];
    this.last = elapsedS;
    return this.sent;
  }
}
