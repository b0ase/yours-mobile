/**
 * After a day without the wallet's coins being checked against the chain, a payment is only made with coins that are
 * checked first: a device that was closed for weeks may still count coins another one has spent. What is checked is the
 * coins this payment would use (services/coinPreflight.ts), so it takes a second or two however big the wallet is, and
 * one source answering is enough. The check of the whole wallet goes on by itself meanwhile.
 *
 * Nothing but the chain matters here. Whether the backup could be reached never stops anybody paying. Only when no
 * source answers at all is the payment refused, before anything is signed, and it says why.
 */
import { AUTO_RESYNC_KEY, type AutoResyncState, type KV } from './autoCoinResync';
import { BALANCE_SWITCHES } from './balanceSwitches';

export const CHECK_EVERY_MS = 24 * 3_600_000;
/** A time this far ahead comes from a clock that was wrong, so it proves nothing. */
const AHEAD_MS = 3_600_000;

/** Was it checked within the day? */
export const checkedLately = (at: number | undefined, now: number): boolean =>
  at !== undefined && at <= now + AHEAD_MS && now - at < CHECK_EVERY_MS;

/**
 * When every coin was last checked. A version before this one kept no such time, only when a check last began: that is
 * taken then, so an update alone never holds a payment. Undefined: this account was never checked here.
 */
export async function lastChecked(kv: Pick<KV, 'get'>, identityKey: string): Promise<number | undefined> {
  const s = ((await kv.get(AUTO_RESYNC_KEY))[AUTO_RESYNC_KEY] as AutoResyncState | undefined)?.[identityKey];
  if (!s) return undefined;
  return s.okAt ?? (Math.max(s.at ?? 0, s.lightAt ?? 0) || undefined);
}

/**
 * Must this payment's coins be checked first? Not for an account never checked here: a wallet just made or brought back,
 * whose coins were each checked as they came in. A fault of its own never stops a payment.
 */
export async function checkFirst(kv: Pick<KV, 'get'>, identityKey: string, now = Date.now()): Promise<boolean> {
  if (!BALANCE_SWITCHES.holdAfterADay || !identityKey) return false;
  try {
    const at = await lastChecked(kv, identityKey);
    return at !== undefined && !checkedLately(at, now);
  } catch {
    return false;
  }
}

export const HOLD_OFFLINE =
  'You’re offline, and your coins haven’t been checked for over a day. Nothing was sent. Connect to the internet and try again.';
export const HOLD_NO_ANSWER =
  'Your coins haven’t been checked for over a day, and the check got no answer. Nothing was sent. Try again in a minute.';
/** What the browser says about the connection only picks the words: the check was tried all the same. */
export const holdText = (online: boolean): string => (online ? HOLD_NO_ANSWER : HOLD_OFFLINE);
