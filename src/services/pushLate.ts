/**
 * Rows of this device that the backup's cursor has already passed (three-device test, 30 Dec 2026).
 *
 * A push sends the rows whose time is at or after the newest time the backup has had from this device. That time is not
 * always this device's: a row pulled from another device keeps that device's time and is pushed back, so one fast clock
 * moves the cursor ahead, and what is written here before the real time catches up (a payment and its change) was never
 * sent, with no error. A clock put back does the same.
 *
 * So the cursor no longer decides what has been sent. This device keeps, per backup, the time of each row as the backup
 * last CONFIRMED it (the next page's offsets show the page was committed). When a push has sent everything the cursor
 * asks for, the rows before the cursor are compared with that record, and any that is new, or changed since, goes too,
 * in the same push. Only "is it the same version?" is asked, never "is it later?", so no clock matters. Losing the
 * record, or a write of it, only ever means a row goes again (an equal time: the backup ignores it).
 *
 *  - The rows are looked through only when needed: once per run of the app, and after a write whose time is before the
 *    cursor (noteWrite). An ordinary push costs nothing more.
 *  - An update never gives a row an older time than it had (laterThanItWas): the merge keeps the newer copy, so a coin
 *    spent here just after a fast clock wrote it would otherwise be ignored by the backup, and undone here by a pull.
 *  - A row pulled from the backup is noted as confirmed when it is merged: only this device's own changes go back.
 *  - An unsigned payment waits, as it does for its parents (pushParents.ts), with the rows that name it.
 *
 * CATCH-UP, once per backup: rows stranded before this device kept a record. What was sent can't be told from the times,
 * so the backup is asked once for its own list of this device's rows (its sync map: ids only). Then, in slices (400 rows
 * or 3 seconds a push), never before a payment's broadcast:
 *  - a row the backup never had goes "insert only" (the epoch as its time): if another device sent the same payment
 *    meanwhile, the backup's copy stays, so a coin it knows to be spent is never made spendable by an old copy. One that
 *    is spent here goes with its own time;
 *  - of the rows it has, only coins spent here go again, with their own time: that can only take a coin away. The rest of
 *    the wallet is not sent.
 */
import { BALANCE_SWITCHES } from './balanceSwitches';
import { isPlan, youngFor } from './plansOnPage';
import { passTx } from './pushPassStore';

type Row = Record<string, unknown> & { updated_at?: Date | string };
type Filter = (args: { partial: Record<string, unknown> }, each: (r: Row) => void) => Promise<unknown>;
type Find = (args: { partial: Record<string, unknown> }) => Promise<Row[]>;

