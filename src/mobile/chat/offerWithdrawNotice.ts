/**
 * Telling the room that the seller withdrew an open private offer (owner, 5 Dec 2026; bit-sign #846 prepare-doc
 * `withdrawn`). The withdraw itself is the self-send (swapActions withdrawSwap), which already stops the offer on chain;
 * this notice only makes the room show "Offer withdrawn" instead of an open offer. So a failed POST never undoes or
 * fails the withdraw: the notice waits on this device and goes again (same txid, same signature) the next time a room
 * opens. Display only, so a notice the room refuses for good (400/403/404) or one older than a week is dropped.
 */
import { ChatApiError } from './api';

export type WithdrawNotice = {
  ticker: string;
  ref: string;
  txid: string;
  signature: string;
  /** The wallet account that withdrew; only that account's bChatX session can tell the room. */
  account: string | null;
  at: number;
};

export type NoticeStore = { get(): string | null; set(v: string): void };
export type SendNotice = (ticker: string, n: { ref: string; txid: string; signature: string }) => Promise<void>;

export const WITHDRAW_NOTICE_KEY = 'bwallet.offerWithdrawNotices';
export const WITHDRAW_NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_KEPT = 20;
const REFUSED_FOR_GOOD = [400, 403, 404];

export const localNoticeStore: NoticeStore = {
  get: () => {
    try {
      return globalThis.localStorage?.getItem(WITHDRAW_NOTICE_KEY) ?? null;
    } catch {
      return null;
    }
  },
  set: (v) => {
    try {
      globalThis.localStorage?.setItem(WITHDRAW_NOTICE_KEY, v);
    } catch {
      /* no storage: this notice is only tried now */
    }
  },
};

const valid = (n: unknown): n is WithdrawNotice => {
  const o = n as Partial<WithdrawNotice> | null;
  return (
    !!o &&
    typeof o.ticker === 'string' &&
    /^[\w.-]{1,64}$/.test(o.ticker) &&
    typeof o.ref === 'string' &&
    /^[\w.:-]{1,100}$/.test(o.ref) &&
    typeof o.txid === 'string' &&
    /^[0-9a-f]{64}$/.test(o.txid) &&
    typeof o.signature === 'string' &&
    /^[0-9a-f]{16,200}$/.test(o.signature) &&
    typeof o.at === 'number'
  );
};

export const readNotices = (store: NoticeStore = localNoticeStore): WithdrawNotice[] => {
  try {
    const list = JSON.parse(store.get() || '[]') as unknown;
    return Array.isArray(list) ? list.filter(valid) : [];
  } catch {
    return [];
  }
};

const write = (list: WithdrawNotice[], store: NoticeStore) => store.set(JSON.stringify(list.slice(-MAX_KEPT)));

/** Keep a notice until the room has it. One per offer: a later notice for the same offer replaces the earlier one. */
export const queueWithdrawNotice = (
  n: Omit<WithdrawNotice, 'at'> & { at?: number },
  store: NoticeStore = localNoticeStore,
  now = Date.now(),
): WithdrawNotice | null => {
  const notice = { ...n, ticker: n.ticker.replace(/^\$/, ''), txid: n.txid.toLowerCase(), at: n.at ?? now };
  if (!valid(notice)) return null;
  write([...readNotices(store).filter((x) => !(x.ticker === notice.ticker && x.ref === notice.ref)), notice], store);
  return notice;
};

/**
 * Send this account's waiting notices. Returns the refs the room now has. Never throws: a notice that can't go now
 * stays for the next open.
 */
export const flushWithdrawNotices = async (
  send: SendNotice,
  account: string | null,
  store: NoticeStore = localNoticeStore,
  now = Date.now(),
): Promise<string[]> => {
  const sent: string[] = [];
  const gone = new Set<WithdrawNotice>();
  for (const n of readNotices(store)) {
    if (now - n.at > WITHDRAW_NOTICE_MAX_AGE_MS) {
      gone.add(n);
      continue;
    }
    if (n.account !== account) continue;
    try {
      await send(n.ticker, { ref: n.ref, txid: n.txid, signature: n.signature });
      sent.push(n.ref);
      gone.add(n);
    } catch (e) {
      if (e instanceof ChatApiError && REFUSED_FOR_GOOD.includes(e.status)) gone.add(n);
    }
  }
  // Re-read so a notice queued while this ran is kept.
  if (gone.size) {
    const key = (x: WithdrawNotice) => `${x.ticker}|${x.ref}|${x.txid}`;
    const drop = new Set([...gone].map(key));
    write(
      readNotices(store).filter((x) => !drop.has(key(x))),
      store,
    );
  }
  return sent;
};

/** Queue the notice and try it now. True when the room has it; false means it waits for the next open. */
export const notifyOfferWithdrawn = async (
  send: SendNotice,
  n: Omit<WithdrawNotice, 'at'>,
  store: NoticeStore = localNoticeStore,
  now = Date.now(),
): Promise<boolean> => {
  const q = queueWithdrawNotice(n, store, now);
  if (!q) return false;
  return (await flushWithdrawNotices(send, n.account, store, now)).includes(q.ref);
};
