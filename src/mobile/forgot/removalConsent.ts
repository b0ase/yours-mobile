/**
 * The one way to get permission to remove a wallet, an account, a name or its records.
 *
 * Everything that removes one of them asks for an `Accepted`, and only accept() makes them: after the warning about
 * the 12 words was shown, with what it asks for typed in. A screen that skips the warning has nothing to hand over,
 * and the removal throws before it touches anything.
 */
import { typedRight, type Warning } from './wordsWarning';

export type Accepted = { readonly account: string | 'wallet'; readonly at: number };
const given = new WeakSet<object>();
/** An answer older than this is asked again before anything is removed: what it was about may have changed. */
export const ANSWER_MS = 2 * 60_000;
/** Asked where a button or a password can still wait after the warning was answered. */
export const stillAnswered = (a: Accepted | null | undefined, now = Date.now()): boolean =>
  !!a && given.has(a) && now >= a.at && now - a.at <= ANSWER_MS;

/**
 * `account`: the account that is to go (its identity address), or 'wallet' for everything on this device. A warning about
 * another account, or one that doesn't say, is no answer about this one.
 */
export const accept = (w: Warning, typed: string, account: string | 'wallet', now = Date.now()): Accepted | null => {
  if (!w.about || w.about !== account || !typedRight(w, typed)) return null;
  const a: Accepted = Object.freeze({ account, at: now });
  given.add(a);
  return a;
};

export class NotAcceptedError extends Error {
  constructor() {
    super('Nothing was removed: the warning wasn’t answered.');
  }
}

/** Throws unless the warning was answered for this account (or for the whole wallet). */
export const mustBeAccepted = (a: Accepted | null | undefined, account?: string): void => {
  if (!a || !given.has(a)) throw new NotAcceptedError();
  if (account !== undefined && a.account !== 'wallet' && a.account !== account) throw new NotAcceptedError();
};