/** Every entity in the toolbox's order: what a row is known by, and how it is looked through and read. */
const ENTITIES = [
  { key: 'provenTxs', name: 'provenTx', id: ['provenTxId'], filter: 'filterProvenTxs', find: 'findProvenTxs' },
  {
    key: 'outputBaskets',
    name: 'outputBasket',
    id: ['basketId'],
    filter: 'filterOutputBaskets',
    find: 'findOutputBaskets',
    user: true,
  },
  {
    key: 'outputTags',
    name: 'outputTag',
    id: ['outputTagId'],
    filter: 'filterOutputTags',
    find: 'findOutputTags',
    user: true,
  },
  { key: 'txLabels', name: 'txLabel', id: ['txLabelId'], filter: 'filterTxLabels', find: 'findTxLabels', user: true },
  {
    key: 'transactions',
    name: 'transaction',
    id: ['transactionId'],
    filter: 'filterTransactions',
    find: 'findTransactions',
    user: true,
  },
  { key: 'outputs', name: 'output', id: ['outputId'], filter: 'filterOutputs', find: 'findOutputs', user: true },
  {
    key: 'txLabelMaps',
    name: 'txLabelMap',
    id: ['transactionId', 'txLabelId'],
    filter: 'filterTxLabelMaps',
    find: 'findTxLabelMaps',
  },
  {
    key: 'outputTagMaps',
    name: 'outputTagMap',
    id: ['outputId', 'outputTagId'],
    filter: 'filterOutputTagMaps',
    find: 'findOutputTagMaps',
  },
  {
    key: 'certificates',
    name: 'certificate',
    id: ['certificateId'],
    filter: 'filterCertificates',
    find: 'findCertificates',
    user: true,
  },
  {
    key: 'certificateFields',
    name: 'certificateField',
    id: ['certificateId', 'fieldName'],
    filter: 'filterCertificateFields',
    find: 'findCertificateFields',
    user: true,
  },
  {
    key: 'commissions',
    name: 'commission',
    id: ['commissionId'],
    filter: 'filterCommissions',
    find: 'findCommissions',
    user: true,
  },
  {
    key: 'provenTxReqs',
    name: 'provenTxReq',
    id: ['provenTxReqId'],
    filter: 'filterProvenTxReqs',
    find: 'findProvenTxReqs',
  },
] as const satisfies readonly { key: string; name: string; id: string[]; filter: string; find: string; user?: true }[];
type Entity = (typeof ENTITIES)[number];
export type LateKey = Entity['key'];
/** Where a link row's own rows are listed in the backup's sync map (it has no list of links). */
const LINKS: Partial<Record<LateKey, [idField: string, entity: string][]>> = {
  txLabelMaps: [
    ['transactionId', 'transaction'],
    ['txLabelId', 'txLabel'],
  ],
  outputTagMaps: [
    ['outputId', 'output'],
    ['outputTagId', 'outputTag'],
  ],
  certificateFields: [['certificateId', 'certificate']],
};

const time = (d: unknown): number =>
  d instanceof Date ? d.getTime() : d == null ? NaN : new Date(d as string).getTime();
const idOf = (e: Entity, r: Row): string => e.id.map((k) => String(r[k])).join('|');

/**
 * Per entity, each row's id and its time as the backup confirmed it. A negative time: the row as it stood when this record
 * began, not known to have been sent (the catch-up settles those).
 */
type Sent = {
  rows: Partial<Record<LateKey, Map<string, number>>>;
  /** The newest cursor seen: a lower one means the backup went back (restored, or a new one), so the record is void. */
  top?: number;
  /** Not begun; begun, the catch-up still to be told what the backup has; told, slices still to go; finished. */
  stage: 'new' | 'ask' | 'owed' | 'done';
};
const fresh = (): Sent => ({ rows: {}, stage: 'new' });
const records = new Map<string, Sent>();
/** The earliest time written since the last look that found nothing waiting; absent: not looked yet in this run. */
const written = new Map<string, number>();
/** The backup's own list of this device's rows, for one push of the catch-up. */
const lists = new Map<string, Record<string, { idMap?: Record<string, unknown> }>>();
/** What this push has already sent late, so a backup that never confirms can't make it send the same rows for ever. */
const sentNow = new Map<string, Set<string>>();
/** The share of the old rows a push may still send: rows, until when, and what one look through the wallet found. */
const slices = new Map<string, { rows: number; until?: number; queue?: Seen[] }>();
const at = (key: string) => `${key}|sent`;

export const passKeyOf = (from: unknown, to: unknown, identityKey: unknown) => `${from}|${to}|${identityKey}`;

async function load(key: string): Promise<Sent> {
  const m = records.get(key);
  if (m) return m;
  const s =
    (await passTx<Sent | undefined>('readonly', (st) => st.get(at(key)) as IDBRequest<Sent | undefined>).catch(
      () => undefined,
    )) ?? fresh();
  records.set(key, s);
  return s;
}
const save = (key: string, s: Sent) =>
  passTx('readwrite', (st) => st.put(s, at(key))).then(
    () => undefined,
    () => undefined, // the rows go again
  );

/** Test hook: a relaunch (this process forgets; the kept record stays). */
export const _forgetLateMemory = () => {
  for (const m of [records, written, lists, sentNow, slices, everWritten, hurried]) m.clear();
};

