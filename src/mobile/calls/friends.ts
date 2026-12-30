import { CallsClientError, getCallsClient } from './store';
import { NameWaitsError, type Friend } from './api';
import { hasName, noName, type ReadFriend } from './sealedName';
import { freeDisposableCaches } from '../storageCaches';

/**
 * Friends (the Calls contact list), per identity key. This device's copy comes first; bit-sign holds one that follows the
 * wallet to other devices.
 *
 * The rule (29 Dec 2026, after contacts were lost): nothing a person saved goes without them being told.
 *  - An edit is kept here before any network or sign-in, under the identity it was made in, and is sent afterwards. It is
 *    forgotten only when that same edit was confirmed (each has its own id).
 *  - One pass at a time for an identity (across tabs too, where the browser has locks), so an old request never
 *    lands after a newer one.
 *  - Storage full: the edit stays in memory, is written as soon as there is room, and the person is told.
 *  - A removal is sent only while the server still has what was removed, never against one saved again since.
 *  - Contacts missing from the server's list: a few were removed on another device, so they go here too, with a way
 *    back; an empty or much shorter list changes nothing until the person says so.
 *  - The server keeps names it can't read (sealedName.ts). One that can't be sealed now waits here, and one that can't be
 *    opened now never takes the place of the name this device has.
 */
export type { Friend };

/**
 * One change: a friend to save, or null to remove. `was`: what was removed, as the server had it when that is known.
 * Without it nothing of ours can be on the server, so what is there was saved on another device.
 */
type Edit = {
  id: string;
  f: Friend | null;
  at: number;
  /** This device had no name for them and none was given: the one the server may have isn't touched. */
  nameless?: true;
  /** On its way at least once, so the server may have it although it never said so. */
  sent?: true;
  was?: Seen;
  refused?: string;
};
/** As the server has it. `unread`: its sealed name couldn't be opened, so only the time tells whether it changed. */
type Seen = Friend & { unread?: true };
interface State {
  unsaved: Record<string, Edit>;
  /** Contacts the server has confirmed holding, as it holds them. */
  seen: Record<string, Seen>;
  /** Removed on another device: gone from the list, kept here until the person has been told. */
  away: Friend[];
  /** Still shown, though the server's list came back without them. */
  missing: string[];
  /** Removed here, but changed on another device since: they stayed. */
  stayed: string[];
  /** The server was seen to keep sealed names: a readable one is never sent from here again. */
  sealed: boolean;
}
interface Book extends State {
  me: string;
  list: Friend[];
  /** Something could not be written: memory is the only copy. */
  unstored: boolean;
}

const cacheKey = (me: string) => `bwallet.calls.friends.${me}`;
const stateKey = (me: string) => `bwallet.calls.friends.state.${me}`;
type Client = NonNullable<ReturnType<typeof getCallsClient>>;
let clientNow = () => getCallsClient();
/** Test hook: which client is signed in. */
export const _useClient = (get: typeof getCallsClient) => void (clientNow = get);

const isFriendRow = (f: unknown): f is Friend =>
  !!f && typeof (f as Friend).key === 'string' && typeof (f as Friend).name === 'string';
const sort = (list: Friend[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));
const record = <T>(v: unknown): Record<string, T> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {};

export const readCache = (identityKey: string): Friend[] => {
  try {
    const v = JSON.parse(localStorage.getItem(cacheKey(identityKey)) || '[]');
    return Array.isArray(v) ? v.filter(isFriendRow) : [];
  } catch {
    return [];
  }
};
const keys = (v: unknown) => (Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);
const readState = (me: string): State | null => {
  try {
    const raw = localStorage.getItem(stateKey(me));
    if (!raw) return null;
    const v = record<unknown>(JSON.parse(raw));
    return {
      unsaved: Object.fromEntries(
        Object.entries(record<Edit>(v.unsaved)).filter(([, e]) => !!e?.id && (e.f === null || isFriendRow(e.f))),
      ),
      seen: Object.fromEntries(Object.entries(record<Friend>(v.seen)).filter(([, f]) => isFriendRow(f))),
      away: Array.isArray(v.away) ? v.away.filter(isFriendRow) : [],
      missing: keys(v.missing),
      stayed: keys(v.stayed),
      sealed: v.sealed === true,
    };
  } catch {
    return null;
  }
};

const newId = () => `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}`;
const withUnsaved = (list: Friend[], u: Record<string, Edit>): Friend[] => [
  ...list.filter((f) => !(f.key in u)),
  ...Object.values(u).flatMap((e) => (e.f ? [e.f] : [])),
];

