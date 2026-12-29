/**
 * The address book on this device: one for the person, seen from every account (cards.ts). It is the list every screen
 * shows. Each account's friends list on the calls server (calls/friends.ts) stays up to date as a copy, for older
 * wallets: a contact is written only to the lists of the accounts it is in, never to the others, so no server learns
 * from it which accounts are one person's.
 *
 * An edit is kept here before anything is sent. With no room on the device it stays in memory, is written when there is
 * room, and the person is told (friends/FriendsNotice.tsx).
 */
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { stateOf } from '../accountSync/state';
import { listAgentAccounts } from '../agents/agentAccounts';
import { mirrorBlocked, setSendersFrom } from '../bmail/store';
import {
  addFriend,
  forgetAway,
  friendsNews,
  getFriends,
  isFriend,
  listOf,
  onFriends,
  removeIn,
  savedAt,
  saveIn,
  sendNow,
  settleAway,
  settleMissing,
  shownAccount,
  type Friend,
  type Kept,
} from '../calls/friends';
import { loadFollows } from '../feed/store';
import { freeDisposableCaches } from '../storageCaches';
import { trustedKeyFor } from '../names/binding';
import { isNative } from '../native';
import { APP_SAVES, appId, plainCardId, planSave, shareBook, takeSaved, type Saved } from './appBook';
import { bringAccount, meet } from './bring';
import {
  blankCard,
  cardId,
  cleanIdent,
  dropOldRemovals,
  editCard,
  EVERYWHERE,
  findCard,
  hasFrom,
  holds,
  isListed,
  isMarked,
  isPersonal,
  joinCards,
  joinText,
  keeperOf,
  movesFrom,
  sameValue,
  ownName,
  ownerOf,
  withFrom,
  withoutFrom,
  type Acct,
  type Card,
  type Ident,
  type LastOwner,
  type Rec,
  type Recs,
} from './cards';
import {
  changeRec,
  cleanRec,
  goneFromList,
  isHere,
  joinRecs,
  lostUnseen,
  mergeRec,
  removedByPerson,
  mergeRecs,
  removeRec,
  saidNotFriend,
  sweepMoved,
  type By,
  type Stamp,
} from './edits';

/** `rec`: with its dates, for when an edit made elsewhere shows it wasn't removed after all. */
/** `owed`: joined with what was kept before it, so its dates no longer say all that the person has to be asked about. */
type Gone = { card: Card; rec?: Rec; at: number; owed?: true };
const GONE_MS = 30 * 86_400_000;

interface Book {
  owner: string;
  recs: Recs;
  /** Accounts whose older lists are in. */
  brought: string[];
  /** Per account: who was in its friends list when it was last taken in, by the name it had there. */
  lists: Record<string, Record<string, string>>;
  /** Addresses followed in the Feed when they were last taken in. */
  follows: string[];
  /** Removed on another device: what this one had, on this device only, until the person has answered or for GONE_MS. */
  gone: Record<string, Gone>;
  /** Of those, the ones the person still has to be told about: the backup said so, not the friends list. */
  away: string[];
}

const bookKey = (owner: string) => `bwallet.book.${owner}`;
const OWNER = 'bwallet.book.owner';
const DEVICE = 'bwallet.book.device';
const FOLLOWS = 'bwallet.feed.follows';

const json = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
};
const obj = <T>(v: unknown): Record<string, T> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

let device = '';
const thisDevice = () => {
  if (device) return device;
  device = (json(DEVICE) as string | null) || Math.random().toString(36).slice(2, 12);
  try {
    localStorage.setItem(DEVICE, JSON.stringify(device));
  } catch {
    /* no room: this visit's own */
  }
  return device;
};

const recsOf = (v: unknown): Recs =>
  Object.fromEntries(
    Object.entries(obj(v)).flatMap(([id, r]) => {
      const rec = cleanRec(id, r);
      return rec ? [[id, rec] as [string, Rec]] : [];
    }),
  );
const goneOf = (v: unknown): Book['gone'] =>
  Object.fromEntries(
    Object.entries(obj<Gone | Card>(v)).flatMap(([id, x]) => {
      // As it was kept before it had a date: from now.
      const g = x && 'card' in x ? x : { card: x as Card, at: Date.now() };
      if (!g.card || typeof g.card !== 'object' || !(Date.now() - g.at < GONE_MS)) return [];
      return [
        [
          id,
          {
            card: g.card,
            at: g.at,
            ...(g.rec && { rec: cleanRec(id, g.rec) ?? undefined }),
            ...(g.owed && { owed: g.owed }),
          },
        ],
      ];
    }),
  );
const read = (owner: string): Book => {
  const v = obj<unknown>(json(bookKey(owner)));
  const gone = obj<object>(v.gone);
  const recs = Object.entries(obj<Rec>(v.recs)).map(([id, r]) => [
    id,
    r && !r.v && !r.f && gone[id] ? goneFromList(r) : r,
  ]);
  return {
    owner,
    recs: recsOf(Object.fromEntries(recs)),
    brought: strings(v.brought),
    lists: obj(v.lists),
    follows: strings(v.follows),
    gone: goneOf(v.gone),
    away: strings(v.away),
  };
};

/* ── Keeping it ──────────────────────────────────────────────────────────────────────── */

let owner: string | null = null;
/** As last read or written, and the text it was: another tab's write is noticed. */
let held: { text: string | null; book: Book } | null = null;
/** The last write didn't fit: what is in memory is the only copy. */
let unwritten = false;

