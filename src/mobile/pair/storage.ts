import { pairedOrigin } from '../../services/originKey';

/** Where the paired websites and computers are kept (pair/sessions.ts), for code that must not load the whole module. */
export const PAIR_SESSIONS_KEY = 'bwallet.pair.sessions';
export const PAIR_REVOKE_QUEUE_KEY = 'bwallet.pair.revokeQueue';

const readList = (key: string): unknown[] => {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]') as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/**
 * Forget the pairings `account` made. Their approvals are queued to be withdrawn, as Disconnect does
 * (sessions.ts flushRevocations runs the queue at the next start). Written first, so a withdrawal is never lost.
 */
export const forgetPairingsOf = (account: string): void => {
  const all = readList(PAIR_SESSIONS_KEY) as { account?: string; origin?: string; c?: string }[];
  const gone = all.filter((s) => s?.account === account);
  if (!gone.length) return;
  const keys = gone.flatMap((s) => {
    try {
      return [pairedOrigin(String(s.origin), String(s.c))];
    } catch {
      return [];
    }
  });
  try {
    const queue = [...new Set([...readList(PAIR_REVOKE_QUEUE_KEY), ...keys])];
    localStorage.setItem(PAIR_REVOKE_QUEUE_KEY, JSON.stringify(queue));
    localStorage.setItem(PAIR_SESSIONS_KEY, JSON.stringify(all.filter((s) => s?.account !== account)));
  } catch {
    /* storage unavailable */
  }
};
