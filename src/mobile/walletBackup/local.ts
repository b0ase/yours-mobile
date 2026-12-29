/**
 * This device's side: what is stored here as records, and records written back. Everything runs in one go, without waiting
 * for anything, so a change the person makes is either before it or after it.
 *
 * The stores keep no edit times, so this device remembers what each item was when it last looked (`Seen`, in the same
 * storage as the data: when a phone clears one, it clears both). An item that is different now was changed since then.
 */
import { SAVED } from './keys';
import { looksLikeKeys } from './secrets';
import { BackupError } from './protocol';
import {
  counts,
  ORDER,
  hashOf,
  isLive,
  mergeRecords,
  tidy,
  type BackupRecord,
  type Counts,
  type Records,
} from './records';
import type { Account, Items, Source } from './sources';

const SEEN_KEY = 'bwallet.backup.seen';
type SeenItem = [hash: string | null, at: number, dev: string];
type Seen = {
  v: 1;
  /** Whose backup this is about. Another owner starts afresh. */
  owner: string;
  /** Accounts ('' for the device itself) that have been through a backup here, so what's new since is an edit. */
  scopes: Record<string, true>;
  items: Record<string, SeenItem>;
  /** Saved, but with no place here yet: marks on a letter that hasn't arrived. Not an edit when it does. */
  waits: Record<string, true>;
};

export type Device = { owner: string; dev: string; accounts: readonly Account[]; now: number };

const getItem = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    // Never read as "nothing is stored".
    throw new BackupError('storage');
  }
};

const loadSeen = (owner: string): Seen => {
  const empty: Seen = { v: 1, owner, scopes: {}, items: {}, waits: {} };
  try {
    const s = JSON.parse(getItem(SEEN_KEY) ?? 'null') as Seen | null;
    return s?.v === 1 && s.owner === owner && s.items && s.scopes && s.waits ? s : empty;
  } catch (e) {
    if (e instanceof BackupError) throw e;
    return empty;
  }
};

/** Where one source is stored for one account (or for the device). */
type Place = { source: Source; account: Account | null; key: string; prefix: string };
const placesOf = (accounts: readonly Account[]): Place[] =>
  SAVED.flatMap((source) => {
    const of = (account: Account | null): Place => ({
      source,
      account,
      key: source.key.replace('*', () =>
        account ? (source.by === 'pub' ? account.pub.toLowerCase() : account.id) : '',
      ),
      prefix: `${source.key}|${account?.id ?? ''}|`,
    });
    return source.key.includes('*') || source.shared ? accounts.map(of) : [of(null)];
  });

/** Changes whenever anything the backup saves changes. Only compared with an earlier one in this window. */
export const markOf = (accounts: readonly Account[]): string => {
  let a = 0x811c9dc5;
  let b = 5381;
  for (const key of new Set(placesOf(accounts).map((p) => p.key))) {
    const raw = getItem(key) ?? '\0';
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = (Math.imul(b, 33) + c) | 0;
    }
    a = Math.imul(a ^ 0xffff, 0x01000193);
  }
  return `${a}.${b}`;
};

const readPlace = (p: Place, seen: Seen): Items | null =>
  p.source.read(getItem(p.key), p.account, (item) => {
    const id = p.prefix + item;
    return !!seen.items[id]?.[0] || !!seen.waits[id];
  });

const stays = (s: Source, item: string) => (typeof s.gone === 'function' ? s.gone(item) : s.gone === 'keep');

/** What this device has to say, given the copy it is about to be merged with. */
const gather = (d: Device, places: Place[], seen: Seen, saved: Records) => {
  const out: Records = new Map();
  const held = new Set<string>();
  const here = new Map<Place, Items | null>();
  const add = (r: BackupRecord) => out.set(r.id, r);
  for (const p of places) {
    const items = readPlace(p, seen);
    here.set(p, items);
    if (!items) continue;
    const before = !!seen.scopes[p.account?.id ?? ''];
    for (const [item, v] of items) {
      const id = p.prefix + item;
      const was = seen.items[id];
      if (was && was[0] === hashOf(v)) {
        add({ id, v, at: Math.min(was[1], d.now), dev: was[2] });
        continue;
      }
      const there = saved.get(id);
      // The first time here (a wallet just opened from its words, a letter that just came): what the person saved wins
      // over what is only new here.
      if (!was && (!before || seen.waits[id]) && isLive(there)) continue;
      if (looksLikeKeys(v)) {
        held.add(id);
        continue;
      }
      add({ id, v, at: Math.max(d.now, (was?.[1] ?? there?.at ?? 0) + 1), dev: d.dev });
    }
    for (const [id, [hash, at, dev]] of Object.entries(seen.items)) {
      if (!id.startsWith(p.prefix) || items.has(id.slice(p.prefix.length))) continue;
      if (hash === null) add({ id, v: null, at, dev });
      else if (!stays(p.source, id.slice(p.prefix.length)))
        add({ id, v: null, at: Math.max(d.now, at + 1), dev: d.dev });
    }
  }
  return { local: out, here, held };
};