/** To read: as last seen. A write in another tab comes with a storage event. */
const book = (): Book | null => (owner && held?.book.owner === owner ? held.book : load());
/** To change: what is stored right now. */
const load = (): Book | null => {
  if (!owner) return null;
  const text = localStorage.getItem(bookKey(owner));
  if (held?.book.owner === owner && (held.text === text || unwritten)) {
    if (held.text !== text) {
      // Another tab wrote while ours couldn't be: both count.
      held = { text, book: { ...held.book, recs: mergeRecs(read(owner).recs, held.book.recs) } };
    }
    return held.book;
  }
  held = { text, book: read(owner) };
  return held.book;
};
const write = (b: Book): boolean => {
  const { recs, brought, lists, follows, gone, away } = b;
  const text = JSON.stringify({ v: 1, recs, brought, lists, follows, gone, away });
  try {
    try {
      localStorage.setItem(bookKey(b.owner), text);
    } catch {
      freeDisposableCaches(localStorage);
      localStorage.setItem(bookKey(b.owner), text);
    }
    held = { text, book: b };
    unwritten = false;
  } catch {
    held = { text: held?.text ?? null, book: b };
    unwritten = true;
    later();
  }
  return !unwritten;
};
let timer: ReturnType<typeof setTimeout> | null = null;
const later = () => {
  timer ??= setTimeout(() => {
    timer = null;
    if (unwritten) edit(() => undefined, 'wallet');
  }, 30_000);
};

const listeners = new Set<() => void>();
let version = 0;
export const onBook = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
/** For useSyncExternalStore. */
export const bookVersion = () => version;
const emit = () => {
  version++;
  listeners.forEach((l) => l());
};

/** Change one card, or make it; `how`: when this one is changed in another way than the rest. */
type PutCard = (id: string, change: (c: Card | null) => Card, how?: Partial<Stamp>) => void;
type Remove = (id: string, how?: Partial<Stamp>) => void;
/**
 * Change the book, keep it, show it. `by`: whose change it is. What the wallet does by itself never counts as newer than
 * what a person did, here or on another device (edits.ts). False: there was no room, so it is in memory only; or there is
 * no book yet.
 */
const edit = (fn: (b: Book, put: PutCard, remove: Remove) => void, by: By, more: Partial<Stamp> = {}): boolean => {
  const was = load();
  if (!was) return false;
  const b: Book = { ...was, recs: { ...was.recs }, lists: { ...was.lists }, gone: { ...was.gone } };
  const now = Date.now();
  const stamp = (how: Partial<Stamp> = {}): Stamp => ({ by, now, dev: thisDevice(), ...more, ...how });
  fn(
    b,
    (id, change, how) => {
      const r = b.recs[id];
      b.recs[id] = changeRec(id, r, change(r?.v ?? null), stamp(how)) ?? r;
      if (!b.recs[id]) delete b.recs[id];
      // Back by the wallet's doing: with what was kept of them, or the next edit would be made without it.
      const rec = by !== 'person' && !isHere(r) && isHere(b.recs[id]) ? b.gone[id]?.rec : undefined;
      if (rec) {
        const name = ownName(b.recs[id].v!);
        b.recs[id] = mergeRec(rec, b.recs[id]);
        // Called what they are called now, not what they were when they went.
        if (name) b.recs[id] = changeRec(id, b.recs[id], { ...b.recs[id].v!, name }, stamp(how)) ?? b.recs[id];
        settleGone(b, id);
      }
    },
    (id, how) => {
      if (b.recs[id]) b.recs[id] = removeRec(b.recs[id], stamp(how));
    },
  );
  b.recs = dropOldRemovals(b.recs, now);
  b.gone = goneOf(b.gone);
  b.away = b.away.filter((id) => b.gone[id]);
  const kept = write(b);
  mirror(b);
  emit();
  return kept;
};
const marked = (b: Book, what: 'blocked' | 'trusted', me: string) =>
  Object.values(b.recs).flatMap((r) => (r.v?.identityKey && holds(r.v[what], me) ? [r.v.identityKey] : []));
/** A block holds in every account, so the background hears of it for every account at once (services/mailRead.ts). */
const mirror = (b: Book) => {
  for (const a of mine) if (b.brought.includes(a.key)) mirrorBlocked(a.key, marked(b, 'blocked', a.key));
  shareSoon();
};
/** What our own apps may see of it, for the background (appBook.ts); never an agent's. One write for edits made together. */
let sharing = false;
let shared: Promise<unknown> = Promise.resolve();
const shareSoon = () => {
  // The phone's browser has no getContacts to answer.
  if (sharing || isNative) return;
  sharing = true;
  queueMicrotask(() => {
    sharing = false;
    const b = book();
    if (!b || apart) return;
    const accounts = mine.map((a) => a.key).filter((k) => b.brought.includes(k));
    shared = shareBook({ owner: b.owner, accounts, recs: b.recs }, trustedKeyFor).catch((e) =>
      console.warn('[address book] not shared with the apps', e),
    );
  });
};
/** A list this card came from doesn't have it any more. What the person wrote about somebody keeps the card. */
const settle = (put: PutCard, remove: Remove, id: string, rest: Card) => {
  if (isListed(rest)) put(id, () => rest);
  else if (isPersonal(rest)) put(id, () => withFrom(rest, { src: 'note', acct: '' }));
  else if (rest.from.length) put(id, () => rest);
  else if (isMarked(rest)) put(id, () => withFrom(rest, { src: 'mail', acct: '' }));
  else {
    put(id, () => rest);
    remove(id);
  }
};
/** Keep what this device had of somebody who goes, beside what the person hasn't been asked about yet. */
const keepGone = (b: Book, id: string, card: Card, rec: Rec) => {
  const more = b.gone[id]?.card;
  b.gone[id] = {
    // Blocked or not is as it is on the card that goes now.
    card: more ? { ...joinCards(card, more), blocked: card.blocked, trusted: card.trusted } : card,
    rec,
    at: Date.now(),
    ...(more && { owed: true as const }),
  };
};
/** One account's list no longer has this friend, and they said so or are told. */
const leaveList = (b: Book, put: PutCard, remove: Remove, acct: string, key: string) => {
  const id = findCard(b.recs, { identityKey: key });
  if (!id) return;
  const card = b.recs[id].v!;
  // Not a friend of that account any more: a stamp is needed there, as before the book.
  const left = withoutFrom(card, 'friend', acct);
  const free = holds(card.writesFree, '*') ? mine.map((a) => a.key) : card.writesFree;
  const rest = { ...left, writesFree: hasFrom(left, 'friend') ? free.filter((a) => a !== acct) : [] };
  if (hasFrom(rest, 'friend') || hasFrom(rest, 'bchat') || hasFrom(rest, 'follow')) return put(id, () => rest);
  keepGone(b, id, { ...rest, writesFree: card.writesFree }, b.recs[id]);
  if (isMarked(rest)) {
    const { blocked, trusted, name } = rest;
    const mark = { ...blankCard(rest, name), blocked, trusted };
    put(id, () => withFrom(mark, { src: 'mail', acct: '' }));
  } else {
    put(id, () => rest);
    remove(id);
  }
};
/** Where the card of somebody removed on another device is kept. */
const goneId = (b: Book, key: string) =>
  Object.keys(b.gone).find((id) => b.gone[id].card.identityKey === key) ?? cardId({ identityKey: key });