/** What could not be written, per identity: the only copy there is. */
const memory = new Map<string, Book>();
/** Edits confirmed while they could not be taken out of storage: never sent again. */
const confirmed = new Set<string>();

const load = (me: string): Book => {
  const held = memory.get(me);
  const cache = readCache(me);
  const stored = readState(me);
  const s: State = stored ?? { unsaved: {}, seen: {}, away: [], missing: [], stayed: [], sealed: false };
  if (held) {
    // Another tab may have written meanwhile: its edits count too, ours on top.
    for (const [k, e] of Object.entries(stored?.unsaved ?? {}))
      if (!confirmed.has(e.id) && !(held.unsaved[k] && held.unsaved[k].at >= e.at)) held.unsaved[k] = e;
    held.list = sort(withUnsaved(held.list, held.unsaved));
    return held;
  }
  for (const [k, e] of Object.entries(s.unsaved)) if (confirmed.has(e.id)) delete s.unsaved[k];
  return { me, ...s, list: sort(withUnsaved(cache, s.unsaved)), unstored: false };
};

const write = (key: string, value: unknown) => {
  const text = JSON.stringify(value);
  try {
    localStorage.setItem(key, text);
  } catch {
    freeDisposableCaches(localStorage);
    localStorage.setItem(key, text);
  }
};
/** The edits first: with those kept, the list can always be made again. */
const store = (b: Book): boolean => {
  try {
    const { unsaved, seen, away, missing, stayed, sealed } = b;
    write(stateKey(b.me), { unsaved, seen, away, missing, stayed, sealed });
    write(cacheKey(b.me), b.list);
    b.unstored = false;
    memory.delete(b.me);
  } catch {
    b.unstored = true;
    memory.set(b.me, b);
  }
  if (b.unstored) retryLater();
  return !b.unstored;
};

/* ── What is shown ───────────────────────────────────────────────────────────────────── */

let shown: Book | null = null;
let friends: Friend[] = [];
const listeners = new Set<(f: Friend[]) => void>();
const show = (b: Book) => {
  shown = b;
  friends = b.list;
  listeners.forEach((l) => l(friends));
};
/** Change one identity's book, keep it, and show it when it is the one on screen. */
const change = (me: string, fn: (b: Book) => void): boolean => {
  const b = load(me);
  fn(b);
  b.list = sort(withUnsaved(b.list, b.unsaved));
  const kept = store(b);
  if (shown?.me === me) show(b);
  return kept;
};

