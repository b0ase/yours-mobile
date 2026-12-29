/**
 * The address book's cards and records: one book per person, seen from every account. Pure: no storage, no network.
 *
 * Two cards are the same person only when a proven key, paymail or $name is equal, never by display name. The newest
 * edit of a card wins, and a removal is an edit too, so an old removal never takes away a newer card.
 */

/** Where a card came from. `acct`: the identity key of the account whose list it is in ('' = this device's own). */
export type Src = 'friend' | 'bchat' | 'follow' | 'note' | 'mail' | 'recent';
export type From = { src: Src; acct: string };
/** In which accounts' mailboxes something holds: identity keys, or '*' for every one. */
export type Where = string[];
export const EVERYWHERE: Where = ['*'];
export const holds = (w: Where, acct: string) => w.includes('*') || w.includes(acct);
/** The same value, whatever order its fields are in: a card that was stored and read back may have them in another one. */
export const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  // A field that isn't there and one that is undefined are stored alike.
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].every((k) => sameValue(x[k], y[k]));
};
const both = (a: Where, b: Where): Where => (holds([...a, ...b], '*') ? EVERYWHERE : [...new Set([...a, ...b])]);

export interface Card {
  name: string;
  /** What the person calls them. */
  nick: string;
  handle: string | null;
  paymail: string | null;
  identityKey: string | null;
  address: string | null;
  phone: string;
  email: string;
  birthday: string;
  notes: string;
  /** A link. */
  avatar: string | null;
  favourite: boolean;
  /** Their mail goes to Quarantine. */
  blocked: Where;
  /** Links in their mail can be opened ("Trust sender"). They still need a stamp. */
  trusted: Where;
  /** Their mail needs no stamp. */
  writesFree: Where;
  from: From[];
}
/** One contact as it is kept and, later, backed up. v null: removed. */
export type Rec = { id: string; v: Card | null; at: number; dev: string };
export type Recs = Record<string, Rec>;

/** What says who somebody is. */
export type Ident = Partial<Pick<Card, 'identityKey' | 'handle' | 'paymail' | 'address'>>;

const KEY = /^0[23][0-9a-f]{64}$/;
const low = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
export const cleanIdent = (i: Ident): Required<Ident> => {
  const key = low(i.identityKey);
  return {
    identityKey: KEY.test(key) ? key : null,
    handle: low(i.handle).replace(/^\$/, '') || null,
    paymail: low(i.paymail) || null,
    // An address is case-sensitive.
    address: (i.address ?? '').trim() || null,
  };
};

export const blankCard = (i: Ident, name = ''): Card => {
  const c = cleanIdent(i);
  return {
    name: name.trim() || (c.handle ? `$${c.handle}` : (c.paymail ?? (c.identityKey ?? c.address ?? '').slice(0, 10))),
    nick: '',
    ...c,
    phone: '',
    email: '',
    birthday: '',
    notes: '',
    avatar: null,
    favourite: false,
    blocked: [],
    trusted: [],
    writesFree: [],
    from: [],
  };
};
/** The same person gets the same id on every device, so two devices never make two cards of one contact. */
export const cardId = (i: Ident): string => {
  const c = cleanIdent(i);
  if (c.identityKey) return `k:${c.identityKey}`;
  if (c.paymail) return `p:${c.paymail}`;
  if (c.handle) return `h:${c.handle}`;
  return `a:${c.address ?? ''}`;
};
/** Equal in something that is proven, and not known to be two different keys. */
export const samePerson = (a: Ident, b: Ident): boolean => {
  if (a.identityKey && b.identityKey) return a.identityKey === b.identityKey;
  return (['handle', 'paymail', 'address'] as const).some((k) => !!a[k] && a[k] === b[k]);
};
export const findCard = (recs: Recs, i: Ident): string | null => {
  const c = cleanIdent(i);
  const byId = recs[cardId(c)];
  if (byId?.v && samePerson(byId.v, c)) return byId.id;
  return Object.values(recs).find((r) => r.v && samePerson(r.v, c))?.id ?? null;
};

export const hasFrom = (c: Card, src: Src, acct?: string) =>
  c.from.some((f) => f.src === src && (acct === undefined || f.acct === acct));