/** They are back, or the person has said what they want: nothing is kept for them. */
const forgetGone = (b: Book, id: string) => {
  delete b.gone[id];
  b.away = b.away.filter((x) => x !== id);
};
const TEXTS = ['nick', 'phone', 'email', 'birthday', 'notes'] as const;
/** They are back. What this device wrote that whoever removed them never saw is still owed to the person. */
const settleGone = (b: Book, id: string) => {
  const { rec, owed, card } = b.gone[id] ?? {};
  const now = b.recs[id];
  const lacks = !!owed && !!now && (!now.v || TEXTS.some((k) => joinCards(now.v!, card!)[k] !== now.v![k]));
  if (lacks || (rec && now && lostUnseen(rec, now))) b.away = [...new Set([...b.away, id])];
  else forgetGone(b, id);
};
/* ── Whose it is ─────────────────────────────────────────────────────────────────────── */

/** The person's accounts on this device. Agent accounts and pots are not among them. */
let mine: Acct[] = [];

/** An agent account or a pot is open: it has a book of its own, apart from the person's. */
let apart = false;
/**
 * Open the book for the accounts on this device, and take in every account that isn't in it yet. `agent`: the open
 * account is an agent's or a pot, so this is its own book, and the person's stays closed.
 */
export const openBook = (accounts: Acct[], syncMain: string | null, agent?: Acct) => {
  mine = agent ? [agent] : accounts;
  apart = !!agent;
  if (agent) {
    owner = agent.key;
    takeAccounts();
    return;
  }
  const last = json(OWNER) as LastOwner | null;
  const next = ownerOf(accounts, syncMain, last?.key ? { key: last.key, accounts: strings(last.accounts) } : null);
  if (!next) {
    owner = null;
    emit();
    return;
  }
  const from = last?.key ? movesFrom(accounts, next, { key: last.key, accounts: strings(last.accounts) }) : null;
  owner = next;
  if (from) {
    const old = read(from);
    const moved = edit((b) => {
      b.recs = mergeRecs(b.recs, old.recs);
      b.brought = [...new Set([...b.brought, ...old.brought])];
      b.lists = { ...old.lists, ...b.lists };
      b.follows = [...new Set([...b.follows, ...old.follows])];
      b.gone = { ...old.gone, ...b.gone };
      b.away = [...new Set([...old.away, ...b.away])];
    }, 'wallet');
    // Only once the new one is on the device; else it moves next time.
    if (moved) localStorage.removeItem(bookKey(from));
    noteOwner(moved ? next : from);
  } else noteOwner(next);
  takeAccounts();
};
const takeAccounts = () => {
  const todo = mine.filter((a) => !load()!.brought.includes(a.key));
  if (todo.length)
    edit((b, put) => {
      for (const a of todo) {
        bringAccount(b.recs, put, a, listOf(a.key));
        b.brought = [...b.brought, a.key];
      }
    }, 'older');
  applyMarks();
  takeFollows();
  setSendersFrom((me) => {
    const b = book();
    if (!b?.brought.includes(me)) return null;
    return { blocked: marked(b, 'blocked', me), trusted: marked(b, 'trusted', me) };
  });
  takeList();
  shareSoon();
  void takeSaves();
  emit();
  opened.splice(0).forEach((go) => go());
};
const opened: (() => void)[] = [];
/** The book is about to open when the wallet is: wait a moment for it rather than write around it. */
const soon = () =>
  book() ? Promise.resolve() : new Promise<void>((go) => (opened.push(go), setTimeout(go, OPENS_WITHIN_MS)));
const OPENS_WITHIN_MS = 3000;
const noteOwner = (key: string) => {
  try {
    localStorage.setItem(OWNER, JSON.stringify({ key, accounts: mine.map((a) => a.key) }));
  } catch {
    /* no room: worked out again next time */
  }
};
export const startBook = async (store: ChromeStorageService) => {
  const s = await store.getAndSetStorage();
  const agents = new Set(listAgentAccounts().map((a) => a.identityAddress));
  const all = store.getAllAccounts().flatMap((a) => {
    const address = a.addresses?.identityAddress;
    const key = a.pubKeys?.identityPubKey?.toLowerCase();
    return address && key ? [{ key, address }] : [];
  });
  const open = store.getCurrentAccountObject().account?.addresses?.identityAddress;
  const sync = stateOf(s?.accountSync);
  openBook(
    all.filter((a) => !agents.has(a.address)),
    sync.on ? (sync.main?.address ?? null) : null,
    all.find((a) => a.address === open && agents.has(a.address)),
  );
};
/** Accounts, other than the open one, whose own server list hasn't been read on this device: their other contacts come when they are opened. */
export const unopened = (): number => {
  const b = book();
  const open = shownAccount()?.me;
  return b ? mine.filter((a) => a.key !== open && !b.lists[a.key]).length : 0;
};

