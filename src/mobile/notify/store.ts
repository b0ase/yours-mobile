/**
 * Notification list + poll state, persisted in localStorage (device-wide, like the feed state).
 * Subscribable so the bell badge and list update live.
 */
import { addItems, markAllRead, markRead, seenBy, type NotifyItem } from './notify';

const ITEMS = 'bwallet.notify.items';
const STATE = 'bwallet.notify.state';
const ASKED = 'bwallet.notify.asked';

/** Per-source cursors: seen ids, counters and whether the source has had its silent first run. */
export type PollState = {
  seen: Record<string, string[]>;
  counts: Record<string, Record<string, number>>;
  seeded: Record<string, boolean>;
  /** Our listings (outpoint → price sats) last time we looked. */
  listings: Record<string, number>;
};

const read = <T>(k: string, fallback: T): T => {
  try {
    const v = JSON.parse(localStorage.getItem(k) ?? 'null') as T | null;
    return v ?? fallback;
  } catch {
    return fallback;
  }
};
/** False when it couldn't be stored. */
const write = (k: string, v: unknown): boolean => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
    return true;
  } catch {
    return false; // storage unavailable
  }
};

const stored = (fallback: NotifyItem[]) =>
  read<NotifyItem[]>(ITEMS, fallback).filter((i) => i && typeof i.id === 'string');
let items: NotifyItem[] = stored([]);
/** The last change is only in memory. */
let unsaved = false;
/** The list to change: another page of the wallet (a side panel, a tab) may have added to it since we read it. */
const latest = () => (unsaved ? items : stored(items));
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Everything on this device. Screens use useNotifyItems(), which leaves out what isn't the open account's. */
export const getItems = () => items;
export const subscribeItems = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

const setItems = (next: NotifyItem[]): boolean => {
  items = next;
  unsaved = !write(ITEMS, items);
  emit();
  return !unsaved;
};

/** Adds items; returns the ones that were new. */
export const pushItems = (incoming: NotifyItem[]): NotifyItem[] => {
  if (!incoming.length) return [];
  const { list, added } = addItems(latest(), incoming);
  if (added.length) setItems(list);
  return added;
};
/** Puts them in the list if they aren't there. True when the list is stored, false when it is only in memory. */
export const keepItems = (incoming: NotifyItem[]): boolean => {
  const { list } = addItems(latest(), incoming);
  return setItems(list);
};
/** Reading or clearing the list is about what the open account sees: another account's own notes stay as they are. */
export const readAll = (account: string) => {
  const mine = seenBy(account);
  const all = latest();
  if (all === items && !all.some((i) => mine(i) && !i.read)) return;
  const read = new Map(markAllRead(all.filter(mine)).map((i) => [i.id, i]));
  setItems(all.map((i) => read.get(i.id) ?? i));
};
export const readOne = (id: string) => void setItems(markRead(latest(), id));
export const clearItems = (account: string) => void setItems(latest().filter((i) => !seenBy(account)(i)));

export const loadPollState = (): PollState => {
  const s = read<Partial<PollState>>(STATE, {});
  return { seen: s.seen ?? {}, counts: s.counts ?? {}, seeded: s.seeded ?? {}, listings: s.listings ?? {} };
};
export const savePollState = (s: PollState) => write(STATE, s);

export const wasAsked = () => read<boolean>(ASKED, false);
export const setAsked = () => write(ASKED, true);
