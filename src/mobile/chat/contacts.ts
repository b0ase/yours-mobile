import { hasFrom, joinCards, type Card } from '../book/cards';
import { dmPeer, isDirectRoom, normHandle, roomActivity, type ChatRoom } from './messages';

/**
 * DMs + Contacts (owner: "private messages and friends and contact lists are all the same
 * thing"). One person = one Contact, merged from every source we can read; a DM is bit-sign's
 * 1:1 room (POST /api/bitsign/rooms/direct — find-or-create, membership exactly the two of us).
 *
 * ⚠ ACCOUNT TRANSFER HOOK (numbered-accounts spec): DMs and any E2E keys are DELETED when an
 * account is transferred, after offering an export. The hook belongs here: whatever performs the
 * transfer must (1) offer an export of `dmRooms(rooms)` conversations, (2) leave/delete those
 * rooms server-side and (3) clear the local DM/contacts caches (`bwallet.bchat.*`,
 * `bwallet.calls.friends.*`). No transfer logic exists yet; nothing here does it.
 */

export type ContactSource = 'bchat' | 'friend' | 'follow' | 'twetch' | 'handcash';

export const SOURCE_LABEL: Record<ContactSource, string> = {
  bchat: 'bChat',
  friend: 'Friend',
  follow: 'Following',
  twetch: 'Twetch',
  handcash: 'HandCash',
};

export interface Contact {
  id: string;
  name: string;
  /** bChat (bit-sign) handle, bare + lowercased — what a DM needs. */
  handle: string | null;
  paymail: string | null;
  /** Identity public key (hex) — what a call needs. */
  identityKey: string | null;
  /** A BSV address (from a Feed follow) — payable, nothing else. */
  address: string | null;
  avatar: string | null;
  /** bit-sign contact row id (for removal). */
  bchatId: string | null;
  sources: ContactSource[];
  /** A $name or paymail on their card that is not known to be theirs right now: shown, never paid or written to. */
  unconfirmed?: string;
  /** Every name and paymail that came with them, proven or not. Only for telling who is blocked (notBlocked). */
  names?: string[];
  /** Their cards in the address book (book/store.ts), and what is on them. */
  cards?: string[];
  mine?: Card;
}
/** A card with its id, as the address book gives it. */
export type BookEntry = Card & { id: string };

/** GET /api/bitsign/me/contacts row. */
export interface BchatContact {
  id: string;
  handle: string | null;
  email: string | null;
  name: string | null;
}
export interface FriendLike {
  key: string;
  name: string;
  avatar: string | null;
  /** Their card in the address book. */
  entry?: BookEntry;
}
export interface FollowLike {
  bapId: string | null;
  address: string;
  name: string;
}

/** `$x`, `x@bwallet.space` (the bChat handle IS the paymail name) → `x`. */
export const handleFromLabel = (label: string | null | undefined): string | null => {
  const s = (label || '').trim().toLowerCase();
  const h = s.match(/^\$([a-z0-9_.-]{1,50})$/);
  if (h) return h[1];
  const p = s.match(/^([a-z0-9_.-]{1,64})@(?:bwalletx\.com|bwallet\.space)$/);
  return p ? p[1] : null;
};