/* ── Taking in what changes elsewhere ────────────────────────────────────────────────── */

/** The friends list of the account on screen: what came, what was renamed and what was removed in it. */
let taking = false;
const takeList = () => {
  if (taking) return; // its own edits: looked at again below
  taking = true;
  try {
    if (takeOnce()) {
      takeOnce();
      sendNow();
    }
  } finally {
    taking = false;
  }
};
/** True when it filed something in the list itself. */
const takeOnce = (): boolean => {
  const s = shownAccount();
  const now = load();
  // An account that isn't in this book: an agent's, or one whose book is about to open.
  if (!s || !now || !mine.some((a) => a.key === s.me)) return false;
  const was = now.lists[s.me] ?? {};
  const inList = new Map(s.list.map((f) => [f.key, f]));
  const from = { src: 'friend' as const, acct: s.me };
  const cardOf = (key: string) => findCard(now.recs, { identityKey: key });
  const came = s.list.filter((f) => {
    const id = cardOf(f.key);
    if (now.away.includes(goneId(now, f.key)) && was[f.key] === undefined && !id) return false; // being asked about
    return !id || !hasFrom(now.recs[id].v!, 'friend', s.me) || (was[f.key] !== undefined && was[f.key] !== f.name);
  });
  // Only what is known to have been removed on another device: a list that comes back short takes nobody away.
  const left = s.away.filter((f) => !inList.has(f.key) && cardOf(f.key));
  const unsent = s.synced
    ? Object.values(now.recs).filter(
        (r) =>
          r.v?.identityKey &&
          hasFrom(r.v, 'friend', s.me) &&
          !inList.has(r.v.identityKey) &&
          !s.away.some((f) => f.key === r.v!.identityKey),
      )
    : [];
  const list = Object.fromEntries(s.list.map((f) => [f.key, f.name]));
  const stale = s.synced && !sameValue(now.lists[s.me], list);
  const removals: string[] = [];
  /**
   * In this list, though the person removed them on this device or another. Not removed there yet: that is finished. Or
   * saved there again since, which the server's own time of saving shows. Neither is known: the person is asked.
   */
  const verdict = (r: Rec | undefined, f: Friend): 'theirs' | 'finish' | 'again' | 'ask' => {
    const said = r && saidNotFriend(r, s.me);
    if (!said) return 'theirs';
    if (said.was && f.at) return said.was === f.at ? 'finish' : 'again';
    if (was[f.key] !== undefined) return 'finish';
    return said.dev === thisDevice() ? 'again' : 'ask';
  };
  // Told already, through the backup or here: not twice.
  const told = s.away.filter((f) => {
    const r = now.recs[goneId(now, f.key)];
    return r && !r.v && !now.gone[r.id];
  });
  if (told.length) forgetAway(told.map((f) => f.key));
  if (came.length || left.length || stale) {
    edit((b, put, remove) => {
      for (const f of came) {
        const id = findCard(b.recs, { identityKey: f.key }) ?? cardId({ identityKey: f.key });
        const what = verdict(b.recs[id], f);
        if (what === 'finish') {
          removals.push(f.key);
          continue;
        }
        if (what === 'ask') {
          b.gone[id] ??= { card: withFrom(blankCard({ identityKey: f.key }, f.name), from), at: Date.now() };
          b.away = [...new Set([...b.away, id])];
          continue;
        }
        put(
          id,
          (c) => {
            // Added again since they were removed: new, as when it is done here. Else what was kept, if anything was.
            const card = c ?? (what === 'theirs' ? b.gone[id]?.card : null) ?? blankCard({}, f.name);
            const isNew = !hasFrom(card, 'friend', s.me);
            return withFrom(
              {
                ...card,
                identityKey: f.key,
                name: !c || (was[f.key] !== undefined && was[f.key] !== f.name) ? f.name : card.name,
                avatar: card.avatar ?? f.avatar,
                // As before the book: a friend of this account writes to its mailbox free.
                writesFree: isNew && !holds(card.writesFree, s.me) ? [...card.writesFree, s.me] : card.writesFree,
              },
              from,
            );
          },
          // Kept before edits had dates: what the person wrote is still theirs, though nobody knows when.
          what === 'again' ? { again: true } : b.gone[id] && !b.gone[id].rec ? { by: 'older' } : {},
        );
        settleGone(b, id);
      }
      for (const f of left) leaveList(b, put, remove, s.me, f.key);
      if (stale) b.lists[s.me] = list;
    }, 'wallet');
  }
  for (const r of unsent) saveIn(s.me, { key: r.v!.identityKey!, name: r.v!.name, avatar: r.v!.avatar });
  for (const key of removals) removeIn(s.me, key);
  return unsent.length + removals.length > 0;
};
/** In the contacts again, without all this device had of them. */
const isBack = (b: Book, id: string) => !!b.recs[id]?.v && isListed(b.recs[id].v!);
/** Contacts removed on another device, that the person still has to be told about. */
export const awayContacts = (): { key: string; name: string; back?: true }[] => {
  const listed = friendsNews().away;
  const b = book();
  const more = (b?.away ?? []).flatMap((id) => (b!.gone[id] ? [{ ...b!.gone[id].card, back: isBack(b!, id) }] : []));
  return [
    ...listed,
    ...more
      .filter((c) => !listed.some((f) => f.key === c.identityKey))
      .map((c) => ({ key: c.identityKey ?? '', name: c.name, ...(c.back && { back: true as const }) })),
  ];
};
/** `back`: about those who are in the contacts again. What the person says about them, or about those missing from the server's list (calls/friends.ts). */
export const answerAway = (bringBack: boolean, back = false) => {
  const b0 = load();
  const away = back ? [] : friendsNews().away;
  const from = { src: 'friend' as const, acct: shownAccount()?.me ?? '' };
  const names = new Map(away.map((f) => [b0 ? goneId(b0, f.key) : f.key, f]));
  const ids = b0 ? [...new Set([...b0.away.filter((id) => isBack(b0, id) === back), ...names.keys()])] : [];
  const gone = ids.flatMap((id) => {
    const now = b0!.recs[id]?.v;
    // There by the person's own doing: nothing to take away, and nothing to put back unless something was kept.
    if (now && isListed(now) && (!b0!.gone[id] || (!back && !bringBack))) return [];
    const f = names.get(id);
    // Kept too long ago: they come back by name only.
    const card = b0!.gone[id]?.card ?? (f && withFrom(blankCard({ identityKey: f.key }, f.name), from));
    // Still blocked, or trusted, here: that isn't what was asked.
    if (!card || !now) return card ? [{ id, card }] : [];
    // Written since: both.
    const whole = isListed(now) || isPersonal(now) ? joinCards(now, card) : card;
    return [{ id, card: { ...whole, blocked: now.blocked, trusted: now.trusted } }];
  });
  if (ids.length)
    edit((b, put) => {
      if (bringBack) for (const { id, card } of gone) put(id, () => card);
      for (const id of ids) forgetGone(b, id);
    }, 'person');
  for (const { card } of gone) {
    const { identityKey: key, name, avatar } = card;
    if (!key) continue;
    for (const { key: me } of mine) {
      const there = listOf(me).some((f) => f.key === key);
      if (bringBack && !there && hasFrom(card, 'friend', me)) saveIn(me, { key, name, avatar });
      if (!bringBack && !back && there) removeIn(me, key);
    }
  }
  if (!back) settleAway(bringBack);
  if (gone.length) sendNow();
};
export const answerMissing = (keep: boolean) => {
  const { missing } = friendsNews();
  const me = shownAccount()?.me;
  if (!keep && me)
    edit((b, put, remove) => {
      for (const f of missing) {
        leaveList(b, put, remove, me, f.key);
        forgetGone(b, goneId(b, f.key));
      }
    }, 'person');
  settleMissing(keep);
};

