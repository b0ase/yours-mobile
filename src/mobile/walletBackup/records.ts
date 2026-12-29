/**
 * Backup records and how two sets of them are merged. Pure.
 *
 * A record is one contact, one saved post, one setting: { id, v, at, dev }. The newest `at` wins, ties by `dev`. A delete
 * is a record too (v: null), kept for DELETE_KEEP_MS so another device hears of it. A record this version doesn't know is
 * carried along untouched, so an older wallet never drops what a newer one saved.
 */
import { Hash, Utils } from '@bsv/sdk';
import { JOINED } from '../book/cards';

export type BackupRecord = {
  id: string;
  /** null: deleted. */
  v: unknown;
  /** When it was changed (unix ms). */
  at: number;
  /** The device it was changed on: a random id, made for this and used for nothing else. */
  dev: string;
  /** Contacts only: when each field was changed (book/edits.ts). Carried along; only `joined` looks in it. */
  f?: unknown;
};
export type Records = Map<string, BackupRecord>;

export const DELETE_KEEP_MS = 180 * 86_400_000;

export const isLive = (r: BackupRecord | undefined): r is BackupRecord => !!r && r.v !== null;
export const hashOf = (v: unknown): string =>
  Utils.toHex(Hash.sha256(Utils.toArray(JSON.stringify(v), 'utf8'))).slice(0, 24);

/** Whether `a` replaces `b`. An exact tie doesn't: the copy that is already saved stays. */
export const isNewer = (a: BackupRecord, b: BackupRecord | undefined): boolean =>
  !b || a.at > b.at || (a.at === b.at && a.dev > b.dev);

/** `saved` with every newer record of `local` in it. */
export const mergeRecords = (saved: Records, local: Records): Records => {
  const out: Records = new Map(saved);
  for (const [id, r] of local) if (isNewer(r, out.get(id))) out.set(id, r);
  return out;
};

/** A card that went into another one. Its date is needed for as long as that card can be made and joined again. */
const joined = (r: BackupRecord): boolean => !!r.f && typeof r.f === 'object' && JOINED in r.f;

/**
 * The same result on every device that has the same records: a time in the future becomes now (a device whose clock was
 * ahead must not win for ever), and deletes older than DELETE_KEEP_MS go, but for cards that were joined.
 */
export const tidy = (all: Records, now: number): Records => {
  const out: Records = new Map();
  for (const [id, r] of all) {
    if (r.v === null && r.at < now - DELETE_KEEP_MS && !joined(r)) continue;
    // A contact's dates are its fields' own: its merge doesn't depend on them alone.
    out.set(id, r.at > now && r.f === undefined ? { ...r, at: now } : r);
  }
  return out;
};

/** One text for one set of records, whatever order they were gathered in. */
export const recordsText = (all: Records): string =>
  JSON.stringify(
    [...all.values()]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ id, v, at, dev, f }) => ({ id, v, at, dev, ...(f === undefined ? {} : { f }) })),
  );

export const CONTENT_VERSION = 1;
export const bundleText = (all: Records): string => `{"v":${CONTENT_VERSION},"records":${recordsText(all)}}`;

const isRecord = (r: unknown): r is BackupRecord => {
  const x = r as BackupRecord | null;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.id === 'string' &&
    !!x.id &&
    x.v !== undefined &&
    typeof x.at === 'number' &&
    Number.isFinite(x.at) &&
    typeof x.dev === 'string'
  );
};

/** An opened copy's text as records. One bad record makes the copy unreadable: none is ever dropped quietly. */
export const parseBundle = (text: string): Records | 'newer' | null => {
  let j: { v?: unknown; records?: unknown } | null;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  if (typeof j.v === 'number' && j.v > CONTENT_VERSION) return 'newer';
  if (j.v !== CONTENT_VERSION || !Array.isArray(j.records)) return null;
  const out: Records = new Map();
  for (const r of j.records) {
    if (!isRecord(r) || out.has(r.id)) return null;
    out.set(r.id, { id: r.id, v: r.v, at: r.at, dev: r.dev, ...(r.f === undefined ? {} : { f: r.f }) });
  }
  return out;
};

export const CONTACT = 'contact||';
/** The order of a list is saved as an item of its own. Not a thing the person would count. */
export const ORDER = '#order';
/** Which device runs a pot or subscription: an item of its own, so a new name for a pot never moves it. */
export const RUN = '#run';
export const counts = (id: string): boolean => !id.endsWith(`|${ORDER}`) && !id.endsWith(RUN);
export type Tally = { contacts: number; records: number };
export const tally = (all: Records): Tally => {
  let contacts = 0;
  let records = 0;
  for (const r of all.values()) {
    if (!isLive(r) || !counts(r.id)) continue;
    records++;
    if (r.id.startsWith(CONTACT)) contacts++;
  }
  return { contacts, records };
};
/** Under half the contacts, or under half of everything: saved as "shrunk", so the server holds on to the last one. */
export const hasShrunk = (before: Tally, after: Tally): boolean =>
  after.contacts * 2 < before.contacts || after.records * 2 < before.records;
/** What a copy holds, as the person would count it. */
export type Counts = Record<'contacts' | 'sent' | 'posts' | 'payments' | 'notes' | 'chats' | 'settings', number>;