export const withFrom = (c: Card, f: From): Card =>
  hasFrom(c, f.src, f.acct) ? c : { ...c, from: [...c.from, { src: f.src, acct: f.acct }] };
export const withoutFrom = (c: Card, src: Src, acct?: string): Card => ({
  ...c,
  from: c.from.filter((f) => !(f.src === src && (acct === undefined || f.acct === acct))),
});
/** The person wrote something about them. */
export const isPersonal = (c: Card) => !!(c.nick || c.phone || c.email || c.birthday || c.notes || c.favourite);
/** Blocked or trusted as a sender somewhere. */
export const isMarked = (c: Card) => c.blocked.length + c.trusted.length > 0;
/** In the contact lists: someone they have, not only a sender they blocked or somebody they once paid. */
export const isListed = (c: Card) => c.from.some((f) => f.src !== 'mail' && f.src !== 'recent');

const joinText = (a: string, b: string) => (!b || a.includes(b) ? a : a ? `${a}\n${b}` : b);
/**
 * What the person changed on a card, put on the card as it is now. `was`: what those fields said when they began. A
 * field that was changed elsewhere meanwhile keeps both texts: theirs where they typed it, the other in the notes.
 */
export const editCard = (now: Card, change: Partial<Card>, was: Partial<Card> = {}): Card => {
  const out = { ...now, ...change };
  const texts = ['nick', 'phone', 'email', 'notes'] as const;
  const other = texts.filter((k) => change[k] !== undefined && was[k] !== undefined && now[k] !== was[k]);
  for (const k of other) {
    if (!now[k] || now[k] === out[k]) continue;
    // Something added at the end elsewhere: only that part is new.
    const added = k === 'notes' && was.notes && now.notes.startsWith(was.notes);
    out.notes = joinText(out.notes, added ? now.notes.slice(was.notes!.length).trim() : now[k]);
  }
  return out;
};
/** Their name, unless the card has none and is called after its key or address. */
export const ownName = (c: Card): string | undefined =>
  c.name && c.name !== (c.identityKey ?? c.address ?? '').slice(0, 10) ? c.name : undefined;
/** Every field this version knows. */
const KNOWN: ReadonlySet<string> = new Set(Object.keys(blankCard({})));
/** Most characters of fields this version doesn't know, on one card. */
export const UNKNOWN_MAX = 20_000;
/**
 * What a newer wallet put on a card and this one doesn't know: kept as it is, so an older phone never strips it for
 * everyone. Never shown, shared or acted on. Over the limit the shortest stay: the same ones on every device.
 */
export const unknownFields = (v: object): Record<string, unknown> => {
  let left = UNKNOWN_MAX;
  const fields = Object.entries(v).flatMap(([k, x]) => {
    const size = KNOWN.has(k) || k === '__proto__' ? undefined : JSON.stringify(x)?.length;
    return size === undefined ? [] : [{ k, x, size: size + k.length }];
  });
  fields.sort((a, b) => a.size - b.size || (a.k < b.k ? -1 : 1));
  return Object.fromEntries(fields.filter((f) => (left -= f.size) >= 0).map((f) => [f.k, f.x]));
};
/** Two cards of one person as one: nothing either of them says is dropped. `a` wins where only one can stand. */
export const joinCards = (a: Card, b: Card): Card => ({
  ...unknownFields({ ...b, ...a }),
  // A card without a name of its own is called after its key or handle.
  name: !a.name || a.name === blankCard(a).name ? b.name || a.name : a.name,
  nick: a.nick || b.nick,
  handle: a.handle ?? b.handle,
  paymail: a.paymail ?? b.paymail,
  identityKey: a.identityKey ?? b.identityKey,
  address: a.address ?? b.address,
  phone: a.phone || b.phone,
  email: a.email || b.email,
  birthday: a.birthday || b.birthday,
  notes: [
    b.nick && a.nick && b.nick !== a.nick ? b.nick : '',
    b.phone && a.phone && b.phone !== a.phone ? b.phone : '',
    b.email && a.email && b.email !== a.email ? b.email : '',
    b.notes,
  ].reduce(joinText, a.notes),
  avatar: a.avatar ?? b.avatar,
  favourite: a.favourite || b.favourite,
  blocked: both(a.blocked, b.blocked),
  trusted: both(a.trusted, b.trusted),
  writesFree: both(a.writesFree, b.writesFree),
  from: b.from.reduce(withFrom, a).from,
});
/** Which of a person's cards the others go into: the same choice on every device. */
export const keeperOf = (ids: string[]): string => {
  const rank = (id: string) => ['k:', 'p:', 'h:', 'a:', 'n:'].indexOf(id.slice(0, 2));
  return [...ids].sort((x, y) => rank(x) - rank(y) || (x < y ? -1 : 1))[0];
};