/** The earliest time written to each device store in this run of the app. */
const everWritten = new Map<string, number>();
/** Pushes a payment is waiting for (services/changeWriteAhead.ts). */
const hurried = new Map<string, number>();
/**
 * A push before a payment's broadcast: it looks through the wallet only when something was written here before the
 * cursor (this payment's own rows may be), never to begin the record or because the app has just opened.
 */
export async function inHurry<T>(from: object | undefined, identityKey: unknown, push: () => Promise<T>): Promise<T> {
  // Only this device's own store is asked: the backup may not be connected yet, and a payment never waits on it here.
  let sik: string | undefined;
  try {
    sik = (from as { getSettings?: () => { storageIdentityKey?: string } } | undefined)?.getSettings?.()
      ?.storageIdentityKey;
  } catch {
    // not open: an ordinary push
  }
  const key = `${sik}|${identityKey}`;
  hurried.set(key, (hurried.get(key) ?? 0) + 1);
  try {
    return await push();
  } finally {
    const n = hurried.get(key)! - 1;
    if (n) hurried.set(key, n);
    else hurried.delete(key);
  }
}
/** Is the push `key` (from|to|identity) one a payment waits for? */
const isHurried = (key: string) => {
  const [from, , identityKey] = key.split('|');
  return hurried.has(`${from}|${identityKey}`);
};

/** A write to a device store, with the time it was given (services/inboundSync.ts hooks every insert and update). */
export function noteWrite(storageIdentityKey: string | undefined, updatedAt: unknown) {
  if (!storageIdentityKey) return;
  const t = time(updatedAt);
  everWritten.set(storageIdentityKey, Math.min(everWritten.get(storageIdentityKey) ?? Infinity, t || -Infinity));
  for (const [key, low] of written)
    if (key.startsWith(`${storageIdentityKey}|`)) written.set(key, Number.isFinite(t) ? Math.min(low, t) : -Infinity);
}

/** The time for an update of a row that had `was`: now, or just after `was` when that is later (another clock's). */
export const laterThanItWas = (was: unknown, now = Date.now()): Date => {
  const t = time(was);
  return new Date(Number.isFinite(t) && t >= now ? t + 1 : now);
};

/** The start of a push (every offset 0). A cursor lower than one seen before: the record says nothing about this backup. */
export async function beginLate(key: string, since: number | undefined) {
  sentNow.delete(key);
  const s = await load(key);
  if (s.top !== undefined && (since === undefined || since < s.top)) {
    records.set(key, fresh());
    written.delete(key);
  }
  if (since !== undefined) (records.get(key) ?? s).top = since;
}

/** The backup refused the last page: its rows may go again in this push. */
export const lateRefused = (key: string) => void sentNow.delete(key);

/** The versions a page carries, noted as confirmed once the backup has committed it. A no-op copy (epoch) says nothing. */
export type Versions = [LateKey, string, number][];
export const versionsOf = (page: Record<string, unknown>, late: Versions = []): Versions => {
  const out: Versions = [...late];
  for (const e of ENTITIES)
    for (const r of (page[e.key] as Row[] | undefined) ?? []) {
      const t = time(r?.updated_at);
      if (t > 0) out.push([e.key, idOf(e, r), t]);
    }
  return out;
};
export async function confirmed(key: string, versions: Versions) {
  if (!versions.length) return;
  const s = await load(key);
  for (const [k, id, t] of versions) (s.rows[k] ??= new Map()).set(id, t);
  await save(key, s);
}

/** Most telling first: a row names its parents by the same fields. */
const TOLD_BY: LateKey[] = [
  'commissions',
  'provenTxReqs',
  'outputTagMaps',
  'txLabelMaps',
  'certificateFields',
  'certificates',
  'outputs',
  'transactions',
  'provenTxs',
  'outputTags',
  'txLabels',
  'outputBaskets',
];
/**
 * Rows a merge has just written here (each as given to the store, which put its id on it): the backup they came from
 * holds that very version, so they are never sent back to it as this device's own.
 */
