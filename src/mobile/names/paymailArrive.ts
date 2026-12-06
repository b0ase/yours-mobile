/**
 * "A paymail payment just arrived: collect now" (paymailLive.ts has the whole story). Kept apart from the stream so
 * the extension's service worker and the push code can use it without loading the stream client.
 */
import { pushData } from '../push/logic';

/** data.kind of the push the paymail server sends with a payment (site/lib/paymailNotify.js). */
export const PAYMAIL_PUSH_KIND = 'paymail_received';

/** Is this push (native data, Web Push data, iOS-nested userInfo) a paymail receipt? */
export const isPaymailPush = (raw: Record<string, unknown> | null | undefined): boolean =>
  pushData(raw)?.kind === PAYMAIL_PUSH_KIND;

// ───────────────────────────── "Collect now" ─────────────────────────────

const ARRIVED = 'bwallet:paymail-arrived';

/** Something arrived for this wallet's paymail: every mounted useAccountNames collects now. */
export const announcePaymailArrived = () => {
  try {
    window.dispatchEvent(new Event(ARRIVED));
  } catch {
    /* no window (service worker, tests) */
  }
};

export const onPaymailArrived = (cb: () => void) => {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener(ARRIVED, cb);
  return () => window.removeEventListener(ARRIVED, cb);
};

/** The extension service worker's collector (background.ts sets it: it owns the account context and its guards). */
let bgCollector: (() => Promise<number>) | null = null;
export const setBackgroundPaymailCollector = (fn: (() => Promise<number>) | null) => {
  bgCollector = fn;
};
/** Collect in the service worker (a paymail push woke it); 0 when there is no wallet open there. Never rejects. */
export const collectPaymailInBackground = (): Promise<number> =>
  bgCollector ? bgCollector().catch(() => 0) : Promise.resolve(0);