/** A removal is remembered this long, so an older copy of the card doesn't bring it back. */
export const REMOVED_KEPT_MS = 180 * 24 * 60 * 60 * 1000;
export const dropOldRemovals = (recs: Recs, now: number): Recs =>
  Object.fromEntries(Object.entries(recs).filter(([, r]) => r.v || now - r.at < REMOVED_KEPT_MS));

/** One text for one card, whatever order its fields are in. */
const textOf = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );
/** The same edit, but one says more (an older wallet once dropped a field): that one, and the same one on every device. */
const fuller = (a: Rec, b: Rec): Rec => {
  const [x, y] = [textOf(a.v), textOf(b.v)];
  return y.length > x.length || (y.length === x.length && y > x) ? b : a;
};
/** The later edit of one card; at the same moment, the same one on every device. */
export const laterRec = (a: Rec | undefined, b: Rec): Rec => {
  if (!a || b.at > a.at || (b.at === a.at && b.dev > a.dev)) return b;
  return a.at === b.at && a.dev === b.dev ? fuller(a, b) : a;
};
export const mergeRecs = (a: Recs, b: Recs): Recs => {
  const out = { ...a };
  for (const r of Object.values(b)) out[r.id] = laterRec(out[r.id], r);
  return out;
};

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const where = (v: unknown): Where => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const cleanFrom = (v: unknown): From[] =>
  Array.isArray(v)
    ? v.flatMap((f: From) => (f && typeof f.src === 'string' && typeof f.acct === 'string' ? [f] : []))
    : [];
/** A record as stored, or null when it isn't one. */
export const cleanRec = (id: string, r: unknown): Rec | null => {
  const x = r as Rec | null;
  if (!x || typeof x !== 'object' || !Number.isFinite(x.at)) return null;
  const v = x.v as Partial<Card> | null;
  if (typeof v !== 'object') return null;
  return {
    id,
    at: x.at,
    dev: text(x.dev, 40),
    v: v && {
      ...unknownFields(v),
      ...cleanIdent(v),
      name: text(v.name, 200),
      nick: text(v.nick, 80),
      phone: text(v.phone, 40),
      email: text(v.email, 254),
      birthday: text(v.birthday, 40),
      notes: text(v.notes, 20_000),
      avatar: typeof v.avatar === 'string' ? v.avatar : null,
      favourite: v.favourite === true,
      blocked: where(v.blocked),
      trusted: where(v.trusted),
      writesFree: where(v.writesFree),
      from: cleanFrom(v.from),
    },
  };
};

/* ── Whose book ──────────────────────────────────────────────────────────────────────── */

export type Acct = { key: string; address: string };
export type LastOwner = { key: string; accounts: string[] };
/**
 * The account everything belongs to: the main account of account syncing when that is on; otherwise the first one made
 * on this device (kept while it is there). `accounts` leaves out agent accounts and pots.
 */
export const ownerOf = (accounts: Acct[], syncMain: string | null, last: LastOwner | null): string | null =>
  accounts.find((a) => a.address === syncMain)?.key ??
  accounts.find((a) => a.key === last?.key)?.key ??
  accounts[0]?.key ??
  null;
/** The owner changed. The same person's wallet (an account stayed): the book moves. Another wallet: it never does. */
export const movesFrom = (accounts: Acct[], owner: string, last: LastOwner | null): string | null =>
  last && last.key !== owner && accounts.some((a) => last.accounts.includes(a.key)) ? last.key : null;