const dropped = (all: Records, now: number): Records => {
  const out = new Map(all);
  for (const s of SAVED) {
    if (!s.drop) continue;
    const groups = new Map<string, { item: string; v: unknown; at: number }[]>();
    for (const r of all.values()) {
      if (!r.id.startsWith(`${s.key}|`)) continue;
      const cut = r.id.indexOf('|', s.key.length + 1) + 1;
      const prefix = r.id.slice(0, cut);
      groups.set(prefix, [...(groups.get(prefix) ?? []), { item: r.id.slice(cut), v: r.v, at: r.at }]);
    }
    for (const [prefix, items] of groups) for (const item of s.drop(items, now)) out.delete(prefix + item);
  }
  return out;
};

export type Settled = { merged: Records; arrived: number; mark: string };

/**
 * Merge `saved` (the newest copy) with this device and bring this device up to date. `change`: a last edit to the merged
 * set (bringing back an older copy).
 */
export const settle = (d: Device, saved: Records, change?: (merged: Records) => Records): Settled => {
  const places = placesOf(d.accounts);
  const seen = loadSeen(d.owner);
  const { local, here, held } = gather(d, places, seen, saved);
  let merged = mergeRecords(tidy(saved, d.now), local);
  if (change) merged = change(merged);
  const whole = tidy(merged, d.now);
  merged = dropped(whole, d.now);

  let arrived = 0;
  for (const p of places) {
    const items = here.get(p);
    const changes: Items = new Map();
    for (const r of merged.values()) {
      if (!r.id.startsWith(p.prefix) || held.has(r.id)) continue;
      const item = r.id.slice(p.prefix.length);
      const have = items?.get(item);
      if (r.v === null ? have !== undefined : have === undefined || hashOf(have) !== hashOf(r.v))
        changes.set(item, r.v);
    }
    if (!changes.size) continue;
    const was = getItem(p.key);
    if (p.source.apply && p.account) p.source.apply(changes, p.account);
    else {
      const next = p.source.write?.(was, changes, p.account);
      if (next === undefined || next === was) continue;
      try {
        if (next === null) localStorage.removeItem(p.key);
        else localStorage.setItem(p.key, next);
      } catch {
        throw new BackupError('storage'); // full: what was there is still there
      }
    }
    if (getItem(p.key) === was) continue;
    arrived += [...changes.keys()].filter((item) => item !== ORDER).length;
    p.source.changed?.(p.account);
  }

  // `whole`: what a copy has no room for keeps its time here too, or it would look new every time.
  // Remember what is here now under the times it was merged with. A value the wallet tidied on the way in, or refused, is
  // not an edit; an item that couldn't be put here (its letter or account isn't) is not remembered, so not "deleted".
  const items: Seen['items'] = {};
  const waits: Seen['waits'] = {};
  const had = Object.fromEntries([...merged.values()].filter(isLive).map((r) => [r.id, true as const]));
  for (const p of places) {
    const now = readPlace(p, { ...seen, waits: had });
    if (!now) continue;
    for (const [item, v] of now) {
      const r = whole.get(p.prefix + item);
      if (r) items[p.prefix + item] = [hashOf(v), r.at, r.dev];
    }
    for (const r of merged.values()) {
      if (!r.id.startsWith(p.prefix) || items[r.id]) continue;
      if (r.v === null) items[r.id] = [null, r.at, r.dev];
      else if (!held.has(r.id)) waits[r.id] = true;
    }
  }
  const scopes = {
    ...seen.scopes,
    '': true as const,
    ...Object.fromEntries(d.accounts.map((a) => [a.id, true as const])),
  };
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify({ v: 1, owner: d.owner, scopes, items, waits } satisfies Seen));
  } catch {
    throw new BackupError('storage');
  }
  return { merged, arrived, mark: markOf(d.accounts) };
};

/** Whether this device has anything the backup hasn't got. Changes nothing. */
export const hasNews = (d: Device): boolean => {
  const seen = loadSeen(d.owner);
  if (!d.accounts.every((a) => seen.scopes[a.id]) || !seen.scopes['']) return true;
  const places = placesOf(d.accounts);
  const { local, here } = gather(d, places, seen, new Map());
  // Something stored here is gone or broken: the backup has it.
  const lost = places.filter((p) => !here.get(p)).map((p) => p.prefix);
  if (Object.entries(seen.items).some(([id, [hash]]) => hash && lost.some((prefix) => id.startsWith(prefix))))
    return true;
  for (const r of local.values()) {
    const was = seen.items[r.id];
    if (!was || was[1] !== r.at || was[2] !== r.dev) return true;
  }
  return false;
};

const KIND_OF = new Map(SAVED.map((s) => [s.key, s.kind]));
/** What a copy holds, for the person. Marks on letters and the order of lists aren't things they would count. */
export const countsOf = (all: Records): Counts => {
  const n: Counts = { contacts: 0, sent: 0, posts: 0, payments: 0, notes: 0, settings: 0 };
  for (const r of all.values()) {
    if (!isLive(r) || !counts(r.id)) continue;
    const [key, , item = ''] = r.id.split('|');
    const kind = KIND_OF.get(key);
    if (key === 'contact') n.contacts++;
    else if (kind === 'letters') n.sent += item.startsWith('s:') ? 1 : 0;
    else if (kind) n[kind]++;
  }
  return n;
};
/** Records this version may not bring back over what is here: payments are only ever added. */
export const isPayment = (id: string): boolean => KIND_OF.get(id.split('|')[0]) === 'payments';