export const mergedVersions = (rows: { row: Row; at: unknown }[]): Versions => {
  const out: Versions = [];
  for (const { row, at: when } of rows) {
    const t = time(when);
    const e = TOLD_BY.map((k) => ENTITIES.find((x) => x.key === k)!).find((x) => x.id.every((f) => row[f] != null));
    if (e && t > 0) out.push([e.key, idOf(e, row), t]);
  }
  return out;
};

/** Does the catch-up need the backup's list of this device's rows? (Kept for the slices of one run of the app.) */
export const wantsList = async (key: string): Promise<boolean> => (await stillOwed(key)) && !lists.has(key);
/** The backup has this row of ours in its list: rows under it file without it going again. */
export const listed = (key: string, entity: string, id: number): boolean =>
  lists.get(key)?.[entity]?.idMap?.[String(id)] !== undefined;
/** That list (the backup's sync map for this device), and leave to send one slice in the push now starting. */
export function giveSlice(key: string, syncMap?: unknown) {
  slices.set(key, { rows: sliceRows });
  try {
    const m = (typeof syncMap === 'string' ? JSON.parse(syncMap) : syncMap) as never;
    if (m && typeof m === 'object') lists.set(key, m);
  } catch {
    // not readable: asked again by the next push
  }
}
export const endSlice = (key: string) => void slices.delete(key);
/** Rows from before this record still to go: another push soon. */
export const stillOwed = async (key: string): Promise<boolean> => {
  const { stage } = await load(key);
  return stage === 'ask' || stage === 'owed';
};

/** The rows a row is filed under. One whose own are gone from this device can't be filed anywhere: it never goes. */
const UNDER: Partial<Record<LateKey, [idField: string, key: LateKey][]>> = {
  transactions: [['provenTxId', 'provenTxs']],
  outputs: [
    ['transactionId', 'transactions'],
    ['basketId', 'outputBaskets'],
    ['spentBy', 'transactions'],
  ],
  txLabelMaps: [
    ['transactionId', 'transactions'],
    ['txLabelId', 'txLabels'],
  ],
  outputTagMaps: [
    ['outputId', 'outputs'],
    ['outputTagId', 'outputTags'],
  ],
  certificateFields: [['certificateId', 'certificates']],
  commissions: [['transactionId', 'transactions']],
};

/** A push sends at most this many old rows, and starts no more pages of them after this long. */
export const SLICE_ROWS = 400;
let sliceRows = SLICE_ROWS;
/** Tests: a smaller slice, to go with a smaller wallet (no argument: the app's). */
export const _setLateSliceRows = (n = SLICE_ROWS) => void (sliceRows = n);
const SLICE_MS = 3_000;
const SLICE_BYTES = 2_000_000;
const PAGE_BYTES = 5_000_000;
/** An unprocessed payment older than this was abandoned (the wallet fails it at 5 minutes): it waits for that. */
const ABANDONED_MS = 4 * 60_000;
const sizeOf = (r: Row): number => {
  let n = 256;
  for (const v of Object.values(r)) if (v && typeof v === 'object' && 'length' in v) n += (v as number[]).length * 4;
  return n;
};

/** An unsigned payment is this device's alone for its first two minutes (services/plansOnPage.ts). */
const unsignedStays = (key: string, r: Row) =>
  r.status === 'unsigned' && (!BALANCE_SWITCHES.plansStayHome || !isPlan(r) || youngFor(key.split('|')[0], r) > 0);

type Seen = { e: Entity; id: string; t: number; row: Row; how: 'changed' | 'owed' };

/**
 * The next rows from before the cursor to send, at most a page of them; put on `page` (which has none of its own left).
 * Returns the versions they stand for (their real times, also where the copy sent says "insert only").
 */
