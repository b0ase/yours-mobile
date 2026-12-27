/**
 * When an unanswered permission sheet expires (promptWatchdog.ts PROMPT_EXPIRY_MS). A person going through a card's
 * steps gets that long again from their last step, up to a limit that stays inside the sites' own: a payment stops
 * holding its site after SPEND_RUN_HOLD_MS (spendRecipients.ts), and the phone answers any other call after 120 s
 * (siteGate.ts SITE_CALL_TIMEOUT_MS). Pure, timers injected.
 */
import { PROMPT_EXPIRY_MS } from './promptWatchdog';
import { SPEND_RUN_HOLD_MS } from './spendRecipients';

export const LONGEST_PAY_SHEET_MS = SPEND_RUN_HOLD_MS - 10_000;
export const LONGEST_SHEET_MS = 110_000;

export class SheetExpiry {
  private readonly watched = new Map<string, { start: number; last: number; most: number }>();
  constructor(
    private readonly expire: (requestID: string) => void,
    private readonly now: () => number = Date.now,
    private readonly setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
  ) {}

  watch(requestID: string, paying: boolean): void {
    const start = this.now();
    this.watched.set(requestID, { start, last: start, most: paying ? LONGEST_PAY_SHEET_MS : LONGEST_SHEET_MS });
    this.arm(requestID);
  }

  /** The person did something on the card that holds this request. */
  active(requestID: string): void {
    const w = this.watched.get(requestID);
    if (w) w.last = this.now();
  }

  private arm(requestID: string): void {
    const w = this.watched.get(requestID);
    if (!w) return;
    const left = Math.min(w.last + PROMPT_EXPIRY_MS, w.start + w.most) - this.now();
    if (left > 0) {
      this.setTimer(() => this.arm(requestID), left);
      return;
    }
    this.watched.delete(requestID);
    this.expire(requestID);
  }
}