/** The Feed's follows, as linked cards. One unfollowed here goes, unless the person wrote something about them. */
const takeFollows = () => {
  const b0 = load();
  if (!b0 || apart) return;
  const now = loadFollows();
  // Nothing stored at all is a list that was lost, not everyone unfollowed.
  if (!now.length && b0.follows.length && localStorage.getItem(FOLLOWS) === null) return;
  const addresses = now.map((f) => f.address);
  if (sameValue(addresses, b0.follows)) return;
  edit(
    (b, put, remove) => {
      for (const f of now)
        if (!b.follows.includes(f.address))
          meet(b.recs, put, { address: f.address }, { src: 'follow', acct: '' }, { name: f.name });
      for (const address of b.follows.filter((a) => !addresses.includes(a))) {
        const id = findCard(b.recs, { address });
        if (id) settle(put, remove, id, withoutFrom(b.recs[id].v!, 'follow'));
      }
      b.follows = addresses;
    },
    'wallet',
    { again: true },
  );
};
/** bChat's own contact list, as linked cards. `me`: the handle it belongs to. */
export const takeBchat = (me: string, list: { handle: string | null; name: string | null }[]) => {
  const b = load();
  if (!b) return;
  const acct = bchatAcct(me);
  bchatOpen = acct;
  const fresh = list.filter((x) => {
    const id = x.handle && findCard(b.recs, { handle: x.handle });
    const own = `bchat:${cleanIdent({ handle: x.handle }).handle}` === acct;
    return x.handle && !own && !(id && hasFrom(b.recs[id].v!, 'bchat', acct));
  });
  const now = Object.fromEntries(
    list.flatMap((x) => {
      const handle = cleanIdent({ handle: x.handle }).handle;
      return handle ? [[handle, x.name?.trim() || `$${handle}`]] : [];
    }),
  );
  // Not in the list any more, and not removed here: kept until the person says (leftBchat).
  const left = { ...b.lists[leftOf(acct)], ...b.lists[acct] };
  for (const h of Object.keys(left)) {
    const id = findCard(b.recs, { handle: h });
    if (now[h] || !id || !hasFrom(b.recs[id].v!, 'bchat', acct)) delete left[h];
  }
  const news = !sameValue([now, left], [b.lists[acct] ?? {}, b.lists[leftOf(acct)] ?? {}]);
  if (fresh.length || news)
    edit(
      (bk, put) => {
        bk.lists[acct] = now;
        bk.lists[leftOf(acct)] = left;
        for (const x of fresh)
          meet(bk.recs, put, { handle: x.handle }, { src: 'bchat', acct }, { name: x.name?.trim() || `$${x.handle}` });
      },
      'wallet',
      { again: true },
    );
};
const bchatAcct = (me: string) => `bchat:${cleanIdent({ handle: me }).handle}`;
const leftOf = (acct: string) => `left:${acct}`;
let bchatOpen = '';
/** bChat contacts of the open bChat name that were removed on another device: still here, until the person says. */
export const leftBchat = (): { me: string; handle: string; name: string }[] =>
  Object.entries(book()?.lists[leftOf(bchatOpen)] ?? {}).map(([handle, name]) => ({
    me: bchatOpen.slice('bchat:'.length),
    handle,
    name,
  }));
/** Removed from bChat's list by the person. */
export const leaveBchat = (me: string, handle: string) =>
  void edit((b, put, remove) => {
    const id = findCard(b.recs, { handle });
    const acct = bchatAcct(me);
    for (const k of [acct, leftOf(acct)]) {
      const { [cleanIdent({ handle }).handle ?? '']: _left, ...rest } = b.lists[k] ?? {};
      b.lists[k] = rest;
    }
    if (id) settle(put, remove, id, withoutFrom(b.recs[id].v!, 'bchat', acct));
  }, 'person');