export async function addLateRows(
  store: object,
  o: { key: string; userId?: number; since: number | undefined; maxItems: number; maxRoughSize: number },
  page: Record<string, unknown>,
): Promise<{ versions: Versions; changed: number; owed: number }> {
  const none = { versions: [] as Versions, changed: 0, owed: 0 };
  const st = store as Record<string, unknown>;
  if (o.userId === undefined || ENTITIES.some((e) => typeof st[e.filter] !== 'function')) return none;
  const s = await load(o.key);
  const slice = slices.has(o.key) && lists.has(o.key) && (s.stage === 'owed' || s.stage === 'ask');
  const share = slices.get(o.key);
  if (slice && share?.queue?.length && s.stage === 'owed') return await fill(st, s, o, share.queue, true, page);
  const low = written.get(o.key);
  if (isHurried(o.key)) {
    const first = low ?? everWritten.get(o.key.slice(0, o.key.indexOf('|'))) ?? Infinity;
    if (s.stage === 'new' || o.since === undefined || first >= o.since) return none;
  }
  // Nothing written before the cursor since the last look, and nothing from before the record to send now.
  if (low !== undefined && s.stage !== 'new' && !slice && !(o.since !== undefined && low < o.since)) return none;

  const held = new Set<string>();
  const heldOutputs = new Set<string>();
  let waiting: Seen[] = [];
  const ids: Partial<Record<LateKey, Set<string>>> = {};
  // From here on a write is news again, also one made while this looks (an admission doesn't wait for the push).
  written.set(o.key, Infinity);
  const again = () => void written.set(o.key, -Infinity);
  /** The proofs and proof requests this account's payments name (the store may hold others'). */
  const proofs = new Set<string>();
  const txids = new Set<string>();
  const list = lists.get(o.key);
  const has = (entity: string, id: unknown) => list?.[entity]?.idMap?.[String(id)] !== undefined;
  const begun = s.stage !== 'new';
  let heldRows = 0;
  let unsettled = 0;
  try {
    for (const e of ENTITIES) {
      const known = (s.rows[e.key] ??= new Map());
      ids[e.key] = new Set();
      await (st[e.filter] as Filter).call(store, { partial: 'user' in e ? { userId: o.userId } : {} }, (r) => {
        const id = idOf(e, r);
        const t = time(r.updated_at);
        if (UNDER[e.key]?.some(([f, k]) => r[f] != null && !ids[k]!.has(String(r[f])))) return;
        ids[e.key]!.add(id);
        if (e.key === 'transactions') {
          proofs.add(String(r.provenTxId));
          txids.add(String(r.txid));
        }
        const tx = e.key === 'outputs' || e.key === 'txLabelMaps' || e.key === 'commissions';
        if (
          e.key === 'transactions' &&
          (unsignedStays(o.key, r) || (r.status === 'unprocessed' && Date.now() - t > ABANDONED_MS))
        )
          held.add(id);
        const waits =
          (e.key === 'transactions' && held.has(id)) ||
          (tx && (held.has(String(r.transactionId)) || (r.spentBy != null && held.has(String(r.spentBy))))) ||
          (e.key === 'outputTagMaps' && heldOutputs.has(String(r.outputId)));
        if (waits && e.key === 'outputs') heldOutputs.add(id);
        const was = known.get(id);
        if (was === t) return;
        if (!begun && was === undefined && !waits) {
          known.set(id, -t); // as it stood when the record began
          unsettled++;
          return;
        }
        if (o.since !== undefined && t >= o.since) return; // the cursor's own to send
        let how: Seen['how'] = 'changed';
        if (was === -t) {
          how = 'owed';
          if (s.stage === 'ask' && list) {
            const links = LINKS[e.key];
            const there = links ? links.every(([f, name]) => has(name, r[f])) : has(e.name, id);
            if (there && !(e.key === 'outputs' && !r.spendable)) {
              known.set(id, t); // the backup has it, and an old copy of ours can't tell it anything safe
              return;
            }
          }
          unsettled++;
        }
        // Waiting for its payment, or sent in this push and not confirmed: looked for again by the next one.
        if (waits || sentNow.get(o.key)?.has(`${e.key}:${id}:${t}`)) return void heldRows++;
        if (how === 'owed' && !slice) return;
        // The bytes are read by key when it goes.
        waiting.push({
          e,
          id,
          t,
          how,
          row: Object.fromEntries(
            [...e.id, ...(e.key === 'provenTxReqs' ? ['txid'] : [])].map((k) => [k, r[k]]),
          ) as Row,
        });
      });
    }
  } catch (e) {
    again();
    throw e;
  }
  waiting = waiting.filter((w) => {
    const ours =
      w.e.key === 'provenTxs' ? proofs.has(w.id) : w.e.key === 'provenTxReqs' ? txids.has(String(w.row.txid)) : true;
    if (!ours) s.rows[w.e.key]!.set(w.id, w.t);
    return ours;
  });
  if (s.stage === 'new') s.stage = unsettled ? 'ask' : 'done';
  else if (s.stage === 'ask' && list) s.stage = unsettled ? 'owed' : 'done';
  else if (s.stage === 'owed' && !unsettled) s.stage = 'done';
  if (!waiting.length) {
    if (heldRows) again();
    if (!begun || slice) await save(o.key, s);
    return none;
  }

  // What changed here first, then a slice of the old ones; each in the toolbox's order, so a row's parents go before it.
  const changed = waiting.filter((w) => w.how === 'changed');
  const go = changed.length ? changed : waiting;
  const old = !changed.length;
  // Until a look finds nothing left. (Old rows still to go are for the pushes given a slice: others needn't look.)
  if (!old || heldRows) again();
  return await fill(st, s, o, go, old, page);
}

