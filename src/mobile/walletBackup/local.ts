/**
 * This device's side: what is stored here as records, and records written back. Everything runs in one go, without waiting
 * for anything, so a change the person makes is either before it or after it.
 *
 * The stores keep no edit times, so this device remembers what each item was when it last looked (`Seen`, in the same
 * storage as the data: when a phone clears one, it clears both). An item that is different now was changed since then, and
 * `note` dates it at once, network or not: an edit made offline on Monday stays Monday's.
 */
import { SAVED } from './keys';
import { looksLikeKeys } from './secrets';
import { BackupError } from './protocol';
import {
  counts,
  CONTACT,
  ORDER,
  hashOf,
  isLive,
  mergeRecords,
  tidy,
  type BackupRecord,
  type Counts,
  type Records,
} from './records';
import { LEGACY_SESSION_KEY } from '../chat/chatAccount';
import type { Account, Ctx, Items, Source } from './sources';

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
  /** Goes up with every change that has to reach the server. Sent when `sent` is the same. */
  rev: number;
  sent: number;
};

/** Account names and icons (`at: 'account'` sources), by place key. `settle` puts what changed in it. */
export type Meta = Map<string, string>;
export type Device = {
  owner: string;
  dev: string;
  /** What the person would call this device. */
  device: string;
  accounts: readonly Account[];
  /** Accounts the person was told are left out, as the address book names them. */
  out: ReadonlySet<string>;
  meta: Meta;
  now: number;
};
export const metaKey = (field: string, id: string) => `${field}|${id}`;

const getItem = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    // Never read as "nothing is stored".
    throw new BackupError('storage');
  }
};

const loadSeen = (owner: string): Seen => {
  const empty: Seen = { v: 1, owner, scopes: {}, items: {}, waits: {}, rev: 0, sent: 0 };
  try {
    const s = JSON.parse(getItem(SEEN_KEY) ?? 'null') as Seen | null;
    return s?.v === 1 && s.owner === owner && s.items && s.scopes && s.waits
      ? { ...s, rev: s.rev ?? 1, sent: s.sent ?? 0 }
      : empty;
  } catch (e) {
    if (e instanceof BackupError) throw e;
    return empty;
  }
};

const saveSeen = (s: Seen) => {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(s));
  } catch {
    throw new BackupError('storage');
  }
};

/** The chat handle an account is signed in with. Only the handle is looked at. */
export const chatHandle = (id: string): string | null => {
  try {
    const h: unknown = JSON.parse(getItem(`${LEGACY_SESSION_KEY}:${id}`) ?? 'null')?.handle;
    return typeof h === 'string' ? h.trim().replace(/^\$/, '').toLowerCase() || null : null;
  } catch {
    return null;
  }
};

/** Where one source is stored for one account (or for the device). */
type Place = { source: Source; account: Account | null; key: string; prefix: string };
const placesOf = (accounts: readonly Account[]): Place[] =>
  SAVED.flatMap((source) => {
    const of = (account: Account | null): Place[] => {
      const { by, at } = source;
      const who = !account
        ? ''
        : by === 'pub'
          ? account.pub.toLowerCase()
          : by === 'chat'
            ? chatHandle(account.id)
            : account.id;
      if (who === null) return []; // not signed in to chat: nowhere to read from, so nothing is said about it
      const key = at === 'account' ? metaKey(source.key, who) : source.key.replace('*', () => who);
      return [{ source, account, key, prefix: `${source.key}|${account?.id ?? ''}|` }];
    };
    return source.key.includes('*') || source.shared ? accounts.flatMap(of) : of(null);
  });

const rawOf = (p: Place, d: Pick<Device, 'meta'>): string | null =>
  p.source.at === 'account' ? (d.meta.get(p.key) ?? null) : getItem(p.key);

/** Changes whenever anything the backup saves changes. Only compared with an earlier one in this window. */
export const markOf = (d: Pick<Device, 'accounts' | 'meta'>): string => {
  let a = 0x811c9dc5;
  let b = 5381;
  for (const p of new Map(placesOf(d.accounts).map((x) => [x.key, x])).values()) {
    const raw = (rawOf(p, d) ?? '\0') + (p.source.also ? getItem(p.source.also) : '');
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = (Math.imul(b, 33) + c) | 0;
    }
    a = Math.imul(a ^ 0xffff, 0x01000193);
  }
  return `${a}.${b}`;
};

const ctxOf = (p: Place, d: Device, seen: Pick<Seen, 'items' | 'waits'>, merged?: Records): Ctx => ({
  dev: d.dev,
  device: d.device,
  known: (item) => !!seen.items[p.prefix + item]?.[0] || !!seen.waits[p.prefix + item],
  news: (item) => {
    const was = seen.items[p.prefix + item];
    const now = merged?.get(p.prefix + item);
    return !!was?.[0] && !!now && now.at > was[1];
  },
});
const readPlace = (p: Place, d: Device, seen: Pick<Seen, 'items' | 'waits'>): Items | null =>
  p.source.read(rawOf(p, d), p.account, ctxOf(p, d, seen));

