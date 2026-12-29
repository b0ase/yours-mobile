/**
 * What our own apps may see of the address book, kept in chrome.storage.local where the background can read it (it has
 * no localStorage), for getContacts and saveContact (services/contactsRead.ts). The wallet page writes it whenever the
 * book changes (store.ts); the background adds which names it has checked.
 *
 * Only what the apps are given is in here, and the identity key a name is checked against. Never notes, birthdays,
 * addresses, who is blocked, trusted or writes free, nor which account a card came from. Anybody blocked in any mailbox
 * is left out.
 */
import { Hash, Utils } from '@bsv/sdk';
import { CONTACT_FIELDS, CONTACTS_MAX, type ContactFields, type ContactToSave } from '../../services/contactsAction';
import { handleFromLabel, looksLikeName, paymailOf, provenLabel } from '../chat/contacts';
import { hasFrom, isListed, sameValue, type Card, type Recs } from './cards';

type Shared = Pick<Card, 'name' | 'handle' | 'paymail' | 'identityKey' | 'email' | 'phone' | 'favourite'> & {
  avatar: string | null;
  /** bChat's own list says the handle is theirs. */
  bchat?: true;
  /** Names this wallet knows by another key: never taken as theirs here. */
  hold?: string[];
};
interface Entry {
  c: Shared;
  /** The names on it that are theirs, as last told. */
  ok: string[];
  updated: number;
}
export interface AppBook {
  v: 1;
  owner: string;
  /** Makes the ids the apps get: a card's own id can be an address or a key. */
  salt: string;
  /** An older `since` than this starts again from the beginning. */
  start: number;
  /** The latest `updated` given out: each change gets a later one. */
  last: number;
  /** The accounts whose contacts these are. */
  accounts: string[];
  cards: Record<string, Entry>;
  gone: Record<string, number>;
  /** "label|key" → whether the name was that key's, and when it was looked up. */
  proofs: Record<string, { ok: boolean; at: number }>;
}

/** A checked name counts this long. */
export const PROOF_KEPT_MS = 24 * 60 * 60 * 1000;
/** …and is looked up again after this. */
export const PROOF_AGAIN_MS = 12 * 60 * 60 * 1000;
const GONE_MAX = 5000;

export type StorageArea = {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (v: Record<string, unknown>) => Promise<unknown>;
};
export const localArea = (): StorageArea | null =>
  (globalThis as { chrome?: { storage?: { local?: StorageArea } } }).chrome?.storage?.local ?? null;

/** One change at a time to a stored value, whichever page or worker makes it. */
const turns = new Map<string, Promise<unknown>>();
export const inTurn = <T>(key: string, job: () => Promise<T>): Promise<T> => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const run = () => (locks?.request ? (locks.request(key, job) as Promise<T>) : job());
  const p = (turns.get(key) ?? Promise.resolve()).then(run, run);
  turns.set(
    key,
    p.catch(() => undefined),
  );
  return p;
};

export const APP_BOOK = 'bwallet.book.apps';
const load = async (area: StorageArea): Promise<AppBook | null> => {
  const v = (await area.get(APP_BOOK))?.[APP_BOOK] as AppBook | undefined;
  return v?.v === 1 && v.cards && v.gone && v.proofs && Array.isArray(v.accounts) ? v : null;
};
/** The stored book after `fn`; written only when `fn` changed it. */
const change = (area: StorageArea, fn: (m: AppBook | null) => AppBook | null): Promise<AppBook | null> =>
  inTurn(APP_BOOK, async () => {
    const was = await load(area);
    const next = fn(was);
    if (next && !sameValue(next, was)) await area.set({ [APP_BOOK]: next });
    return next;
  });

const hex = (bytes: number[]) => Utils.toHex(bytes);
const ids = new Map<string, string>();
/** The id an app gets for a card: the same each time on this device, and it says nothing about them. */
export const appId = (salt: string, id: string): string => {
  const k = `${salt}|${id}`;
  let v = ids.get(k);
  if (!v) {
    if (ids.size > 20_000) ids.clear();
    v = hex(Hash.sha256(k, 'utf8')).slice(0, 24);
    ids.set(k, v);
  }
  return v;
};
/** The id of a card with nothing that says who it is: only a name, an email or a phone number. */
export const plainCardId = (c: ContactToSave): string =>
  `n:${hex(Hash.sha256([c.name, c.email ?? '', c.phone ?? ''].join('\n').toLowerCase(), 'utf8')).slice(0, 32)}`;

