/**
 * Half-written messages: one for each chat and account, on this device only.
 *
 * Kept after a pause in typing, never as each letter is typed, and locked with a key of the wallet's own: nothing on the
 * disk can be read, not even which chat it is. While the wallet can't lock it (it is locked itself, or has gone), a
 * draft stays in memory only. What may be recovery words or a key is not kept at all (draftGuard.ts). Gone once sent,
 * after seven days, and when the account signs out of chat or leaves this device.
 */
import { Hash, Utils, type WalletInterface } from '@bsv/sdk';
import { onSessionReset } from '../../utils/sessionCaches';
import { getChatAccount } from './chatAccount';
import { mayBeSecret } from './draftGuard';

const KEY = 'bwallet.chat.drafts.';
export const draftsKey = (account: string) => `${KEY}${account}`;
/** Ours alone: listed in services/reservedProtocolList.ts, so no site can ask for it. */
export const DRAFTS_PROTOCOL: [0, string] = [0, 'bwx chat drafts'];
const LOCK = { protocolID: DRAFTS_PROTOCOL, keyID: '1', counterparty: 'self' as const };
export const DRAFT_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;
/** The oldest go first, and nobody's half-written message is longer than this. */
const MOST = 100;
const LONGEST = 20_000;

export type Locker = Pick<WalletInterface, 'encrypt' | 'decrypt'>;
/** One chat's draft as it is kept: when, and the locked text. */
type Row = { at: number; c: string };
type Rows = Record<string, Row>;

const fresh = (at: number, now = Date.now()) => at <= now && now - at < DRAFT_DAYS * DAY_MS;
const idOf = (account: string, chat: string) =>
  Utils.toHex(Hash.sha256(Utils.toArray(`${account}|${chat.toUpperCase()}`, 'utf8'))).slice(0, 32);

const read = (account: string): Rows => {
  try {
    const v = JSON.parse(localStorage.getItem(draftsKey(account)) || '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v).filter((e): e is [string, Row] => typeof e[1]?.c === 'string' && fresh(Number(e[1]?.at))),
    );
  } catch {
    return {};
  }
};
const write = (account: string, rows: Rows) => {
  const all = Object.entries(rows)
    .sort((a, b) => a[1].at - b[1].at)
    .slice(-MOST);
  try {
    if (all.length) localStorage.setItem(draftsKey(account), JSON.stringify(Object.fromEntries(all)));
    else localStorage.removeItem(draftsKey(account));
  } catch {
    /* storage full or blocked: it stays in memory only */
  }
};

/** What is known without opening anything, by account then chat. Goes with the page. */
const memory = new Map<string, Map<string, { text: string; at: number }>>();
const here = (account: string) => {
  const m = memory.get(account) ?? new Map<string, { text: string; at: number }>();
  memory.set(account, m);
  return m;
};
/** Each change to a chat's draft has a number, so one that was being locked when the next came is dropped. */
const turn = new Map<string, number>();
const next = (id: string) => {
  const n = (turn.get(id) ?? 0) + 1;
  turn.set(id, n);
  return n;
};

/** How often an account's drafts were dropped, and how often the wallet has locked. */
const drops = new Map<string, number>();
let locks = 0;
const dropped = (account: string) => drops.get(account) ?? 0;
/**
 * Changes whenever an account's drafts are dropped or the wallet locks. Take it before waiting for anything; if it has
 * changed afterwards, what was waited for is thrown away.
 */
export const dropsOf = (account: string | null) => (account ? dropped(account) : 0) + locks;
// The wallet locks: nothing of a draft stays in memory. What was locked away on the disk is there after the unlock.
onSessionReset(() => {
  memory.clear();
  locks++;
});

/** Signing out of chat, or taking the account off this device: that account's, whichever one is open. */
export const dropDrafts = (account = getChatAccount()) => {
  if (!account) return;
  memory.delete(account);
  drops.set(account, dropped(account) + 1);
  try {
    localStorage.removeItem(draftsKey(account));
  } catch {
    /* storage unavailable */
  }
};

/** Gone at once: nothing is waited for. */
export const forgetDraft = (chat: string, account = getChatAccount()) => {
  if (!account) return;
  const id = idOf(account, chat);
  next(id);
  memory.get(account)?.delete(id);
  const { [id]: had, ...rest } = read(account);
  if (had) write(account, rest);
};

/**
 * Keeps it, and says whether that reached the disk. `since` is dropsOf() from when the caller began: refused when the
 * drafts were dropped or the wallet locked in the meantime. A save that was already running when the wallet locks still
 * ends on the disk, locked: leaving the chat is part of a lock, and the last words typed are in it.
 */
export const saveDraft = async (
  chat: string,
  text: string,
  wallet?: Locker,
  account = getChatAccount(),
  since = dropsOf(account),
): Promise<boolean> => {
  if (!account || since !== dropsOf(account)) return false;
  if (!text.trim() || mayBeSecret(text)) {
    forgetDraft(chat, account);
    return false;
  }
  const id = idOf(account, chat);
  const n = next(id);
  const was = dropped(account);
  const at = Date.now();
  const kept = text.slice(0, LONGEST);
  const ours = here(account).has(id);
  here(account).set(id, { text: kept, at });
  const ok = () => turn.get(id) === n && dropped(account) === was;
  try {
    if (!wallet) throw new Error('locked');
    const { ciphertext } = await wallet.encrypt({ ...LOCK, plaintext: Utils.toArray(kept, 'utf8') });
    if (ok()) write(account, { ...read(account), [id]: { at, c: Utils.toBase64(ciphertext) } });
    return ok();
  } catch {
    // Not what was there before either, when that is an older half of the same message. After a lock it is all there is.
    const { [id]: had, ...rest } = read(account);
    if (ours && had && ok() && since === dropsOf(account)) write(account, rest);
    return false;
  }
};

/** What is in memory, at once. */
export const atHand = (chat: string, account: string | null): string => {
  const d = account ? memory.get(account)?.get(idOf(account, chat)) : undefined;
  return d && fresh(d.at) ? d.text : '';
};
/** '' when there is none; null when there is one that can't be opened now (the wallet is locked, or locks meanwhile). */
export const openDraft = async (chat: string, wallet?: Locker, account = getChatAccount()): Promise<string | null> => {
  if (!account) return '';
  const known = atHand(chat, account);
  const id = idOf(account, chat);
  const row = read(account)[id];
  if (known || !row) return known;
  if (!wallet) return null;
  const n = turn.get(id);
  const since = dropsOf(account);
  try {
    const { plaintext } = await wallet.decrypt({ ...LOCK, ciphertext: Utils.toArray(row.c, 'base64') });
    if (since !== dropsOf(account)) return null;
    const text = Utils.toUTF8(plaintext);
    if (turn.get(id) !== n || mayBeSecret(text)) return '';
    here(account).set(id, { text, at: row.at });
    return text;
  } catch {
    return null;
  }
};
export const loadDraft = async (...a: Parameters<typeof openDraft>): Promise<string> => (await openDraft(...a)) ?? '';

/** Takes out what is too old, for every account on this device. Run when the wallet opens (ChatSessionWarmer.tsx). */
export const expireDrafts = () => {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    for (const k of keys) if (k?.startsWith(KEY)) write(k.slice(KEY.length), read(k.slice(KEY.length)));
  } catch {
    /* storage unavailable */
  }
};