type Asked = { key: string; maxItems: number; maxRoughSize: number };
/** Puts the first of `go` on the page, as many as fit; the rest of the old ones stay for this push's next page. */
async function fill(
  st: Record<string, unknown>,
  s: Sent,
  o: Asked,
  go: Seen[],
  old: boolean,
  page: Record<string, unknown>,
): Promise<{ versions: Versions; changed: number; owed: number }> {
  const share = slices.get(o.key);
  const rows = Math.max(1, Math.min(old ? (share?.rows ?? 1) : Infinity, Math.floor(o.maxItems / 2)));
  const bytes = Math.min(old ? SLICE_BYTES : PAGE_BYTES, Math.max(64_000, Math.floor(o.maxRoughSize / 2)));
  const versions: Versions = [];
  let size = 0;
  let n = 0;
  for (; n < go.length && versions.length < rows && size < bytes; n++) {
    const w = go[n];
    const [row] = await (st[w.e.find] as Find).call(st, { partial: { ...w.row } });
    if (!row || time(row.updated_at) !== w.t) continue; // gone, or written since: the next look
    const insertOnly = old && !(w.e.key === 'outputs' && !row.spendable);
    ((page[w.e.key] as Row[] | undefined) ??= []).push(insertOnly ? { ...row, updated_at: new Date(0) } : row);
    versions.push([w.e.key, w.id, w.t]);
    size += sizeOf(row);
  }
  if (old) {
    if (share) {
      share.rows -= versions.length;
      share.until ??= Date.now() + SLICE_MS;
      share.queue = go.slice(n);
      if (share.rows <= 0 || Date.now() >= share.until || !share.queue.length) slices.delete(o.key);
    }
    await save(o.key, s);
  }
  return { versions, changed: old ? 0 : versions.length, owed: old ? versions.length : 0 };
}

/** Of the late rows put on a page, those still on it when it goes (its parents' share may have cut some for the next). */
export function lateStillOn(key: string, page: Record<string, unknown>, versions: Versions): Versions {
  const on = new Map<LateKey, Set<string>>();
  for (const e of ENTITIES) on.set(e.key, new Set(((page[e.key] as Row[] | undefined) ?? []).map((r) => idOf(e, r))));
  const kept = versions.filter(([k, id]) => on.get(k)!.has(id));
  const now = sentNow.get(key) ?? new Set<string>();
  sentNow.set(key, now);
  for (const [k, id, t] of kept) now.add(`${k}:${id}:${t}`);
  return kept;
}
