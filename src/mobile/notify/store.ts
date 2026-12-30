/**
 * Notification list + poll state, persisted in localStorage (device-wide, like the feed state).
 * Subscribable so the bell badge and list update live.
 */
import { addItems, type NotifyItem } from './notify';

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
const write = (k: string, v: unknown): boolean => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
    return true;
  } catch {
    return false; // full, or no storage
  }
};

/** The list as it is stored. Undefined when it can't be read at all. */
const stored = (): NotifyItem[] | undefined => {
  let raw: string | null;
  try {
    raw = localStorage.getItem(ITEMS);
  } catch {
    return undefined;
  }
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((i) => i && typeof i.id === 'string') : [];
  } catch {
    return [];
  }
};

/**
 * What this page changed and couldn't store yet, by id. Every page of the wallet (a side panel, tabs) shares one stored
 * list, so a page never writes its own copy over it: it reads the list, puts its changes in, and writes that.
 */
const mine = {
  added: new Map<string, NotifyItem>(),
  read: new Set<string>(),
  said: new Set<string>(),
  cleared: new Set<string>(),
};
const withMine = (list: NotifyItem[]): NotifyItem[] =>
  addItems(
    list.filter((i) => !mine.cleared.has(i.id)),
    [...mine.added.values()],
  ).list.map((i) => {
    const read = i.read || mine.read.has(i.id);
    const unsaid = i.unsaid && !mine.said.has(i.id);
    if (read === i.read && unsaid === i.unsaid) return i;
    const { unsaid: _, ...rest } = i;
    return { ...rest, read, ...(unsaid ? { unsaid } : {}) };
  });

let items: NotifyItem[] = stored() ?? [];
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

/** Puts this page's changes into the stored list. False when that is only in memory: they stay, for the next time. */
const save = (): boolean => {
  items = withMine(stored() ?? items);
  const ok = write(ITEMS, items);
  if (ok) for (const part of Object.values(mine)) part.clear();
  else {
    // No more than the list itself holds.
    const have = new Set(items.map((i) => i.id));
    for (const id of mine.added.keys()) if (!have.has(id)) mine.added.delete(id);
    for (const id of mine.read) if (!have.has(id)) mine.read.delete(id);
    for (const id of mine.said) if (!have.has(id)) mine.said.delete(id);
    const there = new Set((stored() ?? []).map((i) => i.id));
    for (const id of mine.cleared) if (!there.has(id)) mine.cleared.delete(id);
  }
  emit();
  return ok;
};

/** Reads the list again, as it is stored now. */
export const reloadItems = () => {
  const now = withMine(stored() ?? items);
  if (JSON.stringify(now) === JSON.stringify(items)) return; // nothing new: no need to draw, or to wake anybody
  items = now;
  emit();
};
// Another page changed the list: the browser tells every page but that one. Side panel, tabs, web and phone alike.
if (typeof window !== 'undefined')
  window.addEventListener?.('storage', (e) => {
    if (e.key === ITEMS || e.key === null) reloadItems();
  });

const add = (incoming: NotifyItem[]): NotifyItem[] => {
  const { added } = addItems(withMine(stored() ?? items), incoming);
  for (const i of added) {
    mine.added.set(i.id, i);
    mine.cleared.delete(i.id);
  }
  return added;
};
/** Adds items; returns the ones that were new. */
export const pushItems = (incoming: NotifyItem[]): NotifyItem[] => {
  const added = add(incoming);
  if (added.length) save();
  return added;
};
/** Puts them in the list if they aren't there. True when the list is stored, false when it is only in memory. */
export const keepItems = (incoming: NotifyItem[]): boolean => {
  add(incoming);
  return save();
};

/** False when it is only in memory. */
const change = (ids: readonly string[], f: (id: string) => void): boolean => {
  if (!ids.length) return true;
  ids.forEach(f);
  return save();
};
/** Only the ones named, which are the ones the page showed: one that came a moment ago stays unread, and stays. */
export const readAll = (ids: readonly string[]): void => void change(ids, (id) => mine.read.add(id));
export const readOne = (id: string) => readAll([id]);
export const clearItems = (ids: readonly string[]): void =>
  void change(ids, (id) => {
    mine.cleared.add(id);
    mine.added.delete(id);
  });
/** They have been said on screen (openedNotices.ts). False when that is only in memory. */
export const markSaid = (ids: readonly string[]) => change(ids, (id) => mine.said.add(id));

export const loadPollState = (): PollState => {
  const s = read<Partial<PollState>>(STATE, {});
  return { seen: s.seen ?? {}, counts: s.counts ?? {}, seeded: s.seeded ?? {}, listings: s.listings ?? {} };
};
export const savePollState = (s: PollState) => write(STATE, s);

export const wasAsked = () => read<boolean>(ASKED, false);
export const setAsked = () => write(ASKED, true);
