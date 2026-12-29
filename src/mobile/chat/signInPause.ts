/**
 * No sign-in to bChat while this account is being deleted (account/deleteAccount.ts): a sign-in in the background would
 * make a new account under the wallet's name.
 *
 * 'running'   a delete is under way on this page, or finished and the account is still on this device. localStorage tells
 *             other tabs of the web wallet too; there it runs out by itself, in case the app was closed half way.
 * 'half-done' the bChat account is deleted and the paymail isn't. Saved the moment bChat's part is done and kept until the
 *             delete is finished, also when the owner leaves the screen or closes the app.
 */
const keyFor = (account: string) => `bwallet.delete.signInPaused.${account}`;
export const PAUSE_MS = 15 * 60_000;
type Saved = { at: number; why: 'running' | 'half-done' };

let running: string | null = null;

const save = (account: string, s: Saved | null) => {
  try {
    if (s) localStorage.setItem(keyFor(account), JSON.stringify(s));
    else localStorage.removeItem(keyFor(account));
  } catch {
    /* storage unavailable: this page is paused all the same */
  }
};

export const pauseSignIn = (account: string, halfDone = false, now = Date.now()) => {
  running = account;
  save(account, { at: now, why: halfDone ? 'half-done' : 'running' });
};

/** The owner left the delete screen. `halfDone`: bChat's part is done and the paymail's isn't. */
export const leaveSignInPause = (account: string | null, halfDone: boolean, now = Date.now()) => {
  running = null;
  if (account) save(account, halfDone ? { at: now, why: 'half-done' } : null);
};

/** Why this account can't sign in to bChat now, in words to show, or null when it can. */
export const signInPause = (account: string | null | undefined, now = Date.now()): string | null => {
  if (!account) return null;
  if (running === account) return 'This account is being deleted.';
  let s: Partial<Saved> | null = null;
  try {
    s = JSON.parse(localStorage.getItem(keyFor(account)) || 'null') as Partial<Saved> | null;
  } catch {
    /* storage unavailable, or not ours */
  }
  if (!s) return null;
  if (s.why === 'half-done')
    return 'Your bChat account is deleted, but your paymail isn’t yet. To finish, go to Settings › Delete account.';
  return now - Number(s.at) < PAUSE_MS ? 'bChat sign-in is paused for this account. Try again in a few minutes.' : null;
};