onFriends(() => takeList());
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
  window.addEventListener('storage', (e) => {
    if (owner && e.key === bookKey(owner)) {
      load();
      emit();
    }
    if (e.key === FOLLOWS) takeFollows();
  });

/* ── Reading and changing it ─────────────────────────────────────────────────────────── */

export type Entry = Card & { id: string };
/** Everyone in the contact lists, or null when there is no book to read: the screens then show the account's own list. */
export const listed = (): Entry[] | null => {
  const b = book();
  return b && Object.values(b.recs).flatMap((r) => (r.v && isListed(r.v) ? [{ ...r.v, id: r.id }] : []));
};
export const refreshFollows = () => takeFollows();
const byKey = (key: string): Card | null => {
  const b = book();
  const id = b && findCard(b.recs, { identityKey: key });
  return id ? b.recs[id].v : null;
};
/** Somebody they have, by identity key: from any account. */
export const inBook = (key: string): boolean => {
  if (!book()) return isFriend(key);
  const c = byKey(key);
  return !!c && isListed(c);
};
/** Nothing for somebody only trusted or blocked in the mailbox: their name is looked up where it is shown. */
export const nameInBook = (key: string): string | undefined => {
  const c = book() ? byKey(key) : getFriends().find((f) => f.key === key);
  return c ? ('from' in c ? ownName(c) : c.name) : undefined;
};
/** May this sender write to `me` without a stamp? */
export const writesFree = (key: string, me: string): boolean => {
  if (!book()) return isFriend(key);
  const c = byKey(key);
  return !!c && holds(c.writesFree, me);
};
/** …in the account that is open. */
export const writesFreeHere = (key: string): boolean => writesFree(key, shownAccount()?.me ?? '');
/** Block or trust, chosen before the book was open: kept until it is, also over a restart. `me`: whose mailbox. */
type Mark = { id: string; me: string; key: string; change: { blocked?: boolean; trusted?: boolean } };
const MARKS = 'bwallet.book.marks';
let waiting: Mark[] | null = null;
const marks = (): Mark[] =>
  (waiting ??= ((v) => (Array.isArray(v) ? (v as Mark[]).filter((m) => m?.key && m.me && m.change) : []))(json(MARKS)));
const keepMarks = (next: Mark[]) => {
  waiting = next;
  try {
    if (next.length) localStorage.setItem(MARKS, JSON.stringify(next));
    else localStorage.removeItem(MARKS);
  } catch {
    /* no room: kept in memory, and in the mailbox's own list */
  }
};
const applyMarks = () => {
  const now = marks().filter((m) => mine.some((a) => a.key === m.me));
  if (!now.length) return;
  for (const m of now) mark(m.key, m.change);
  if (!unwritten) keepMarks(marks().filter((m) => !now.includes(m)));
};
/** Block a sender, or trust them, in every mailbox. `me`: the mailbox it is done in. Returns how to undo it. */
export const setSender = (me: string, key: string, change: { blocked?: boolean; trusted?: boolean }): (() => void) => {
  if (!book()) {
    const m: Mark = { id: `${Date.now()}.${Math.random()}`, me, key, change };
    keepMarks([...marks(), m]);
    return () => {
      // Not taken in yet: it never happened. Taken in: turned back in the book.
      if (marks().some((x) => x.id === m.id)) keepMarks(marks().filter((x) => x.id !== m.id));
      else mark(key, { ...(change.blocked && { blocked: false }), ...(change.trusted && { trusted: false }) });
    };
  }
  const was = byKey(key);
  mark(key, change);
  return () =>
    void edit((b, put, remove) => {
      const id = findCard(b.recs, { identityKey: key });
      if (!id) return;
      const back = { ...b.recs[id].v!, blocked: was?.blocked ?? [], trusted: was?.trusted ?? [] };
      put(id, () => back);
      if (!isMarked(back) && !back.from.some((f) => f.src !== 'mail')) remove(id);
    }, 'person');
};
const mark = (key: string, change: { blocked?: boolean; trusted?: boolean }) =>
  void edit((b, put) => {
    const id = findCard(b.recs, { identityKey: key }) ?? cardId({ identityKey: key });
    put(
      id,
      (c) => {
        const card = c ?? withFrom(blankCard({ identityKey: key }), { src: 'mail', acct: '' });
        return {
          ...card,
          ...(change.blocked !== undefined && { blocked: change.blocked ? EVERYWHERE : [] }),
          ...(change.trusted !== undefined && { trusted: change.trusted ? EVERYWHERE : [] }),
        };
      },
      { named: false },
    );
  }, 'person');

/** There is no room for the latest changes: they are in memory only. */
export const bookUnwritten = () => unwritten;

export type NewContact = {
  key: string;
  name: string;
  avatar?: string | null;
  /** Where the key was found, so it is theirs. */
  paymail?: string;
  /** Kept only when they have no notes yet. */
  notes?: string;
  /** Brought in from somewhere else, not added by hand. */
  imported?: boolean;
};
/**
 * Add or rename a contact, in the book and in the list of the account it is added from. Someone added by hand can write
 * without a stamp; an import changes nothing about that. Finished once it is kept on this device.
 */
