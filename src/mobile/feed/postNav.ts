/**
 * Open one Feed post from elsewhere (the Notifications page, a tapped notice). Same pending-then-event shape as
 * chat/segmentNav.ts: the Feed page takes it when it mounts, or hears it if it is already there.
 */
export type PostRef = { txid: string; twetchId?: number };
const EVENT = 'bwallet:feed-post';
let pending: PostRef | null = null;

export const requestPost = (t: PostRef) => {
  pending = { txid: t.txid, ...(t.twetchId ? { twetchId: t.twetchId } : {}) };
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};

export const takePostRequest = (): PostRef | null => {
  const p = pending;
  pending = null;
  return p;
};

export const onPostRequest = (fn: () => void) => {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
};
