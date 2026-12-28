/**
 * No sign-in to bChat while this account is being deleted (account/deleteAccount.ts): a sign-in in the background would
 * make a new account under the wallet's name. Kept in memory, and in localStorage for other tabs of the web wallet, where
 * it runs out by itself in case the app was closed half way.
 */
const KEY = 'bwallet.delete.signInPaused';
export const PAUSE_MS = 15 * 60_000;

let paused: string | null = null;

export const pauseSignIn = (account: string, now = Date.now()) => {
  paused = account;
  try {
    localStorage.setItem(KEY, JSON.stringify({ account, at: now }));
  } catch {
    /* storage unavailable: this tab is paused all the same */
  }
};

export const resumeSignIn = () => {
  paused = null;
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
};

export const signInPaused = (account: string | null | undefined, now = Date.now()): boolean => {
  if (!account) return false;
  if (paused === account) return true;
  try {
    const p = JSON.parse(localStorage.getItem(KEY) || 'null') as { account?: string; at?: number } | null;
    return p?.account === account && now - Number(p.at) < PAUSE_MS;
  } catch {
    return false;
  }
};