export const addContact = async (f: NewContact): Promise<Kept> => {
  await soon();
  const was = load() && byKey(f.key);
  const wrote = was ? was.writesFree : [];
  const kept = await addFriend({ key: f.key, name: f.name, avatar: f.avatar ?? was?.avatar ?? null });
  const me = shownAccount()?.me ?? '';
  // The account that is open isn't in this book (yet): its own list has them, and its book takes them from there.
  const elsewhere = !!me && !mine.some((a) => a.key === me);
  const written =
    !book() || elsewhere
      ? true
      : edit((b, put) => {
          const id = findCard(b.recs, { identityKey: f.key }) ?? cardId({ identityKey: f.key });
          put(id, (c) => {
            // Removed by the person, here or on another device, and added again: new. Only gone from a list: as they were.
            const kept = removedByPerson(b.recs[id]) ? null : b.gone[id]?.card;
            const card = c ?? kept ?? blankCard({});
            return withFrom(
              {
                ...card,
                identityKey: f.key,
                name: f.name.trim().slice(0, 80) || card.name,
                avatar: f.avatar ?? card.avatar,
                paymail: f.paymail?.toLowerCase() ?? card.paymail,
                // Beside what was kept of them, which may hold an older number or address.
                notes: was && isListed(was) ? card.notes || (f.notes ?? '') : joinText(card.notes, f.notes ?? ''),
                writesFree: f.imported ? wrote : EVERYWHERE,
              },
              { src: 'friend', acct: me },
            );
          });
          settleGone(b, id);
        }, 'person');
  return kept === 'device' && written ? 'device' : 'memory';
};

/** Take a contact out of the book and out of every account's list it is in. A follow or a bChat contact stays one. */
export const removeContact = async (ids: string[]): Promise<void> => {
  const b = load();
  const cards = ids.flatMap((id) => (b?.recs[id]?.v ? [{ id, v: b.recs[id].v! }] : []));
  edit((bk, put, remove) => {
    for (const { id, v } of cards) {
      const was: Record<string, string> = {};
      for (const f of v.from)
        if (f.src === 'friend' && v.identityKey) was[f.acct] = savedAt(f.acct, v.identityKey) ?? '';
      const rest = { ...withoutFrom(withoutFrom(withoutFrom(v, 'friend'), 'note'), 'recent'), writesFree: [] };
      const linked = isListed(rest);
      // A sender they blocked stays blocked; what they wrote about them goes.
      const kept = linked
        ? rest
        : withFrom(
            { ...blankCard(rest, rest.name), blocked: v.blocked, trusted: v.trusted },
            { src: 'mail', acct: '' },
          );
      if (linked || isMarked(v)) put(id, () => kept, { was });
      else remove(id, { was });
      forgetGone(bk, id);
      // Added again later, they are new to these lists.
      for (const f of v.from)
        if (f.src === 'friend' && v.identityKey && bk.lists[f.acct]) {
          const { [v.identityKey]: _gone, ...others } = bk.lists[f.acct];
          bk.lists[f.acct] = others;
        }
    }
  }, 'person');
  for (const { v } of cards)
    if (v.identityKey) for (const f of v.from) if (f.src === 'friend') removeIn(f.acct, v.identityKey);
  sendNow();
};
/**
 * What the person writes about somebody: nickname, notes, favourite, who may write free. `ids`: their cards; none yet:
 * one is made from what is known of them. `was`: what the changed texts said when the person began (cards.ts editCard).
 * False: no room on this device, so it is in memory only.
 */
export const editContact = (
  ids: string[],
  who: Ident & { name: string },
  change: Partial<Card>,
  was?: Partial<Card>,
): boolean =>
  edit((b, put) => {
    const id = ids.find((x) => b.recs[x]?.v) ?? findCard(b.recs, who) ?? cardId(who);
    put(
      id,
      (c) => editCard(c ?? withFrom(blankCard(who, who.name), { src: 'note', acct: '' }), change, c ? was : {}),
      change.name === undefined ? { named: false } : {},
    );
    // What was kept of them stays until the person has answered (answerAway).
  }, 'person');

/** Contacts one of our apps asked to save, and the person said yes to (appBook.ts). */
const takeSaves = () =>
  (taken = takeSaved(
    mine.map((a) => a.key),
    (all, salt) => edit((b, put) => all.forEach((s) => fileSaved(b, put, s, salt)), 'person'),
  ).catch((e) => console.warn('[address book] saved contacts still waiting', e)));
let taken: Promise<unknown> = Promise.resolve();
/** Fills what is empty, or adds somebody new. Never a change to what is there, and nothing about trust or stamps. */
const fileSaved = (b: Book, put: PutCard, s: Saved, salt: string) => {
  const have = Object.values(b.recs).flatMap((r) => (r.v ? [{ ...r.v, id: r.id }] : []));
  const to = s.to ? have.find((c) => appId(salt, c.id) === s.to) : undefined;
  // It was to be added to somebody who has gone since, and there is nothing to add.
  if (s.to && !to && !Object.keys(s.fields).length) return;
  const plan = planSave(have, s.fields, to);
  const note = { src: 'note' as const, acct: '' };
  if (plan.to) return put(plan.to.id, (c) => ({ ...(isListed(c!) ? c! : withFrom(c!, note)), ...plan.fields }));
  const { handle, paymail, email = '', phone = '' } = plan.fields;
  const id = handle || paymail ? cardId({ handle, paymail }) : plainCardId({ name: s.name, email, phone });
  put(id, (c) => c ?? withFrom({ ...blankCard({ handle, paymail }, s.name), email, phone }, note));
};
if (typeof window !== 'undefined')
  (
    globalThis as { chrome?: { storage?: { onChanged?: { addListener(f: (c: object, area: string) => void): void } } } }
  ).chrome?.storage?.onChanged?.addListener((c, area) => {
    if (area === 'local' && APP_SAVES in c && book()) void takeSaves();
  });

/**
 * Names that now belong to another key (contacts.ts provenLabel: "label|key") leave the card they were on. A bChat
 * contact goes on under that name, on a card of its own; otherwise the old name is kept in the notes.
 */
