import type { AgentMessage } from './agent';
import { restoreCards } from './askCards';

/**
 * Previous chats with b (owner, 7 Dec 2026: "change [Apps] for 'chats' to bring up a 'previous chats' menu showing
 * previous chats that the user has had with b on that page").
 *
 * Kept on THIS device only, one list per wallet account (localStorage, keyed by the identity address), so switching
 * accounts never shows another account's chats. bit-sign keeps no per-user history it could list (it only logs the
 * bug / idea lines it classifies, lib/b-feedback.ts), so there is no cross-device history yet: that would need a
 * bit-sign endpoint. Deleting a chat removes only this copy.
 *
 * Every read and write is wrapped: with storage blocked or full, Ask b still works, it just remembers nothing.
 * Holds no keys: secrets are refused before they are ever sent (agent.ts looksLikeSecret), so never stored either.
 */
export type SavedChat = {
  /** The conversation id (thread.ts), which also names it (chatName.ts). */
  id: string;
  /** The first thing the user asked, trimmed: how people recognise a chat. */
  title: string;
  messages: AgentMessage[];
  createdAt: number;
  updatedAt: number;
};

/** Chats kept per account; the oldest (least recently used) go first. */
export const MAX_CHATS = 50;
/** Messages kept per chat (the latest); b only ever sees the last few turns anyway (agent.ts MAX_TURNS). */
export const MAX_MESSAGES = 200;
/** Characters kept per message. */
export const MAX_TEXT = 8000;
export const TITLE_MAX = 60;

const KEY_PREFIX = 'bwallet.agent.chats.';
const keyFor = (account: string) => `${KEY_PREFIX}${account}`;

const cleanMsgs = (v: unknown): AgentMessage[] => {
  if (!Array.isArray(v)) return [];
  const out: AgentMessage[] = [];
  for (const m of v) {
    const r = m && typeof m === 'object' ? (m as Record<string, unknown>) : {};
    if (r.role !== 'user' && r.role !== 'assistant') continue;
    if (typeof r.text !== 'string') continue;
    // b's action cards (askCards.ts) come back with the chat, re-checked; their state lives in askCards' own store.
    const cards = r.role === 'assistant' ? restoreCards(r.cards) : [];
    out.push(cards.length ? { role: r.role, text: r.text, cards } : { role: r.role, text: r.text });
  }
  return out;
};

const parseChat = (v: unknown): SavedChat | null => {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!r || typeof r.id !== 'string' || !r.id) return null;
  const messages = cleanMsgs(r.messages);
  if (!messages.length) return null;
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : updatedAt;
  return {
    id: r.id,
    title: typeof r.title === 'string' && r.title ? r.title : chatTitle(messages),
    messages,
    createdAt,
    updatedAt,
  };
};

const read = (account: string): SavedChat[] => {
  try {
    const raw = JSON.parse(localStorage.getItem(keyFor(account)) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .map(parseChat)
      .filter((c): c is SavedChat => !!c)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
};

/** Writes the list; when storage is full, drops the oldest chats until it fits (or gives up quietly). */
const write = (account: string, chats: SavedChat[]): void => {
  let list = chats.slice(0, MAX_CHATS);
  for (;;) {
    try {
      if (list.length) localStorage.setItem(keyFor(account), JSON.stringify(list));
      else localStorage.removeItem(keyFor(account));
      return;
    } catch {
      if (list.length <= 1) return;
      list = list.slice(0, Math.floor(list.length / 2));
    }
  }
};

/** A chat's title: the user's first message on one line, trimmed. */
export const chatTitle = (messages: AgentMessage[]): string => {
  const first = messages.find((m) => m.role === 'user' && m.text.trim()) ?? messages.find((m) => m.text.trim());
  const line = (first?.text ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return 'Chat with b';
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…` : line;
};

const cardIds = (m: AgentMessage) => (m.cards ?? []).map((c) => c.id).join(',');
const same = (a: AgentMessage[], b: AgentMessage[]) =>
  a.length === b.length &&
  a.every((m, i) => m.role === b[i]!.role && m.text === b[i]!.text && cardIds(m) === cardIds(b[i]!));

/** This account's chats on this device, newest (most recently used) first. */
export const listChats = (account: string | null | undefined): SavedChat[] => (account ? read(account) : []);

export const getChat = (account: string | null | undefined, id: string): SavedChat | null =>
  listChats(account).find((c) => c.id === id) ?? null;

/**
 * Saves (or updates) a conversation. An empty one is not saved; an unchanged one is left where it is, so reopening an
 * old chat doesn't move it to the top until something new is said in it.
 */
export const saveChat = (
  account: string | null | undefined,
  id: string | null | undefined,
  messages: AgentMessage[],
  now = Date.now(),
): void => {
  if (!account || !id) return;
  const kept = messages
    .filter((m) => m.text.trim())
    .slice(-MAX_MESSAGES)
    .map((m): AgentMessage => {
      const text = m.text.slice(0, MAX_TEXT);
      const cards = m.role === 'assistant' ? restoreCards(m.cards) : [];
      return cards.length ? { role: m.role, text, cards } : { role: m.role, text };
    });
  if (!kept.length) return;
  const chats = read(account);
  const old = chats.find((c) => c.id === id);
  if (old && same(old.messages, kept)) return;
  const chat: SavedChat = {
    id,
    title: chatTitle(kept),
    messages: kept,
    createdAt: old?.createdAt ?? now,
    updatedAt: now,
  };
  write(account, [chat, ...chats.filter((c) => c.id !== id)]);
};

/** Removes this device's copy of a chat. */
export const deleteChat = (account: string | null | undefined, id: string): void => {
  if (!account) return;
  const chats = read(account);
  if (chats.some((c) => c.id === id))
    write(
      account,
      chats.filter((c) => c.id !== id),
    );
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Just now", "5 min ago", "3 h ago", "Yesterday", "4 days ago", then "12 Nov" (or "12 Nov 2025" in another year). */
export const whenText = (at: number, now = Date.now()): string => {
  const ago = Math.max(0, now - at);
  if (ago < MIN) return 'Just now';
  if (ago < HOUR) return `${Math.floor(ago / MIN)} min ago`;
  if (ago < DAY) return `${Math.floor(ago / HOUR)} h ago`;
  if (ago < 2 * DAY) return 'Yesterday';
  if (ago < 7 * DAY) return `${Math.floor(ago / DAY)} days ago`;
  const d = new Date(at);
  const y = d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${y}`;
};