const names = (c: Pick<Shared, 'name' | 'handle' | 'paymail'>): string[] => [
  ...new Set([c.name, ...(c.handle ? [`$${c.handle}`] : []), ...(c.paymail ? [c.paymail] : [])].filter(looksLikeName)),
];
const share = (c: Card, known: (alias: string) => string | undefined): Shared => {
  const hold = c.identityKey
    ? names(c).filter((l) => {
        const key = known(l.trim().toLowerCase().replace(/^\$/, '').split('@')[0]);
        return !!key && key.toLowerCase() !== c.identityKey;
      })
    : [];
  return {
    name: c.name.slice(0, 200),
    handle: c.handle,
    paymail: c.paymail,
    identityKey: c.identityKey,
    email: c.email,
    phone: c.phone,
    favourite: c.favourite,
    avatar: c.avatar && c.avatar.length <= 500 && /^https:\/\//i.test(c.avatar) ? c.avatar : null,
    ...(c.handle && hasFrom(c, 'bchat') ? { bchat: true as const } : {}),
    ...(hold.length ? { hold } : {}),
  };
};
const theirs = (c: Shared, proofs: AppBook['proofs'], now: number): string[] =>
  !c.identityKey
    ? []
    : names(c).filter((l) => {
        const p = proofs[provenLabel(l, c.identityKey!)];
        return p?.ok && now - p.at < PROOF_KEPT_MS && !c.hold?.includes(l);
      });

/** The book as the apps see it at `now`: every card that reads differently gets a later `updated`. */
const settle = (m: AppBook, cards: Record<string, Shared>, now: number): AppBook => {
  let last = m.last;
  const next = () => (last = Math.max(now, last + 1));
  const out: Record<string, Entry> = {};
  const gone = { ...m.gone };
  for (const [id, c] of Object.entries(cards)) {
    const was = m.cards[id];
    const ok = theirs(c, m.proofs, now);
    out[id] = was && sameValue(was.c, c) && sameValue(was.ok, ok) ? was : { c, ok, updated: next() };
    delete gone[id];
  }
  for (const id of Object.keys(m.cards)) if (!out[id]) gone[id] = next();
  let start = m.start;
  const old = Object.entries(gone).sort((a, z) => z[1] - a[1]);
  for (const [id, at] of old.slice(GONE_MAX)) {
    delete gone[id];
    start = Math.max(start, at);
  }
  return { ...m, cards: out, gone, last, start };
};
const sharedOf = (m: AppBook) => Object.fromEntries(Object.entries(m.cards).map(([id, e]) => [id, e.c]));
const proofKeys = (cards: Record<string, Shared>) =>
  new Set(
    Object.values(cards).flatMap((c) => (c.identityKey ? names(c).map((l) => provenLabel(l, c.identityKey!)) : [])),
  );

const fresh = (owner: string, now: number): AppBook => ({
  v: 1,
  owner,
  salt: hex([...crypto.getRandomValues(new Uint8Array(16))]),
  start: now,
  last: now,
  accounts: [],
  cards: {},
  gone: {},
  proofs: {},
});

/** The wallet page: the book as it is now. `known`: the key this wallet remembers for a name. */
export const shareBook = async (
  book: { owner: string; accounts: string[]; recs: Recs },
  known: (alias: string) => string | undefined,
  area = localArea(),
  now = Date.now(),
): Promise<void> => {
  if (!area?.set) return;
  await change(area, (was) => {
    const m = was?.owner === book.owner ? was : fresh(book.owner, now);
    const cards = Object.fromEntries(
      Object.values(book.recs).flatMap((r) =>
        r.v && isListed(r.v) && !r.v.blocked.length ? [[appId(m.salt, r.id), share(r.v, known)]] : [],
      ),
    );
    const live = proofKeys(cards);
    const proofs = Object.fromEntries(Object.entries(m.proofs).filter(([k]) => live.has(k)));
    return settle({ ...m, accounts: book.accounts, proofs }, cards, now);
  });
};

/** The book for the account `me`, as it stands now; null when the wallet page hasn't written one for it. */
export const readAppBook = async (me: string, area = localArea(), now = Date.now()): Promise<AppBook | null> => {
  if (!area) return null;
  const m = await change(area, (was) => was && settle(was, sharedOf(was), now));
  return m && me && m.accounts.includes(me.toLowerCase()) ? m : null;
};