const stays = (s: Source, item: string) => (typeof s.gone === 'function' ? s.gone(item) : s.gone === 'keep');

/** What this device has to say, given the copy it is about to be merged with. */
const gather = (d: Device, places: Place[], seen: Seen, saved: Records) => {
  const out: Records = new Map();
  const held = new Set<string>();
  const here = new Map<Place, Items | null>();
  const add = (r: BackupRecord) => out.set(r.id, r);
  for (const p of places) {
    const items = readPlace(p, d, seen);
    here.set(p, items);
    if (!items) continue;
    const before = !!seen.scopes[p.account?.id ?? ''];
    for (const [item, v] of items) {
      const id = p.prefix + item;
      const was = seen.items[id];
      const there = saved.get(id);
      const claims = p.source.claims?.(item);
      // The first time here (a wallet just opened from its words, a letter that just came): what the person saved wins
      // over what is only new here.
      if ((!before || (!was && seen.waits[id])) && isLive(there)) continue;
      // The backup says no device runs it, and this one does.
      const unsaid = claims && there && !isLive(there);
      if (was && was[0] === hashOf(v) && !unsaid) {
        add({ id, v, at: Math.min(was[1], d.now), dev: was[2] });
        continue;
      }
      if (looksLikeKeys(v)) {
        held.add(id);
        continue;
      }
      add({ id, v, at: Math.max(d.now, (was?.[1] ?? 0) + 1, unsaid || !was ? (there?.at ?? 0) + 1 : 0), dev: d.dev });
    }
    for (const [id, [hash, at, dev]] of Object.entries(seen.items)) {
      if (!id.startsWith(p.prefix) || items.has(id.slice(p.prefix.length))) continue;
      // Another device's word that it runs this isn't this one's to end.
      if (hash !== null && dev !== d.dev && p.source.claims?.(id)) continue;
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

/** `held`: left out of the copy (secrets.ts), by record. */
export type Settled = { merged: Records; arrived: number; mark: string; rev: number; held: Set<string> };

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
    const was = rawOf(p, d);
    if (p.source.apply && p.account) p.source.apply(changes, p.account, ctxOf(p, d, seen, merged));
    else {
      const next = p.source.write?.(was, changes, p.account);
      if (next === undefined || next === was) continue;
      try {
        if (p.source.at === 'account') d.meta.set(p.key, next ?? '');
        else if (next === null) localStorage.removeItem(p.key);
        else localStorage.setItem(p.key, next);
      } catch {
        throw new BackupError('storage'); // full: what was there is still there
      }
    }
    if (rawOf(p, d) === was) continue;
    arrived += [...changes.keys()].filter((item) => item !== ORDER).length;
    if (p.source.at !== 'account') p.source.changed?.(p.account, p.key);
  }

  // `whole`: what a copy has no room for keeps its time here too, or it would look new every time.
  // Remember what is here now under the times it was merged with. A value the wallet tidied on the way in, or refused, is
  // not an edit; an item that couldn't be put here (its letter or account isn't) is not remembered, so not "deleted".
  const items: Seen['items'] = {};
  const waits: Seen['waits'] = {};
  const had = Object.fromEntries([...merged.values()].filter(isLive).map((r) => [r.id, true as const]));
  for (const p of places) {
    const now = readPlace(p, d, { ...seen, waits: had });
    if (!now) continue;
    for (const [item, v] of now) {
      const id = p.prefix + item;
      if (held.has(id)) {
        // Never as if it had been sent: what is remembered is what was.
        if (seen.items[id]) items[id] = seen.items[id];
        continue;
      }
      const r = whole.get(id);
      if (r) items[id] = [hashOf(v), r.at, r.dev];
    }
    for (const r of merged.values()) {
      if (!r.id.startsWith(p.prefix) || items[r.id]) continue;
      if (r.v === null) items[r.id] = [null, r.at, r.dev];
      else if (!held.has(r.id) && !p.source.claims?.(r.id)) waits[r.id] = true;
    }
  }
  // What has no place just now (signed out of chat, its account away) is remembered as it was.
  for (const r of merged.values()) {
    if (r.id.startsWith(CONTACT) || places.some((p) => r.id.startsWith(p.prefix))) continue;
    if (seen.items[r.id]) items[r.id] = seen.items[r.id];
    else if (isLive(r)) waits[r.id] = true;
  }
  const scopes = {
    ...seen.scopes,
    '': true as const,
    ...Object.fromEntries(d.accounts.map((a) => [a.id, true as const])),
  };
  // Not sent until the server has it (markSent): a save that fails half-way is still news the next time.
  const rev = seen.rev + 1;
  saveSeen({ v: 1, owner: d.owner, scopes, items, waits, rev, sent: seen.sent });
  return { merged, arrived, mark: markOf(d), rev, held };
};

/** The server has everything up to `rev`. What was edited since is still to go. */
export const markSent = (owner: string, rev: number): void => {
  const seen = loadSeen(owner);
  saveSeen({ ...seen, sent: Math.max(seen.sent, rev) });
};

/** This device's own word on a record, as last dated here. */
export const saidHere = (owner: string, id: string): Pick<BackupRecord, 'at' | 'dev'> | null => {
  const was = loadSeen(owner).items[id];
  return was?.[0] ? { at: was[1], dev: was[2] } : null;
};

/** The person says this device runs it: dated now by the next look, over whatever another device said. */
export const claimHere = (owner: string, ids: string[]): void => {
  const seen = loadSeen(owner);
  for (const id of ids) if (seen.items[id]?.[0]) seen.items[id] = ['', seen.items[id][1], seen.items[id][2]];
  saveSeen(seen);
};

export const isUnsent = (owner: string): boolean => {
  const s = loadSeen(owner);
  return s.rev > s.sent;
};

/** Names that were merged but couldn't be stored: the backup's come again next time, and the old ones aren't edits. */
export const forget = (owner: string, keys: string[]): void => {
  const seen = loadSeen(owner);
  for (const key of keys) {
    const [field, id] = key.split('|');
    delete seen.items[`${field}|${id}|`];
    seen.waits[`${field}|${id}|`] = true;
  }
  saveSeen(seen);
};

/**
 * Date every edit made since the last look, now. Asks no server. An account that has never been through a backup here is
 * left alone: nothing says what in it is an edit. Returns whether something still has to reach the server.
 */
export const note = (d: Device): boolean => {
  const seen = loadSeen(d.owner);
  const places = placesOf(d.accounts).filter((p) => seen.scopes[p.account?.id ?? '']);
  let changed = false;
  for (const r of gather(d, places, seen, new Map()).local.values()) {
    const was = seen.items[r.id];
    // Its marks are waiting in the backup: settled there, not here.
    if (seen.waits[r.id] && !was) continue;
    if (was && was[1] === r.at && was[2] === r.dev) continue;
    seen.items[r.id] = [r.v === null ? null : hashOf(r.v), r.at, r.dev];
    changed = true;
  }
  if (changed) saveSeen({ ...seen, rev: seen.rev + 1 });
  return changed || seen.rev > seen.sent;
};

/** Something is stored there and can't be read: too long to save, or broken. Broken is a loss; too long is not. */
const isKept = (p: Place, d: Device): boolean =>
  !!p.source.write && p.source.write(rawOf(p, d), new Map([['', 'x']]), p.account) === undefined;

/** Whether this device has anything the backup hasn't got. Changes nothing. */
export const hasNews = (d: Device): boolean => {
  const seen = loadSeen(d.owner);
  if (seen.rev > seen.sent) return true;
  if (!d.accounts.every((a) => seen.scopes[a.id]) || !seen.scopes['']) return true;
  const places = placesOf(d.accounts);
  const { local, here } = gather(d, places, seen, new Map());
  // Something stored here is gone or broken: the backup has it.
  const lost = places.filter((p) => !here.get(p) && !isKept(p, d)).map((p) => p.prefix);
  const saved = [...Object.keys(seen.items).filter((id) => seen.items[id][0]), ...Object.keys(seen.waits)];
  if (saved.some((id) => lost.some((prefix) => id.startsWith(prefix)))) return true;
  for (const r of local.values()) {
    const was = seen.items[r.id];
    if (!was || was[1] !== r.at || was[2] !== r.dev) return true;
  }
  return false;
};

/** What is stored here and left out of every copy, by record. */
export const heldHere = (d: Device): Set<string> => {
  const seen = loadSeen(d.owner);
  return gather(d, placesOf(d.accounts), seen, new Map()).held;
};

const KIND_OF = new Map(SAVED.map((s) => [s.key, s.kind]));
/** What a copy holds, for the person. Marks on letters and the order of lists aren't things they would count. */
export const countsOf = (all: Records): Counts => {
  const n: Counts = { contacts: 0, sent: 0, posts: 0, payments: 0, notes: 0, chats: 0, settings: 0 };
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
/** What the person would call a record, for "not in your backup". */
export const kindOf = (id: string): keyof Counts => {
  const kind = KIND_OF.get(id.split('|')[0]) ?? 'settings';
  return kind === 'letters' ? 'sent' : kind;
};
/** Records this version may not bring back over what is here: payments are only ever added. */
export const isPayment = (id: string): boolean => KIND_OF.get(id.split('|')[0]) === 'payments';