export const getFriends = () => friends;
export const onFriends = (fn: (f: Friend[]) => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const isFriend = (key: string) => friends.some((f) => f.key === key);

/** Changes the server hasn't confirmed, for one identity: a friend to save, or null for one to remove. */
export const readUnsaved = (identityKey: string): Record<string, Friend | null> =>
  Object.fromEntries(Object.entries(load(identityKey).unsaved).map(([k, e]) => [k, e.f]));

/** What the person should be told about the list on screen. */
export interface FriendsNews {
  /** The device has no room: these are only in memory. */
  unstored: number;
  /** Could not be sent, so not on their other devices yet: tried again later. */
  waiting: number;
  /** The server said no, and why. They stay on this device. */
  refused: { friend: Friend; why: string }[];
  /** Removed on another device. */
  away: Friend[];
  /** Kept here though the server's list came back without them. */
  missing: Friend[];
  /** Removed here, but changed on another device since, so they are still in the list. */
  stayed: Friend[];
}
/** Identities whose last pass didn't get through. */
const unreached = new Set<string>();
const synced = new Set<string>();
const reached = (me: string, ok: boolean) => {
  if (ok) {
    unreached.delete(me);
    synced.add(me);
  } else unreached.add(me);
  if (shown?.me === me) show(shown);
};
export const friendsNews = (): FriendsNews => {
  const b = shown;
  const edits = Object.values(b?.unsaved ?? {});
  return {
    unstored: b?.unstored ? edits.length : 0,
    waiting: b && unreached.has(b.me) ? edits.filter((e) => e.f && !e.refused).length : 0,
    refused: edits.flatMap((e) => (e.f && e.refused ? [{ friend: e.f, why: e.refused }] : [])),
    away: b?.away ?? [],
    missing: b?.list.filter((f) => b.missing.includes(f.key)) ?? [],
    stayed: b?.list.filter((f) => b.stayed.includes(f.key)) ?? [],
  };
};

const save = (b: Book, f: Friend) => {
  const had = b.list.find((x) => x.key === f.key);
  // Taking away a name that was here is an edit like any other. Only not having one says nothing about it.
  const nameless = !hasName(f) && (b.unsaved[f.key]?.f ? !!b.unsaved[f.key].nameless : !had || !hasName(had));
  b.unsaved[f.key] = {
    id: newId(),
    f: { key: f.key, name: f.name, avatar: f.avatar ?? null },
    at: Date.now(),
    ...(nameless && { nameless }),
  };
};
/** The ones removed on another device: put them back, or let them go. */
export const settleAway = (bringBack: boolean) => {
  if (!shown) return;
  change(shown.me, (b) => {
    if (bringBack) b.away.forEach((f) => b.unsaved[f.key] ?? save(b, f));
    b.away = [];
  });
  if (bringBack) kick();
};
/** Send again what is waiting for the account on screen. */
export const sendNow = () => kick();
/** They have read that these stayed. */
export const settleStayed = () => shown && change(shown.me, (b) => void (b.stayed = []));
/** The ones the server's list came back without: save them there again, or remove them here. */
export const settleMissing = (keep: boolean) => {
  if (!shown) return;
  change(shown.me, (b) => {
    const gone = b.list.filter((f) => b.missing.includes(f.key) && !b.unsaved[f.key]);
    if (keep) gone.forEach((f) => save(b, f));
    else b.list = b.list.filter((f) => !gone.includes(f));
    for (const f of gone) delete b.seen[f.key];
    b.missing = [];
  });
  if (keep) kick();
};

/* ── Sending ─────────────────────────────────────────────────────────────────────────── */

const statusOf = (e: unknown) => Number((e as { status?: unknown } | null)?.status) || 0;
/** The server understood and said no: asking the same again gives the same answer. */
const isRefusal = (e: unknown) => [400, 404, 409, 413, 422].includes(statusOf(e));
const ANSWER_MS = 60_000;
const inTime = <T>(p: Promise<T>): Promise<T> => {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, no) => (t = setTimeout(() => no(new Error('No answer from the server')), ANSWER_MS))),
  ]).finally(() => clearTimeout(t));
};
const alike = (a: Friend, b: Friend) => a.name === b.name && (a.avatar ?? null) === (b.avatar ?? null);
/** Is what the server has now still what was removed? Two clocks are never compared: a wrong one would remove a newer card. */
const removable = (now: ReadFriend, e: Edit) => {
  if (!e.was) return false;
  if (now.how === 'unread' || e.was.unread) return !!now.at && now.at === e.was.at;
  return alike(now, e.was) && (!now.at || !e.was.at || now.at === e.was.at);
};
const seenAs = ({ how, ...f }: ReadFriend): Seen => (how === 'unread' ? { ...f, unread: true } : f);

/** Send what is waiting, one at a time. False when the server can't be reached: the rest waits. */
async function sendAll(c: Client, me: string, tried = new Set<string>()): Promise<unknown> {
  let full = false;
  let problem: unknown = null;
  let looked = false;
  let read: Map<string, ReadFriend> | undefined;
  let waits: unknown = null;
  for (;;) {
    const next = Object.entries(load(me).unsaved).find(([, e]) => !tried.has(e.id));
    if (!next) return waits ?? problem;
    const [key, e] = next;
    tried.add(e.id);
    if (full && e.f && !load(me).seen[key]) continue;
    let keepTheirs: ReadFriend | undefined;
    try {
      if (e.f) {
        if (!looked && (!load(me).seen[key] || e.nameless || (c.sealing !== 'on' && hasName(e.f)))) {
          // Look before writing something new: what another device saved is known before ours goes over it, and so is
          // whether the server keeps sealed names by now.
          looked = true;
          const there = await inTime(c.friends(me));
          read = new Map(there.map((f) => [f.key, f]));
          change(me, (b) => there.forEach((f) => b.unsaved[f.key] && (b.seen[f.key] ??= seenAs(f))));
        }
        // Changed again meanwhile: only the later edit counts, and it has its own turn.
        if (load(me).unsaved[key]?.id !== e.id) continue;
        change(me, (b) => void (b.unsaved[key].sent = true));
        // No name was given, and the server's could be read: it goes along as it is.
        const theirs = e.nameless ? (read?.get(key) ?? load(me).seen[key]) : undefined;
        const f = theirs && hasName(theirs) ? { ...e.f, name: theirs.name } : e.f;
        if (await inTime(c.saveFriend(f, me, load(me).sealed, e.nameless && f === e.f)))
          change(me, (b) => void (b.sealed = true));
      } else {
        const now = (await inTime(c.friends(me))).find((f) => f.key === key);
        if (now && !removable(now, e)) keepTheirs = now;
        else if (now) await inTime(c.removeFriend(key, me));
      }
    } catch (err) {
      if (err instanceof NameWaitsError) {
        waits = err; // the others don't wait for it
        continue;
      }
      if (!isRefusal(err)) return err;
      problem = err;
      full ||= statusOf(err) === 409;
      const why = err instanceof Error ? err.message : 'It was refused';
      change(me, (b) => {
        if (b.unsaved[key]?.id === e.id) b.unsaved[key].refused = why;
      });
      continue;
    }
    confirmed.add(e.id);
    change(me, (b) => {
      if (b.unsaved[key]?.id === e.id) delete b.unsaved[key];
      if (e.f) b.seen[key] = e.f;
      else delete b.seen[key];
      if (keepTheirs && !b.unsaved[key]) {
        const name = hasName(keepTheirs) ? keepTheirs.name : (e.was?.name ?? keepTheirs.name);
        const { key: k, avatar, at } = keepTheirs;
        b.list = [...b.list.filter((f) => f.key !== key), { key: k, name, avatar, ...(at && { at }) }];
        b.seen[key] = seenAs(keepTheirs);
        b.stayed.push(key);
      }
    });
  }
}