/** The names to look up: never checked, or not lately. */
export const namesToCheck = (m: AppBook, now = Date.now()): { label: string; key: string }[] =>
  Object.values(m.cards).flatMap(({ c }) =>
    c.identityKey
      ? names(c)
          .filter((l) => {
            const p = m.proofs[provenLabel(l, c.identityKey!)];
            return !c.hold?.includes(l) && !(p && now - p.at < PROOF_AGAIN_MS);
          })
          .map((label) => ({ label, key: c.identityKey! }))
      : [],
  );
/** What was found: "label|key" → whether the name is that key's. */
export const noteProofs = async (found: Record<string, boolean>, area = localArea(), now = Date.now()) => {
  if (!area || !Object.keys(found).length) return;
  await change(area, (was) => {
    if (!was) return null;
    const cards = sharedOf(was);
    const live = proofKeys(cards);
    const proofs = { ...was.proofs };
    for (const [k, ok] of Object.entries(found)) if (live.has(k)) proofs[k] = { ok, at: now };
    return settle({ ...was, proofs }, cards, now);
  });
};

/* ── What an app is told ─────────────────────────────────────────────────────────────── */

export type AppContact = {
  id: string;
  name: string;
  /** The name, $name or paymail is not known to be theirs right now; then there is no identityKey. */
  verified?: false;
  handle?: string;
  paymail?: string;
  identityKey?: string;
  email?: string;
  phone?: string;
  avatar?: string;
  favourite?: true;
  /** When this device last saw them change. */
  updated: number;
};
export type AppContacts = {
  /** The open account's identity key: whose contacts these are. Only ever told to an app the person said yes to. */
  me: string;
  contacts: AppContact[];
  /** Contacts that went since then. */
  removed: string[];
  /** The next call's `since`. */
  upTo: number;
  total: number;
  /** This answer starts from the beginning: drop what was kept before. */
  whole?: true;
  /** There are more: ask again with `since: upTo`. */
  more?: true;
  /** Some names are still being checked. */
  checking?: true;
  /** The wallet has nothing to give for this account yet. Not an empty list. */
  notReady?: true;
};

export const appContact = (id: string, { c, ok, updated }: Entry): AppContact => {
  const first = (of: (l: string) => string | null) => ok.map(of).find((x) => x) ?? null;
  const claims = names(c);
  // With no key there is nothing to check a name against: only bChat's own list says a $name is a contact's.
  const known = c.identityKey
    ? !claims.length || ok.length > 0
    : c.bchat
      ? !looksLikeName(c.name) || handleFromLabel(c.name) === c.handle
      : !claims.length;
  // A name they only say is theirs never stands beside one that is.
  const name = known && ok.length && looksLikeName(c.name) && !ok.includes(c.name) ? ok[0] : c.name;
  const handle = !known ? c.handle : c.identityKey ? first(handleFromLabel) : c.bchat ? c.handle : null;
  const paymail = !known ? c.paymail : c.identityKey ? first(paymailOf) : null;
  return {
    id,
    name,
    ...(known ? {} : { verified: false as const }),
    ...(handle ? { handle } : {}),
    ...(paymail ? { paymail } : {}),
    ...(known && c.identityKey ? { identityKey: c.identityKey } : {}),
    ...(c.email ? { email: c.email } : {}),
    ...(c.phone ? { phone: c.phone } : {}),
    ...(c.avatar ? { avatar: c.avatar } : {}),
    ...(c.favourite ? { favourite: true as const } : {}),
    updated,
  };
};

/** One answer: what changed after `since`, oldest change first; from the beginning when it can't be told from there. */
export const contactsSince = (m: AppBook, since: number): Omit<AppContacts, 'me'> => {
  const whole = since < m.start || since > m.last;
  const changes = [
    ...Object.entries(m.cards).map(([id, e]) => ({ id, at: e.updated, e })),
    ...(whole ? [] : Object.entries(m.gone).map(([id, at]) => ({ id, at, e: null }))),
  ]
    .filter((x) => whole || x.at > since)
    .sort((a, z) => a.at - z.at);
  const now = changes.slice(0, CONTACTS_MAX);
  const more = changes.length > now.length;
  return {
    contacts: now.flatMap((x) => (x.e ? [appContact(x.id, x.e)] : [])),
    removed: now.flatMap((x) => (x.e ? [] : [x.id])),
    upTo: more ? now[now.length - 1].at : m.last,
    total: Object.keys(m.cards).length,
    ...(whole ? { whole: true as const } : {}),
    ...(more ? { more: true as const } : {}),
  };
};