export const splitNames = (moved: ReadonlySet<string>) => {
  const b0 = load();
  if (!b0 || !moved.size) return;
  const has = (c: Card, label: string | null) => !!label && moved.has(`${label.toLowerCase()}|${c.identityKey}`);
  const hit = Object.values(b0.recs).filter(
    (r) => r.v && (has(r.v, r.v.handle && `$${r.v.handle}`) || has(r.v, r.v.paymail)),
  );
  if (!hit.length) return;
  edit(
    (b, put) => {
      for (const { id } of hit) {
        const c = b.recs[id].v!;
        const handle = has(c, c.handle && `$${c.handle}`) ? c.handle : null;
        const paymail = has(c, c.paymail) ? c.paymail : null;
        const theirs = handle ? c.from.filter((f) => f.src === 'bchat') : [];
        const was = [handle && !theirs.length ? `$${handle}` : '', paymail ?? ''].filter(
          (n) => n && !c.name.toLowerCase().includes(n) && !c.notes.includes(n),
        );
        put(id, () => ({
          ...c,
          handle: handle ? null : c.handle,
          paymail: paymail ? null : c.paymail,
          from: c.from.filter((f) => !theirs.includes(f)),
          notes: [c.notes, ...was.map((n) => `Used to be ${n}`)].filter(Boolean).join('\n'),
        }));
        if (theirs.length) for (const f of theirs) meet(b.recs, put, { handle }, f, { name: `$${handle}` });
      }
    },
    // The line in the notes stands beside what a person wrote there, here or on another device. Never instead of it.
    'older',
    { again: true },
  );
};

/**
 * One person's cards became one: a key, paymail or $name they share was proven. Only cards that are there: what is left
 * of somebody removed, but still blocked, holds no text.
 */
export const joinPeople = (groups: string[][]) => {
  const b0 = load();
  const todo = groups.map((g) => g.filter((id) => isHere(b0?.recs[id]))).filter((g) => g.length > 1);
  if (!todo.length) return;
  edit((b) => {
    const how: Stamp = { by: 'wallet', now: Date.now(), dev: thisDevice() };
    for (const g of todo) {
      const keep = keeperOf(g);
      for (const id of g)
        if (id !== keep) {
          b.recs[keep] = joinRecs(b.recs[keep], b.recs[id], how);
          b.recs[id] = removeRec(b.recs[id], how, keep);
        }
    }
  }, 'wallet');
};

/* ── For the backup (walletBackup/bookLink.ts) ───────────────────────────────────────── */

/** This device, as it is named in the cards' dates. */
export const bookDevice = () => thisDevice();
/** The person's own book, also while an agent account or a pot is open. Null: not opened on this device yet. */
const personBook = (): { b: Book; open: boolean; accounts: string[] } | null => {
  const last = json(OWNER) as LastOwner | null;
  if (!last?.key) return null;
  const open = !apart && owner === last.key;
  return { b: open ? load()! : read(last.key), open, accounts: [last.key, ...strings(last.accounts)] };
};
const changePerson = (fn: (b: Book) => void) => {
  const p = personBook();
  if (!p) return;
  if (p.open) return void edit(fn, 'wallet');
  // Closed: only stored. The book that is open is somebody else's.
  fn(p.b);
  const { owner: key, ...rest } = p.b;
  localStorage.setItem(bookKey(key), JSON.stringify({ v: 1, ...rest }));
};
/** Every record of the person `key` is an account of, removals too. Null: that book isn't open yet, or is another's. */
export const personRecs = (key: string): Recs | null => {
  const p = personBook();
  if (!p || !p.accounts.includes(key.toLowerCase())) return null;
  return p.b.recs;
};
/** Cards from the person's other devices, merged with what is here (edits.ts). Whoever goes because of it is told about. */
export const takeRecs = (key: string, recs: Recs): void => {
  if (!personRecs(key)) throw new Error('The address book is not open');
  const came = recsOf(recs);
  changePerson((b) => {
    const was = b.recs;
    b.recs = sweepMoved(mergeRecs(was, came), { by: 'wallet', now: Date.now(), dev: thisDevice() });
    const inLists = (id: string | null) => !!id && !!b.recs[id].v && isListed(b.recs[id].v!);
    for (const { id } of Object.values(came)) {
      const before = was[id]?.v;
      if (inLists(id)) {
        // There after all. What only this device had is still an edit nobody replaced.
        const rec = before ? undefined : b.gone[id]?.rec;
        if (rec) b.recs[id] = mergeRec(rec, b.recs[id]);
        // Removed and added again there, without a text of this device's that they had never seen.
        if (before && lostUnseen(was[id], b.recs[id])) {
          keepGone(b, id, before, was[id]);
          b.away = [...new Set([...b.away, id])];
        } else settleGone(b, id);
      } else if (
        before &&
        (hasFrom(before, 'friend') || hasFrom(before, 'note') || (isListed(before) && isPersonal(before))) &&
        // Joined into another card of theirs by the wallet: nobody went. Removed by the person: another card doesn't have this.
        (removedByPerson(b.recs[id]) || !inLists(findCard(b.recs, before)))
      ) {
        keepGone(b, id, before, was[id]);
        b.away = [...new Set([...b.away, id])];
      }
    }
    b.recs = dropOldRemovals(b.recs, Date.now());
  });
  // The follows came the same way, and the open account's own list hears of its people.
  takeFollows();
  takeList();
};

export type { Friend };
/** Test hook: as when the app starts. */
export const _closeBook = () => {
  device = '';
  owner = null;
  held = null;
  unwritten = false;
  mine = [];
  apart = false;
  bchatOpen = '';
  waiting = null;
  if (timer) clearTimeout(timer);
  timer = null;
};
/** Test hook: when the apps' copy is written and what they saved is filed. */
export const _appsSettled = async () => {
  for (let was; was !== shared || sharing; ) {
    was = shared;
    await taken;
    await new Promise<void>((go) => queueMicrotask(go));
    await shared;
  }
};
/** Test hook: the whole book. */
export const _book = () => load();