/** The server's list, taken into this device's. `known`: what it had confirmed before it was asked. */
const takeIn = (b: Book, server: ReadFriend[], known: Record<string, Friend>, sealing: boolean) => {
  b.sealed ||= sealing;
  const there = new Map(server.filter(isFriendRow).map((f) => [f.key, f]));
  const mine = new Map(b.list.map((f) => [f.key, f]));
  const gone = b.list.filter((f) => !there.has(f.key) && known[f.key] && b.seen[f.key] && !b.unsaved[f.key]);
  const had = Object.keys(known).length;
  const doubt = gone.length > 0 && (there.size === 0 || gone.length * 2 > had || b.missing.length > 0);
  const others = b.list.filter((f) => !there.has(f.key) && !gone.includes(f));
  for (const f of others) if (!b.unsaved[f.key] && !b.seen[f.key]) save(b, f); // never confirmed: send it
  const read = [...there.values()].map(({ how, ...f }): Friend => {
    const own = mine.get(f.key);
    // No name came with it, or none that opens now: the one this device has stays, and is sent when the server has none.
    const lacks = !!own && hasName(own) && (how === 'unread' || how === 'none');
    if (lacks && how === 'none' && sealing && !b.unsaved[f.key]) save(b, own);
    // The server keeps no picture that isn't a web address: this device's own one stays.
    return { ...f, name: lacks ? own.name : f.name, avatar: f.avatar ?? own?.avatar ?? null };
  });
  b.list = [...read, ...others, ...(doubt ? gone : [])];
  for (const f of there.values()) b.seen[f.key] = seenAs(f);
  b.away = b.away.filter((f) => !there.has(f.key) && !b.unsaved[f.key]);
  if (doubt) b.missing = gone.map((f) => f.key);
  else {
    b.missing = [];
    for (const f of gone) delete b.seen[f.key];
    b.away.push(...gone);
  }
};

/** At most this many in one pass: the rest at the next. */
const SEAL_AT_ONCE = 50;
/** Names the server can still read (from before, or from an older wallet) are sealed there. Nothing is lost if it fails. */
const sealOld = async (c: Client, me: string, list: ReadFriend[]) => {
  if (c.sealing !== 'on') return;
  const old = list.filter((f) => f.how === 'plain' && !load(me).unsaved[f.key]).slice(0, SEAL_AT_ONCE);
  try {
    for (const f of old) await inTime(c.sealThere(f, me));
  } catch {
    /* at the next pass */
  }
};

/** One pass at a time for an identity. */
const passes = new Map<string, Promise<unknown>>();
const inTurn = <T>(me: string, job: () => Promise<T>): Promise<T> => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const run = () => (locks?.request ? (locks.request(stateKey(me), job) as Promise<T>) : job());
  const p = (passes.get(me) ?? Promise.resolve()).then(run, run);
  passes.set(
    me,
    p.catch(() => undefined),
  );
  return p;
};
const pass = (c: Client, me: string) =>
  inTurn(me, async () => {
    const tried = new Set<string>();
    const goesOn = (e: unknown) => !e || isRefusal(e) || e instanceof NameWaitsError;
    const problem = await sendAll(c, me, tried);
    if (!goesOn(problem)) throw problem;
    const known = { ...load(me).seen };
    const list = await inTime(c.friends(me));
    change(me, (b) => takeIn(b, list, known, c.sealing === 'on'));
    // What this device had and the server never confirmed (an older version showed those, then dropped them).
    const left = await sendAll(c, me, tried);
    if (!goesOn(left)) throw left;
    await sealOld(c, me, list);
    const waits = [problem, left].find((e) => e instanceof NameWaitsError);
    if (waits) throw waits; // tried again in a while
  }).then(
    () => {
      waitMs = 0;
      reached(me, true);
    },
    (e) => {
      reached(me, false);
      if (Object.keys(load(me).unsaved).length) retryLater();
      throw e;
    },
  );