/* ── A contact an app asked to save ──────────────────────────────────────────────────── */

type Known = Pick<Card, 'name' | 'handle' | 'paymail' | 'email' | 'phone'> & { id: string };
export type SavePlan = {
  /** The contact it is added to; null: a new one. */
  to: Known | null;
  /** Only what is empty there now. */
  fields: ContactFields;
};
/** Every $name on a card. What they are called may be one too: "$mallory" saved as a friend's name. */
const handles = (c: Known) =>
  [c.handle, handleFromLabel(c.paymail), handleFromLabel(c.name)].filter((h): h is string => !!h);
const digits = (s: string | undefined) => (s ?? '').replace(/[^\d+]/g, '');
const hasIt = (c: Known, k: keyof ContactFields, v: string): boolean =>
  k === 'handle'
    ? handles(c).includes(v)
    : k === 'paymail'
      ? c.paymail === v || paymailOf(c.name) === v || (!!handleFromLabel(v) && handles(c).includes(handleFromLabel(v)!))
      : k === 'phone'
        ? digits(c.phone) === digits(v)
        : c.email.trim().toLowerCase() === v;
/** What saving would do: fill what is empty on somebody they have, or add somebody new. Nothing is ever changed. */
export const planSave = (have: Known[], want: ContactFields, to?: Known): SavePlan => {
  const only = (k: 'email' | 'phone') => {
    const found = want[k] ? have.filter((c) => hasIt(c, k, want[k]!)) : [];
    return found.length === 1 ? found[0] : undefined;
  };
  const by = (k: 'handle' | 'paymail') => (want[k] ? have.find((c) => hasIt(c, k, want[k]!)) : undefined);
  const card = to ?? by('handle') ?? by('paymail') ?? only('email') ?? only('phone') ?? null;
  const fields: ContactFields = {};
  for (const k of CONTACT_FIELDS) {
    const v = want[k];
    if (!v || (card && (card[k] || hasIt(card, k, v)))) continue;
    // A name that is on somebody else's card would make the two look like one person.
    if ((k === 'handle' || k === 'paymail') && have.some((c) => c.id !== card?.id && hasIt(c, k, v))) continue;
    fields[k] = v;
  }
  return { to: card, fields };
};
export const knownIn = (m: AppBook): Known[] => Object.entries(m.cards).map(([id, { c }]) => ({ ...c, id }));

/** What the person said yes to, waiting for the wallet page to file it: the book is in its localStorage. */
export type Saved = { id: string; me: string; at: number; name: string; to: string | null; fields: ContactFields };
export const APP_SAVES = 'bwallet.book.saves';
const SAVES_MAX = 500;
const saves = async (area: StorageArea): Promise<Saved[]> => {
  const v = (await area.get(APP_SAVES))?.[APP_SAVES];
  return Array.isArray(v) ? (v as Saved[]).filter((s) => s?.id && s.me && typeof s.name === 'string' && s.fields) : [];
};
export const queueSave = (s: Saved, area = localArea()): Promise<void> =>
  inTurn(APP_SAVES, async () => {
    if (!area) throw new Error('No storage');
    const all = await saves(area);
    if (all.length >= SAVES_MAX) throw new Error('Open the wallet to take in the contacts already saved');
    await area.set({ [APP_SAVES]: [...all, s] });
  });
/** Hands the waiting ones for `mine` to `file`; each leaves the queue only once it is on the device. */
export const takeSaved = (
  mine: readonly string[],
  file: (s: Saved[], salt: string) => boolean,
  area = localArea(),
): Promise<void> =>
  inTurn(APP_SAVES, async () => {
    if (!area?.set) return;
    const all = await saves(area);
    const now = all.filter((s) => mine.includes(s.me));
    if (!now.length) return;
    const salt = (await load(area))?.salt ?? '';
    if (file(now, salt)) await area.set({ [APP_SAVES]: all.filter((s) => !now.includes(s)) });
  });