export const paymailOf = (label: string | null | undefined): string | null => {
  const s = (label || '').trim().toLowerCase();
  return /^[a-z0-9._+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null;
};

/**
 * A friend's label proven for its key: resolving `label` (pki / binding) gave exactly `key` (useProvenLabels).
 * Only then does a friend's "$alice" / "alice@…" become its handle or paymail (b-Aware row 351).
 */
export const provenLabel = (label: string, key: string): string => `${label.trim().toLowerCase()}|${key.toLowerCase()}`;

/** A label that reads like a $handle or a paymail: shown with "(not verified)" unless it was proven. */
export const looksLikeName = (label: string | null | undefined): boolean =>
  handleFromLabel(label) !== null || paymailOf(label) !== null;

/** Everything that may name a friend: their label, and the $name and paymail on their card. */
export const labelsOf = (f: FriendLike): string[] => [
  f.name,
  ...(f.entry?.handle ? [`$${f.entry.handle}`] : []),
  ...(f.entry?.paymail ? [f.entry.paymail] : []),
];

/**
 * The friends whose "$name" / paymail label resolves (via `keyOf`, the Calls resolver) to that friend's own key.
 * A failure or another key leaves the label unproven.
 */
export const proveLabels = async (
  friends: readonly FriendLike[],
  keyOf: (label: string) => Promise<string>,
  /** Labels that now belong to another key are added here. */
  moved: Set<string> = new Set(),
): Promise<Set<string>> => {
  const out = new Set<string>();
  await Promise.all(
    friends
      .flatMap((f) => [...new Set(labelsOf(f))].filter(looksLikeName).map((label) => ({ label, key: f.key })))
      .map(async ({ label, key }) => {
        try {
          const now = (await keyOf(label.trim())).toLowerCase();
          if (now) (now === key.toLowerCase() ? out : moved).add(provenLabel(label, key));
        } catch {
          /* unproven */
        }
      }),
  );
  return out;
};

export const UNVERIFIED_SUFFIX = ' (not verified)';
const unproven = (label: string) => (looksLikeName(label) ? `${label.trim()}${UNVERIFIED_SUFFIX}` : label.trim());

const blank = (id: string, name: string): Contact => ({
  id,
  name,
  handle: null,
  paymail: null,
  identityKey: null,
  address: null,
  avatar: null,
  bchatId: null,
  sources: [],
});

const cardSources = (e: Card): ContactSource[] => {
  const s = (['friend', 'bchat', 'follow'] as const).filter((x) => hasFrom(e, x));
  return s.length ? s : ['friend'];
};

/**
 * Merge every source into one list. Two entries are the same person when they share a bChat
 * handle, an identity key, a paymail or an address, and are not known to have two different keys.
 * Named sources beat derived names; sorted by name.
 */
export const mergeContacts = (
  bchat: BchatContact[],
  friends: FriendLike[],
  follows: FollowLike[],
  me?: string | null,
  proven: ReadonlySet<string> = new Set(),
  /** Cards of people whose key isn't known: a bChat contact, a follow, someone a note was written about. */
  others: BookEntry[] = [],
): Contact[] => {
  const out: Contact[] = [];
  const find = (c: Partial<Contact>) =>
    out.find((x) =>
      c.identityKey && x.identityKey
        ? x.identityKey === c.identityKey
        : (!!c.handle && x.handle === c.handle) ||
          (!!c.paymail && x.paymail === c.paymail) ||
          (!!c.address && x.address === c.address),
    );
  const add = (
    from: ContactSource[],
    c: Partial<Contact> & { name: string },
    entry?: BookEntry,
    /** What to recognise them by, when that is more than may be paid or written to. */
    by: Partial<Contact> = c,
  ) => {
    if (me && by.handle && by.handle === normHandle(me)) return;
    let x = find(by);
    if (!x) {
      const id = by.handle ? `h:${by.handle}` : by.identityKey ? `k:${by.identityKey}` : '';
      const other = by.address ? `a:${by.address}` : by.paymail ? `p:${by.paymail}` : (entry?.id ?? 'p:');
      x = blank(id || other, c.name);
      out.push(x);
    }
    x.handle ??= c.handle ?? null;
    x.paymail ??= c.paymail ?? null;
    x.identityKey ??= c.identityKey ?? null;
    x.address ??= c.address ?? null;
    x.avatar ??= c.avatar ?? null;
    x.bchatId ??= c.bchatId ?? null;
    if (c.unconfirmed && !x.handle && !x.paymail) x.unconfirmed ??= c.unconfirmed;
    if (!x.name || /^\$/.test(x.name)) x.name = c.name || x.name;
    for (const s of from) if (!x.sources.includes(s)) x.sources.push(s);
    const said = [
      c.name,
      c.handle && `$${c.handle}`,
      c.paymail,
      c.unconfirmed,
      by.handle && `$${by.handle}`,
      by.paymail,
      entry?.name,
      entry?.handle && `$${entry.handle}`,
      entry?.paymail,
    ].filter((s): s is string => !!s && looksLikeName(s.replace(UNVERIFIED_SUFFIX, '')));
    if (said.length)
      x.names = [...new Set([...(x.names ?? []), ...said.map((s) => s.replace(UNVERIFIED_SUFFIX, '').toLowerCase())])];
    if (entry) {
      x.cards = [...(x.cards ?? []), entry.id];
      x.mine = x.mine ? joinCards(x.mine, entry) : entry;
    }
  };
  for (const b of bchat) {
    const handle = b.handle ? normHandle(b.handle) : null;
    if (!handle) continue; // email-only rows can't be messaged from the wallet
    add(['bchat'], { handle, name: b.name?.trim() || `$${handle}`, bchatId: b.id });
  }
  // A friend's or follow's name is what someone typed or chose for themselves. It only becomes a handle or paymail
  // (which joins it to that person and pays them) when resolving it gave this friend's key (b-Aware row 351).
  for (const f of friends) {
    const key = f.key.toLowerCase();
    const ok = proven.has(provenLabel(f.name, key));
    const e = f.entry;
    const names = labelsOf(f).filter((l) => proven.has(provenLabel(l, key)));
    const first = (of: (l: string) => string | null) => names.map(of).find((x) => x) ?? null;
    add(
      e ? cardSources(e) : ['friend'],
      {
        identityKey: key,
        // ⚠ Only what is proven for this key right now. A name on the card may have moved to somebody else since.
        handle: first(handleFromLabel),
        paymail: first(paymailOf),
        unconfirmed: names.length ? undefined : labelsOf(f).slice(1)[0],
        address: e?.address ?? null,
        name: (ok ? f.name.trim() : unproven(f.name)) || key.slice(0, 10),
        avatar: f.avatar,
      },
      e,
    );
  }
  for (const e of others)
    add(
      cardSources(e),
      {
        // With no key there is nothing to prove a name against: only bChat's own list says a handle is a contact's.
        handle: hasFrom(e, 'bchat') ? e.handle : null,
        address: e.address,
        name: hasFrom(e, 'bchat') ? e.name : unproven(e.name),
        avatar: e.avatar,
        unconfirmed: e.paymail ?? (e.handle ? `$${e.handle}` : undefined),
      },
      e,
      e,
    );
  // A Feed follow is only an address and a self-chosen name: never a handle.
  for (const f of follows) {
    if (!f.address) continue;
    add(['follow'], {
      address: f.address,
      handle: null,
      name: unproven(f.name) || f.address.slice(0, 10),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

/** The same person in a newer list, also when their cards were joined or a name of theirs was proven; else as they were. */
export const sameContact = (list: Contact[], c: Contact): Contact =>
  list.find((x) => x.cards?.some((id) => c.cards?.includes(id))) ??
  list.find((x) => (c.identityKey && x.identityKey ? x.identityKey === c.identityKey : x.id === c.id)) ??
  c;

export const contactLine = (c: Contact) =>
  c.handle
    ? `$${c.handle}`
    : c.paymail
      ? c.paymail
      : c.unconfirmed
        ? `${c.unconfirmed}${UNVERIFIED_SUFFIX}`
        : c.identityKey
          ? `${c.identityKey.slice(0, 10)}…`
          : (c.address ?? '');

export const canMessage = (c: Contact) => !!c.handle;
export const canCall = (c: Contact) => !!c.identityKey;
/**
 * Where Pay sends: a paymail or address we were actually given. Never derived from a bChat
 * handle — `$alice` on bChat need not own alice@bwallet.space, and money must not guess.
 */
export const payTarget = (c: Contact): string | null => c.paymail ?? c.address;

export const filterContacts = (list: Contact[], query: string) => {
  const q = query.trim().toLowerCase().replace(/^\$/, '');
  if (!q) return list;
  // A name of ours in full also finds the contact whose handle it is.
  const full = handleFromLabel(query);
  return list.filter(
    (c) =>
      (!!full && c.handle === full) ||
      [c.name, c.handle, c.paymail, c.address].some((v) => (v || '').toLowerCase().includes(q)),
  );
};

// ── DMs ──

/** 1:1 rooms, newest first. Prefers bit-sign's `list_kind` ('message'); older servers: the name. */
export const dmRooms = (rooms: ChatRoom[]): ChatRoom[] =>
  rooms
    .filter((r) => {
      if (r.metadata && (r.metadata as { tokenGate?: unknown }).tokenGate) return false;
      if (r.list_kind) return r.list_kind === 'message' && (r.party_count ?? 2) <= 2;
      return isDirectRoom(r);
    })
    .sort((a, b) => roomActivity(b) - roomActivity(a));

/** b's handle: your own 1:1 with b is pinned at the top of DMs (bit-sign lib/b-direct-rules.ts). */
export const B_HANDLE = 'b';

/** The viewer's 1:1 with b among their DM rooms ("$me ↔ $b"), or null when it hasn't been opened yet. */
export const bDirectOf = (rooms: ChatRoom[], me: string): ChatRoom | null =>
  rooms.find((r) => (dmPeer(r, me) || '').toLowerCase() === B_HANDLE) ?? null;

/** What was typed, as a bChat handle when it is a name of ours in full ("$alice", "alice@bwalletx.com"). */
const searchName = (query: string) => handleFromLabel(query) ?? query.trim().toLowerCase().replace(/^\$/, '');

/** DMs whose person matches: their handle, or the name or paymail the address book has for them. */
export const findDms = (dms: ChatRoom[], query: string, me: string, people: Contact[]): ChatRoom[] => {
  const q = searchName(query);
  if (!q) return dms;
  const known = new Map(people.filter((c) => c.handle).map((c) => [c.handle!, c]));
  return dms.filter((r) => {
    const peer = dmPeer(r, me)?.toLowerCase() ?? '';
    const c = known.get(peer);
    return [peer, c?.name, c?.paymail].some((v) => (v || '').toLowerCase().includes(q));
  });
};

/** Every name of ours that came with somebody, confirmed or not. */
const handlesOf = (c: Contact): string[] => {
  const handles = [c.handle, c.mine?.handle].map((h) => h && normHandle(h));
  const labels = [c.name, c.paymail, c.unconfirmed, c.mine?.name, c.mine?.nick, c.mine?.paymail, ...(c.names ?? [])];
  return [...handles, ...labels.map((l) => handleFromLabel(l?.replace(UNVERIFIED_SUFFIX, '')))].filter(
    (h): h is string => !!h,
  );
};

/** What is blocked: a name of ours (ugc/ugc.ts), and an identity key (calls/blockedCallers.ts). */
export type BlockedBy = { name: (handle: string) => boolean; key: (identityKey: string) => boolean };

/**
 * Is this somebody I blocked? By every name, paymail and key that came with them. One that isn't confirmed counts too:
 * hiding somebody who only says they are the blocked person costs nothing, offering to ring the blocked person does.
 */
export const isBlockedContact = (c: Contact, blocked: BlockedBy): boolean => {
  const { own, claimed } = blockedBy(c, blocked);
  return own.name !== null || own.key !== null || claimed.length > 0;
};

/** Without the people I blocked. */
export const notBlocked = (list: Contact[], blocked: BlockedBy): Contact[] =>
  list.filter((c) => !isBlockedContact(c, blocked));

/** A block that may be somebody else's: a name of ours or a key that only came with a contact. */
export type Claim = { name: string } | { key: string };
export const claimLabel = (c: Claim) => ('name' in c ? `$${c.name}` : `${c.key.slice(0, 10)}…`);

/**
 * What somebody is blocked by. `own`: their confirmed handle and key, which Unblock takes off. `claimed`: what only came
 * with them. ⚠ Somebody else may be the one who was blocked by it, so it is never taken off without asking.
 */
export const blockedBy = (
  c: Contact,
  blocked: BlockedBy,
): { own: { name: string | null; key: string | null }; claimed: Claim[] } => {
  const handle = c.handle && normHandle(c.handle);
  const names = [...new Set(handlesOf(c))].filter((h) => blocked.name(h));
  const key = c.identityKey && blocked.key(c.identityKey) ? c.identityKey : null;
  const onCard = c.mine?.identityKey;
  const claimed: Claim[] = names.filter((h) => h !== handle).map((name) => ({ name }));
  if (onCard && onCard.toLowerCase() !== c.identityKey?.toLowerCase() && blocked.key(onCard))
    claimed.push({ key: onCard });
  return { own: { name: names.find((h) => h === handle) ?? null, key }, claimed };
};

/** A full $name or name@bwalletx.com typed in the search, when nobody already listed is exactly that person. */
export const typedPerson = (query: string, me: string | null, dms: ChatRoom[], people: Contact[]): string | null => {
  const h = handleFromLabel(query);
  if (!h || h === normHandle(me || '')) return null;
  if (dms.some((r) => dmPeer(r, me || '')?.toLowerCase() === h) || people.some((c) => c.handle === h)) return null;
  return h;
};

export const unreadTotal = (rooms: ChatRoom[]) => rooms.reduce((n, r) => n + (r.unread ?? 0), 0);

export type DmTarget = { kind: 'handle'; handle: string } | { kind: 'invalid'; reason: string };

/**
 * "New message to…": `$name`, `name`, or `name@bwallet.space` → a bChat handle. Other
 * paymails (HandCash, RelayX…) and OpNS names resolve to an identity key, and bit-sign has no
 * key → handle lookup yet, so those are refused with a clear reason.
 */
export const parseDmTarget = (raw: string): DmTarget => {
  const s = raw.trim().toLowerCase();
  if (!s) return { kind: 'invalid', reason: 'Type a $handle or name@bwalletx.com' };
  const h = handleFromLabel(s) ?? (/^[a-z0-9_.-]{1,50}$/.test(s) ? s : null);
  if (h) return { kind: 'handle', handle: h };
  if (s.includes('@')) return { kind: 'invalid', reason: 'Only bWallet / bChat names can be messaged for now' };
  return { kind: 'invalid', reason: 'Not a handle' };
};