let timer: ReturnType<typeof setTimeout> | null = null;
let waitMs = 0;
/** Try again in a while: 30 s, then longer, up to 5 minutes. */
function retryLater() {
  if (timer) return;
  waitMs = Math.min(waitMs * 2 || 30_000, 300_000);
  timer = setTimeout(kick, waitMs);
}
function kick() {
  if (timer) clearTimeout(timer);
  timer = null;
  for (const b of [...memory.values()]) change(b.me, () => undefined); // there may be room now
  void refreshFriends().catch(() => undefined);
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', kick);
  // Another tab changed this list.
  window.addEventListener('storage', (e) => {
    if (shown && (e.key === cacheKey(shown.me) || e.key === stateKey(shown.me))) show(load(shown.me));
  });
}

/** The wallet's own identity, with its list on screen. Never waits for the network. */
async function mine(c: Client): Promise<string> {
  const me = await c.whoami();
  if (clientNow() === c) show(load(me));
  return me;
}

/** Show this identity's list, then send what is waiting and take in the server's. */
export async function refreshFriends(): Promise<Friend[]> {
  const c = clientNow();
  if (!c) return friends;
  const me = await mine(c);
  await pass(c, me);
  return friends;
}

/** Where it is now. 'memory': the device has no room, so it is only kept while the app is open. */
export type Kept = 'device' | 'memory';
/** What to say after one was added. */
export const keptText = (kept: Kept, done: string) =>
  kept === 'device'
    ? done
    : 'Your device has no room left, so this is only kept while the app is open. Free some space.';

/**
 * Add (or rename) a friend. Exported for the Feed: call it with a profile's identity key, display name and avatar URL.
 * Resolves once it is kept here; it is sent afterwards. Throws CallsClientError when the wallet is locked.
 */
export async function addFriend(f: { key: string; name: string; avatar?: string | null }): Promise<Kept> {
  const c = clientNow();
  if (!c) throw new CallsClientError('Unlock bWallet to add friends');
  const key = f.key.trim().toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(key)) throw new CallsClientError('Not an identity key');
  const friend: Friend = { key, name: f.name.trim().slice(0, 80) || noName(key), avatar: f.avatar ?? null };
  const me = await mine(c);
  const kept = saveIn(me, friend);
  void pass(c, me).catch(() => undefined);
  return kept ? 'device' : 'memory';
}

export async function removeFriend(rawKey: string): Promise<Kept> {
  const c = clientNow();
  if (!c) throw new CallsClientError('Unlock bWallet to edit friends');
  const key = rawKey.trim().toLowerCase();
  const me = await mine(c);
  const kept = removeIn(me, key);
  void pass(c, me).catch(() => undefined);
  return kept ? 'device' : 'memory';
}

/* ── For the address book (book/store.ts), which spans accounts ──────────────────────── */

/** File an edit in one account's list. It is sent when that account is open. */
export const saveIn = (me: string, f: Friend): boolean =>
  change(me, (b) => {
    save(b, f);
    b.away = b.away.filter((x) => x.key !== f.key);
    b.missing = b.missing.filter((x) => x !== f.key);
    b.stayed = b.stayed.filter((x) => x !== f.key);
  });
export const removeIn = (me: string, key: string): boolean =>
  change(me, (b) => {
    const last = b.unsaved[key];
    const was = b.seen[key] ?? (last && !last.sent ? undefined : b.list.find((x) => x.key === key));
    b.unsaved[key] = { id: newId(), f: null, at: Date.now(), ...(was && { was }) };
    b.list = b.list.filter((x) => x.key !== key);
    b.missing = b.missing.filter((x) => x !== key);
    b.stayed = b.stayed.filter((x) => x !== key);
  });
/** One account's list as this device has it, opened or not. */
export const listOf = (me: string): Friend[] => load(me).list;
/** Whose list is on screen; `synced`: the server's was taken in since the app started. */
export const shownAccount = () =>
  shown && { me: shown.me, list: shown.list, away: shown.away, synced: synced.has(shown.me) };
