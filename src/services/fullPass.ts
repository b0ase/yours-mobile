/**
 * Re-pulls from the backup beyond the incremental cursor (CEO, 6 Nov 2026; review 23 and its re-check). Every row still
 * goes through the inbound check (services/inboundSync.ts) as on any pull.
 *
 * Why: the toolbox pulls from a time cursor and rows carry the clock of the copy that wrote them, so a row another copy
 * pushed late (with an older time) is never sent (the 6 Nov incident). A row never touched again would stay missing.
 *
 * The schedule (requestFullPass, on every device-sync pull and heal; never restarting a pass under way):
 *  - every pull: from PULL_OVERLAP_MS (15 min) before the cursor;
 *  - daily: a deep pull, from DEEP_OVERLAP_MS (48 h) before it (the cursor itself moved back for one pass);
 *  - weekly: a true full pass from the start, on Wi-Fi only on a phone (the web wallet and the extension: any network).
 *    A phone off Wi-Fi (or on a network it can't tell) for 14 days runs it once on mobile data, with a one-line notice
 *    of its size. The first one after this release waits a random 0-72 h (spreading the load on wallet.1sat.app); a
 *    fresh install or a restore pulls from the start at once anyway;
 *  - on demand: a page the device couldn't file, or a failed heal merge: a full pass, at most one per 24 h from errors
 *    (persisted), on any network.
 * An unfiled page escalates: an incremental pass rewinds to the deep pull, a deep pass to a full one (if the 24 h
 * allows), a full pass stops (UNFILED_PAGE; the backup can't send that transaction) and waits 24 h.
 * How:
 *  - The marks live in this device store's sync state for that backup (its syncMap), never in localStorage.
 *  - A pass resumes from the toolbox's own checkpoint (offsets and cursor, written after every page).
 *  - It never blocks sending (review 23, M2): a device-sync pull runs in slices of FULL_PASS_SLICE_MS and asks for the
 *    next slice FULL_PASS_NEXT_SLICE_MS later; every backup request in it has a deadline (withDeadlines). A heal, and
 *    any merge with no mode (the factory's merge at open: re-check N2), leaves a deep or full pass we started to the
 *    pulls. An explicit restore (asRestore) runs as before.
 *  - It is the normal sync with its cursor moved: it can't run beside another sync (the manager's lock, deviceSync's
 *    one-at-a-time), and a failure is a failed pull like any other: deviceSync retries it on its back-off, which
 *    resumes it and never starts a new one. It never sets a backup aside on its own.
 */
import { EntitySyncState } from '@bsv/wallet-toolbox-client';
import { ownPayments, type OwnPaymentGate } from './ownPayments';
import { TAIL_ENTITIES, findTailOffsets, highestIds, mergedIds, type GetSyncChunk } from './pullTail';

const HOUR = 3_600_000;
/** A true full pass, weekly (review 23 re-check: the cost schedule). */
export const FULL_PASS_EVERY_MS = 7 * 24 * HOUR;
/**
 * A phone that hasn't been on Wi-Fi (or whose network can't be told) for this long: the weekly full pass runs once on
 * mobile data, with a one-line notice (CEO, 6 Nov 2026).
 */
export const FULL_PASS_NO_WIFI_MS = 14 * 24 * HOUR;
/** The notice's size estimate: a coin's row, and a transaction's row with its proof and proof request. */
const OUTPUT_BYTES = 2_000;
const TRANSACTION_BYTES = 60_000;
/** The daily deep pull, from this far before the cursor. */
export const DEEP_PULL_EVERY_MS = 24 * HOUR;
export const DEEP_OVERLAP_MS = 48 * HOUR;
/** Full passes asked for by errors (an unfiled page, a failed heal): at most one per this long. */
export const ON_DEMAND_GAP_MS = 24 * HOUR;
/** The first full pass after this release: a random delay up to this. */
export const FIRST_PASS_SPREAD_MS = 72 * HOUR;
export const FULL_PASS_SLICE_MS = 3_000;
export const FULL_PASS_NEXT_SLICE_MS = 2_000;
/**
 * An incremental pull asks from this long before the newest time it has seen (review 23, M1): a row another copy
 * pushed late (the Monitor's 5-minute BackupSync, the 20 s push debounce) still comes, at the cost of rows this device
 * holds coming again as no-ops. A later row than that is the daily full pass's to bring.
 */
export const PULL_OVERLAP_MS = 15 * 60_000;
let overlapMs = PULL_OVERLAP_MS;
/** A pull's cursor with the overlap: undefined stays undefined (a pass from the start). */
export const overlapped = (since: Date | string | undefined): Date | undefined =>
  since == null ? undefined : new Date(new Date(since).getTime() - overlapMs);
/**
 * A page's next cursor with the overlap, never below the cursor the page was asked from (review of a95a1ff0, 2): the
 * toolbox's validateSyncCheckpoint refuses one that goes back. A pass that started without the overlap (this device's
 * store marked as its own mid-pull, on the first open after the storage-key fix) keeps its own cursor instead.
 */
export const overlappedNext = (
  next: Date | string | undefined,
  pageSince: Date | string | undefined,
): Date | undefined => {
  const o = overlapped(next);
  if (o == null || pageSince == null) return o;
  const floor = new Date(pageSince);
  return o.getTime() < floor.getTime() ? floor : o;
};
/** Test hook: the overlap (ms); no argument restores the default. */
export const _setPullOverlap = (ms?: number) => void (overlapMs = ms ?? PULL_OVERLAP_MS);

export type FullPassMark = {
  /** A pass from the start we started (ms). Cleared when it completes. */
  startedAt?: number;
  /** The last pass from the start that completed (ms). */
  doneAt?: number;
  /** A deep pull we started (the cursor moved back DEEP_OVERLAP_MS). Cleared when it completes. */
  deepStartedAt?: number;
  /** The last deep pull (or full pass) that completed (ms). */
  deepDoneAt?: number;
  /** The last full pass asked for by an error, or the last full pass that met an unfiled row (ms): the 24 h limit. */
  onDemandAt?: number;
  /**
   * Asked for by a failure: a full pass when the 24 h limit allows. 'incomplete': transactions whose coins the backup
   * holds never arrived here, and targeted re-pulls didn't bring them (services/pullIntegrity.ts).
   */
  due?: 'unfiled' | 'failed' | 'incomplete';
  /** An install that synced before this release: its first full pass is not before this (ms). */
  firstAt?: number;
  /** The last request made on Wi-Fi (ms), at most hourly: a phone off Wi-Fi 14 days runs one pass on mobile data. */
  wifiAt?: number;
  /** The last tail check (requestTailPass), whatever it found (ms). */
  tailCheckedAt?: number;
  /** A tail pass under way (the cursor unset, offsets at the first rows this device never had). */
  tailStartedAt?: number;
  /** The cursor before that tail pass (ms; absent when there was none): put back when it completes. */
  tailFromWhen?: number;
  /** The last tail pass that completed (ms). */
  tailDoneAt?: number;
  /** Per entity: the highest backup id confirmed merged (pullTail TailMemo.seen). */
  tailSeen?: Record<string, number>;
  /** Per entity: the backup's row count at the last check (pullTail TailMemo.counts). */
  tailCounts?: Record<string, number>;
  /** A tail pass ends where this entity begins (one too large to check: pullTail skipped). */
  tailUntil?: string;
  /** The cursor when this pass from the start was started (ms): put back if the pass is abandoned. */
  fromWhen?: number;
  /** A pass from the start: its offsets as last seen, and how long (wallet uptime) they have not moved. */
  progressKey?: string;
  progressSeenAt?: number;
  stuckMs?: number;
  /** The last pass from the start given up as stuck (ms): no new one for ON_DEMAND_GAP_MS. */
  abandonedAt?: number;
  /** The cursor before the deep pull now under way (ms): put back if that pull is given up as stuck. */
  deepFromWhen?: number;
  /**
   * A heal pass under way (services/pullIntegrity.ts): the cursor moved back to just before the backup's copies of coins
   * that never arrived here, offsets 0. Cleared when it completes (healDoneAt) or is given up as stuck.
   */
  healStartedAt?: number;
  /** The cursor before that heal pass (ms): put back if it is given up. */
  healFromWhen?: number;
  healDoneAt?: number;
  /**
   * Backup transactions merged here as new whose coins (output rows) are still to be confirmed against the backup, by the
   * backup's transaction id (services/pullIntegrity.ts). A transaction row and its outputs travel in different pages
   * (every transaction of a pass before any output), so a pass that stops, is reset, or never sends the outputs (their
   * times older than the cursor) can leave the row here without them.
   */
  awaitOutputs?: Record<string, AwaitOutputs>;
  /**
   * Backup transactions the backup itself holds no outputs for, by backup id → the day (ms / 86 400 000) it said so: not
   * asked about again until EMPTY_OK_DAYS later (services/pullIntegrity.ts). An array (an unreleased first form) reads as
   * checked today.
   */
  emptyOk?: Record<string, number> | number[];
  /** The last scan of this device for transactions from the backup with no outputs at all (ms). */
  scanAt?: number;
  /** The last device-sync pull that caught up with this backup: every page merged, no pass under way (ms). */
  pullOkAt?: number;
};

/** One transaction waiting for its coins (FullPassMark.awaitOutputs). */
export type AwaitOutputs = {
  /** When it was noted (ms). */
  at: number;
  /** Checks that found coins missing (each one followed by a heal pass while tries <= MAX_HEAL_TRIES). */
  tries?: number;
  /** Not asked about again before this (ms): after an unclear answer, or once heals have run out. */
  nextAt?: number;
  /** Coins the backup holds for it that this device lacks, at the last check. */
  missing?: number;
};

export type SyncStateRow = { syncStateId?: number; when?: unknown; syncMap?: unknown };
export type SyncStateStore = {
  findUsers(a: { partial: { identityKey: string } }): Promise<{ userId: number }[]>;
  findSyncStates(a: { partial: { storageIdentityKey: string; userId: number } }): Promise<unknown[]>;
};

const MARK = 'bwxFullPass';

const parse = (raw: unknown): Record<string, unknown> | undefined => {
  if (!raw) return undefined;
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  try {
    return JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

export const markOf = (row: SyncStateRow | undefined): FullPassMark =>
  ((parse(row?.syncMap)?.[MARK] as FullPassMark | undefined) ?? {}) as FullPassMark;

/** This device's sync state for that backup, if it has one: by its id when the caller has it (the toolbox's own). */
export async function syncStateFor(
  store: SyncStateStore,
  identityKey: string | undefined,
  readerSik: string | undefined,
  syncStateId?: number,
): Promise<SyncStateRow | undefined> {
  if (!identityKey || !readerSik) return undefined;
  const user = (await store.findUsers({ partial: { identityKey } }))[0];
  if (!user) return undefined;
  const partial: Record<string, unknown> = { storageIdentityKey: readerSik, userId: user.userId };
  if (typeof syncStateId === 'number') partial.syncStateId = syncStateId;
  return (await store.findSyncStates({ partial } as never))[0] as SyncStateRow | undefined;
}

const write = async (store: SyncStateStore, row: SyncStateRow, f: (ss: EntitySyncState) => void) => {
  const ss = new EntitySyncState(row as never);
  f(ss);
  await ss.updateStorage(store as never, false);
};
const setMark = (ss: EntitySyncState, mark: FullPassMark) => {
  const clean = Object.fromEntries(Object.entries(mark).filter(([, v]) => v !== undefined));
  (ss.syncMap as unknown as Record<string, unknown>)[MARK] = clean;
};

/** Change the mark on this sync state row (as just read). */
export const updateMark = (store: SyncStateStore, row: SyncStateRow, patch: FullPassMark) =>
  write(store, row, (ss) => setMark(ss, { ...markOf(row), ...patch }));

const resetCounts = (ss: EntitySyncState) => {
  for (const m of Object.values(ss.syncMap as unknown as Record<string, unknown>))
    if (m && typeof m === 'object' && 'count' in m) (m as { count: number }).count = 0;
};

/** Start the next pass at the beginning: no time cursor, every offset 0, the id maps kept; marked as ours. */
export const rewind = (store: SyncStateStore, row: SyncStateRow, now = Date.now(), patch: FullPassMark = {}) =>
  write(store, row, (ss) => {
    const from = row.when == null ? undefined : new Date(row.when as string | Date).getTime();
    ss.when = undefined;
    resetCounts(ss);
    setMark(ss, {
      ...markOf(row),
      deepStartedAt: undefined,
      ...patch,
      startedAt: now,
      due: undefined,
      fromWhen: from ?? markOf(row).fromWhen,
      progressKey: undefined,
      progressSeenAt: undefined,
      stuckMs: undefined,
    });
  });

/**
 * A pass from the start whose offsets haven't moved for this long of wallet uptime is given up (review of 8d59e33b
 * and its re-review). Never on wall-clock age: a phone opened briefly each day still finishes a long sliced pass.
 */
export const STUCK_PASS_MS = 30 * 60_000;
/** Each check counts at most this much uptime since the one before (the wallet may have been closed or asleep). */
const UPTIME_GAP_MS = 5 * 60_000;

const countsKey = (row: SyncStateRow) => {
  const m = parse(row.syncMap) ?? {};
  return Object.entries(m)
    .filter(([, e]) => !!e && typeof e === 'object' && 'count' in (e as object))
    .map(([k, e]) => `${k}:${(e as { count: number }).count}`)
    .sort()
    .join(',');
};

/**
 * The last good cursor for an abandoned pass: the one saved when it started, else the older of the newest times seen
 * for transactions and outputs (re-review of ae32009c: baskets, tags and labels rarely change, so their newest times are
 * months old, and the oldest over every entity re-pulled the wallet's history). A later cursor than the real one would
 * skip rows updated between the two; rows that arrived late are the tail check's. The catch-up is a device-sync pull:
 * sliced and yielding like any other (afterPage).
 */
export const lastGoodWhen = (row: SyncStateRow): number | undefined => {
  const mark = markOf(row);
  if (typeof mark.fromWhen === 'number') return mark.fromWhen;
  const m = (parse(row.syncMap) ?? {}) as Record<string, { count?: number; maxUpdated_at?: unknown } | undefined>;
  // Third review: the pass raised the newest times of the entities it read (early coins spent recently put the
  // output max near now). Prefer transaction/output it never reached (after the last entity with an offset), whose
  // times are from before the pass; and go back the deep pull's 48 h either way.
  const order: string[] = TAIL_ENTITIES.map((e) => e.name);
  const current = order.reduce((at, name, i) => ((m[name]?.count ?? 0) > 0 ? i : at), -1);
  const unreached = ['transaction', 'output'].filter((k) => order.indexOf(k) > current);
  const times = (unreached.length ? unreached : ['transaction', 'output'])
    .map((k) => m[k]?.maxUpdated_at)
    .filter((t): t is string | Date => t != null)
    .map((t) => new Date(t as string | Date).getTime())
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.min(...times) - DEEP_OVERLAP_MS : undefined;
};

/**
 * A pass from the start under way: note its progress, and say whether it is stuck (its offsets unchanged for
 * STUCK_PASS_MS of uptime; each check adds the time since the one before, at most UPTIME_GAP_MS, so checks hours or
 * days apart still add up). Writes the progress mark. Extension, 6-7 Nov 2026: a pass started at 07:52 on 6 Nov sat
 * at transaction offset 63 for a day, and while it is under way nothing else pulls.
 */
async function stuckPass(store: SyncStateStore, row: SyncStateRow, now: number): Promise<boolean> {
  const mark = markOf(row);
  const key = countsKey(row);
  if (mark.progressKey !== key) {
    await updateMark(store, row, { progressKey: key, progressSeenAt: now, stuckMs: 0 });
    return false;
  }
  const gap = now - (mark.progressSeenAt ?? now);
  const stuckMs = (mark.stuckMs ?? 0) + Math.min(Math.max(0, gap), UPTIME_GAP_MS);
  if (stuckMs >= STUCK_PASS_MS) return true;
  await updateMark(store, row, { progressSeenAt: now, stuckMs });
  return false;
}

/**
 * Read only, for the balance card's sync line (services/balanceTruth.ts): is this pass from the start stuck as of this
 * row? Ours, under way, its offsets unchanged since the last progress check (stuckPass wrote progressKey before the pull)
 * and that check had seen no movement for `minMs`. A pull that moved the offsets reads as not stuck, whatever the mark
 * said before it.
 */
export const passLooksStuck = (row: SyncStateRow | undefined, minMs: number): boolean => {
  if (!row) return false;
  const mark = markOf(row);
  return (
    typeof mark.startedAt === 'number' &&
    passUnderWay(row) &&
    mark.progressKey === countsKey(row) &&
    (mark.stuckMs ?? 0) >= minMs
  );
};

/** Give a stuck pass from the start up: the last good cursor back, its offsets reset, no new one for a day. */
const abandonPass = (store: SyncStateStore, row: SyncStateRow, when: number, now: number) =>
  write(store, row, (ss) => {
    ss.when = new Date(when);
    resetCounts(ss);
    setMark(ss, {
      ...markOf(row),
      startedAt: undefined,
      fromWhen: undefined,
      due: undefined,
      progressKey: undefined,
      progressSeenAt: undefined,
      stuckMs: undefined,
      abandonedAt: now,
    });
  });

/**
 * Start the next pass DEEP_OVERLAP_MS before the cursor: offsets 0, the id maps kept, marked as ours. The toolbox sets
 * the cursor back to the newest time it has ever seen when the pass completes, so this moves it back for one pass only.
 */
export const rewindDeep = (store: SyncStateStore, row: SyncStateRow, now = Date.now()) =>
  write(store, row, (ss) => {
    const when = row.when == null ? undefined : new Date(row.when as string | Date).getTime();
    ss.when = when === undefined ? undefined : new Date(when - DEEP_OVERLAP_MS);
    resetCounts(ss);
    setMark(ss, {
      ...markOf(row),
      deepStartedAt: now,
      deepFromWhen: when,
      progressKey: undefined,
      progressSeenAt: undefined,
      stuckMs: undefined,
    });
  });

/**
 * Start a heal pass (services/pullIntegrity.ts): the cursor back to `since` (never forward), offsets 0, the id maps kept,
 * marked as ours so the device-sync pulls carry it in slices. Rows this device holds come again as no-ops; the toolbox
 * sets the cursor back to the newest time it has seen when the pass completes.
 */
export const rewindHeal = (
  store: SyncStateStore,
  row: SyncStateRow,
  since: number,
  now = Date.now(),
  patch: FullPassMark = {},
) =>
  write(store, row, (ss) => {
    const when = row.when == null ? undefined : new Date(row.when as string | Date).getTime();
    if (when !== undefined && since < when) ss.when = new Date(since);
    resetCounts(ss);
    setMark(ss, {
      ...markOf(row),
      ...patch,
      healStartedAt: now,
      healFromWhen: when,
      progressKey: undefined,
      progressSeenAt: undefined,
      stuckMs: undefined,
    });
  });

/**
 * Give a stuck deep or heal pass up (offsets unmoved for STUCK_PASS_MS of uptime): the cursor back where it was before
 * its rewind, offsets reset, recorded as done so the schedule doesn't start it again at once. What it was for is asked
 * again later (the next daily deep pull; pullIntegrity's next check, which escalates to a full pass).
 */
const abandonOurs = (store: SyncStateStore, row: SyncStateRow, when: number, now: number) =>
  write(store, row, (ss) => {
    const mark = markOf(row);
    ss.when = new Date(when);
    resetCounts(ss);
    setMark(ss, {
      ...mark,
      ...(typeof mark.deepStartedAt === 'number' ? { deepDoneAt: now } : {}),
      ...(typeof mark.healStartedAt === 'number' ? { healDoneAt: now } : {}),
      deepStartedAt: undefined,
      deepFromWhen: undefined,
      healStartedAt: undefined,
      healFromWhen: undefined,
      progressKey: undefined,
      progressSeenAt: undefined,
      stuckMs: undefined,
    });
  });

const oursMarked = (mark: FullPassMark) =>
  typeof mark.deepStartedAt === 'number' || typeof mark.healStartedAt === 'number';

/** The cursor a stuck deep or heal pass goes back to (the earliest saved; undefined for a plain incremental pass). */
const oursFromWhen = (row: SyncStateRow): number | undefined => {
  const mark = markOf(row);
  const when = row.when == null ? undefined : new Date(row.when as string | Date).getTime();
  const c: number[] = [];
  if (typeof mark.healStartedAt === 'number' && typeof mark.healFromWhen === 'number') c.push(mark.healFromWhen);
  if (typeof mark.deepStartedAt === 'number' && typeof mark.deepFromWhen === 'number') c.push(mark.deepFromWhen);
  // No saved cursor (a deep pull rewound before deepFromWhen was kept): the cursor stays where it is, never forward.
  if (!c.length && oursMarked(mark) && when !== undefined) c.push(when);
  return c.length ? Math.min(...c) : undefined;
};

/** A pass from the start is under way (or the first one will be): the cursor is empty. */
export const passFromStart = (row: SyncStateRow | undefined) => !row || row.when == null;

/** A pass is part-way (some offset moved): never restarted by a retry, only resumed. */
export const passUnderWay = (row: SyncStateRow | undefined) => {
  const m = parse(row?.syncMap);
  return (
    !!m && Object.values(m).some((e) => !!e && typeof e === 'object' && ((e as { count?: number }).count ?? 0) > 0)
  );
};

/** May an error start a full pass now (at most one per ON_DEMAND_GAP_MS)? */
export const onDemandAllowed = (mark: FullPassMark, now = Date.now()) =>
  typeof mark.onDemandAt !== 'number' || now - mark.onDemandAt >= ON_DEMAND_GAP_MS;

export type FullPassRequest = {
  /** The storage manager: the rewind is written under its sync lock, between syncs. */
  manager: { runAsSync<T>(fn: (sync: unknown) => Promise<T>): Promise<T> };
  store: SyncStateStore;
  identityKey: string;
  /** The backup's storage identity key (whose sync state on this device is rewound). */
  readerSik: string;
  /** The last heal merge failed (on demand). */
  failed?: boolean;
  now?: number;
  /** On Wi-Fi (true), on another network (false), or unknown (undefined). */
  wifi?: () => Promise<boolean | undefined>;
  /** A phone (the Wi-Fi rule applies); the web wallet and the extension: false. */
  phone?: boolean;
  /** For the first pass's spread: [0, 1). */
  random?: () => number;
  /** A full pass is starting on mobile data (a phone off Wi-Fi 14 days): about this many MB. */
  onMobileData?: (mb: number) => void;
};

/**
 * 'stuck': an incremental pass (or a store's first pass) whose offsets haven't moved for STUCK_PASS_MS of uptime. It
 * can't be given up without skipping rows, so it is only reported (services/syncHealth.ts) and keeps being retried.
 */
export type FullPassPlan = 'started' | 'deep' | 'resuming' | 'not-due' | 'abandoned' | 'stuck';

/** About how many MB a full pass from this backup brings, from what this device holds. */
export async function fullPassMb(store: unknown, identityKey: string): Promise<number> {
  const s = store as {
    findUsers(a: { partial: { identityKey: string } }): Promise<{ userId: number }[]>;
    countOutputs?(a: { partial: { userId: number } }): Promise<number>;
    countTransactions?(a: { partial: { userId: number } }): Promise<number>;
  };
  const user = (await s.findUsers({ partial: { identityKey } }))[0];
  if (!user || !s.countOutputs || !s.countTransactions) return 0;
  const outputs = await s.countOutputs({ partial: { userId: user.userId } });
  const txs = await s.countTransactions({ partial: { userId: user.userId } });
  return Math.max(1, Math.round((outputs * OUTPUT_BYTES + txs * TRANSACTION_BYTES) / 1_048_576));
}

/**
 * Move this device's cursor for the backup back when the schedule says so (see the header), unless a pass is under
 * way: that one resumes from its checkpoint, whatever a retry asks. 'started': the next pull is a pass from the start;
 * 'deep': the next pull starts DEEP_OVERLAP_MS back.
 */
export async function requestFullPass(o: FullPassRequest): Promise<FullPassPlan> {
  const wifi = o.wifi ? await o.wifi().catch(() => undefined) : undefined;
  return o.manager.runAsSync(async () => {
    const now = o.now ?? Date.now();
    const row = await syncStateFor(o.store, o.identityKey, o.readerSik);
    if (!row || typeof row.syncStateId !== 'number') return 'resuming'; // never pulled: the first pull is one
    const mark = markOf(row);
    // A pass from the start given up as stuck: none again (asked by errors or by the week) for ON_DEMAND_GAP_MS.
    const held = typeof mark.abandonedAt === 'number' && now - mark.abandonedAt < ON_DEMAND_GAP_MS;
    const onDemand = !held && (mark.due !== undefined || o.failed === true) && onDemandAllowed(mark, now);
    // A deep or heal pass whose first page hasn't merged yet counts as under way too: rewinding it again would move the
    // cursor back another 48 h on every failed pull.
    const oursPending = oursMarked(mark);
    if (passFromStart(row) || passUnderWay(row) || oursPending) {
      // A pass under way is resumed, whatever a retry asks; unless it stopped at a row it can't file and the 24 h
      // limit allows one more pass from the start.
      if (mark.due === 'unfiled' && onDemand) {
        await rewind(o.store, row, now, { onDemandAt: now });
        return 'started';
      }
      if (passFromStart(row)) {
        // A stuck pass from the start (ours) is given up, so the pulls and the tail check run again.
        const good = typeof mark.startedAt === 'number' ? lastGoodWhen(row) : undefined;
        const tail = tailUnderWay(mark) && typeof mark.tailFromWhen === 'number';
        if (good === undefined && !tail && typeof mark.startedAt === 'number') return 'resuming';
        if (!(await stuckPass(o.store, row, now))) return 'resuming';
        if (good !== undefined) {
          await abandonPass(o.store, row, good, now);
          return 'abandoned';
        }
        if (tail) {
          await abandonTail(o.store, row, { progressKey: undefined, progressSeenAt: undefined, stuckMs: undefined });
          return 'abandoned';
        }
        return 'stuck'; // a store's first pass: there is no cursor to go back to
      }
      // An incremental, deep or heal pass under way, unmoved for STUCK_PASS_MS of uptime (the extension's 8 Nov freeze,
      // for passes other than from the start): a deep or heal pass goes back to the cursor it was rewound from; a plain
      // incremental one can't be given up without skipping rows, so it is reported and keeps being retried.
      if (!(await stuckPass(o.store, row, now))) return 'resuming';
      const back = oursFromWhen(row);
      if (back !== undefined) {
        await abandonOurs(o.store, row, back, now);
        return 'abandoned';
      }
      return 'stuck';
    }
    if (onDemand) {
      await rewind(o.store, row, now, { onDemandAt: now });
      return 'started';
    }
    const fresh = () => syncStateFor(o.store, o.identityKey, o.readerSik).then((r) => r ?? row);
    // A phone remembers when it was last on Wi-Fi (at most an hourly write), and from when it has been off it.
    let wifiAt = mark.wifiAt;
    let firstAt = mark.firstAt;
    const patch: FullPassMark = {};
    if (o.phone && wifi === true && (wifiAt === undefined || now - wifiAt >= HOUR)) patch.wifiAt = wifiAt = now;
    const lastFull = typeof mark.doneAt === 'number' ? mark.doneAt : undefined;
    const fullDue = !held && (lastFull === undefined || now - lastFull >= FULL_PASS_EVERY_MS);
    if (fullDue && lastFull === undefined && firstAt === undefined)
      patch.firstAt = firstAt = now + Math.floor((o.random ?? Math.random)() * FIRST_PASS_SPREAD_MS);
    if (Object.keys(patch).length) await updateMark(o.store, row, patch);
    if (fullDue && !(lastFull === undefined && now < (firstAt ?? 0))) {
      const offWifiSince = Math.max(wifiAt ?? 0, lastFull ?? firstAt ?? now);
      const mobile = !!o.phone && wifi !== true;
      if (!mobile || now - offWifiSince >= FULL_PASS_NO_WIFI_MS) {
        if (mobile) o.onMobileData?.(await fullPassMb(o.store, o.identityKey).catch(() => 0));
        await rewind(o.store, await fresh(), now);
        return 'started';
      }
    }
    if (typeof mark.deepDoneAt !== 'number' || now - mark.deepDoneAt >= DEEP_PULL_EVERY_MS) {
      await rewindDeep(o.store, await fresh(), now);
      return 'deep';
    }
    return 'not-due';
  });
}

// ── how a merge into this device runs a pass we started ──

type Mode = 'slice' | 'defer';
const modes = new Map<string, Mode>();
const sliceStart = new Map<string, number>();
let restoring = 0;

/**
 * A restore's copy (asRestore: the move to this device's switches and pulls) is running. It holds every storage lock
 * for a whole merge, whichever store is active, so a payment never queues behind it (localFirst.ts paymentHold).
 */
export const restoreRunning = (): boolean => restoring > 0;

/**
 * Run a sync with this device store in a mode: 'slice' (a device-sync pull: it ends after FULL_PASS_SLICE_MS and the
 * next slice is asked for) or 'defer' (a heal: the same, and a deep or full pass is left to the pulls). A merge with no
 * mode (the factory's at open, an import) also leaves a deep or full pass we started to the pulls (re-check N2).
 */
export async function withFullPassMode<T>(deviceSik: string | undefined, mode: Mode, fn: () => Promise<T>) {
  if (!deviceSik) return fn();
  const prev = modes.get(deviceSik);
  modes.set(deviceSik, mode);
  sliceStart.delete(deviceSik);
  try {
    return await fn();
  } finally {
    if (prev) modes.set(deviceSik, prev);
    else modes.delete(deviceSik);
    sliceStart.delete(deviceSik);
  }
}

/** An explicit restore (services/restoreFromRemote.ts): its merges run whole, as before, whatever pass is under way. */
export async function asRestore<T>(fn: () => Promise<T>): Promise<T> {
  restoring++;
  // The restore's copy starts: the backlog mark (restoreBacklog), from this copy's own start.
  markRestore();
  let done = false;
  try {
    const r = await fn();
    done = true;
    return r;
  } finally {
    restoring--;
    // The copy went through whole (its pass from the start included): the backlog is over. One that threw leaves the
    // mark: the device-sync pulls carry the same first pass on, and restoreCaughtUp clears it when they catch up.
    if (done && !restoring) endRestoreBacklog();
  }
}

// ── the post-restore backlog (services/changeWriteAhead.ts: no push waited for before a broadcast while it runs) ──

/** The longest a restore's backlog holds the pushes before broadcasts off, from the restore's start (task 71 review). */
export const RESTORE_BACKLOG_MS = 2 * HOUR;
/**
 * One latch per wallet open (task 71 re-check): the first mark's start (ms). Every later mark in this open counts from
 * it, and once it is RESTORE_BACKLOG_MS old no mark takes effect again, so the cap holds whatever re-marks (a store that
 * still has no sync-state row on every pull, an asRestore that keeps failing). Only clearRestoreMark (the wallet's close)
 * resets it. In memory only: a restarted worker or a reopened wallet forgets it, and the pushes run as normal.
 */
let latchAt: number | undefined;
/** The backlog is on (a mark not yet ended): from latchAt. */
let restoreMarkAt: number | undefined;

/** A fresh restore's copy, or a store's first pass from the start, is starting now (`startedAt`). */
export const markRestore = (startedAt = Date.now()) => {
  if (latchAt === undefined) latchAt = startedAt;
  else if (!(Math.abs(startedAt - latchAt) < RESTORE_BACKLOG_MS)) return; // spent for this open
  restoreMarkAt ??= latchAt;
};
/** The backlog is over (copy done, caught up, stuck pass, past the cap): the latch stays spent for this open. */
const endRestoreBacklog = () => void (restoreMarkAt = undefined);
/** The wallet closed: the next open starts with no mark and a fresh latch. */
export const clearRestoreMark = () => {
  restoreMarkAt = undefined;
  latchAt = undefined;
};
/** Is a restore mark set (no store read needed when not)? */
export const restoreMarked = () => restoreMarkAt !== undefined;
/** A device-sync pull caught up with the backup (pullIntegrity afterPull: no pass under way): the backlog is over. */
export const restoreCaughtUp = () => endRestoreBacklog();

/**
 * Is a fresh restore's backlog still running? Only with a restore mark (asRestore's copy, or a store's first pass), for
 * at most RESTORE_BACKLOG_MS after it: the weekly full pass, the daily deep pull, a heal, an interrupted pull or a cursor
 * left empty (an empty backup's completed pull) never count on their own. True while the copy runs; after it, while
 * that first pass is under way and not stuck (its offsets unmoved for STUCK_PASS_MS of uptime). `row`: this device
 * store's sync state for the backup, as just read.
 */
export function restoreBacklog(row: SyncStateRow | undefined, now = Date.now(), capMs = RESTORE_BACKLOG_MS): boolean {
  const at = restoreMarkAt;
  if (at === undefined) return false;
  // Past the cap (or a clock moved back past it): the push runs again, whatever the pass is doing.
  if (!(Math.abs(now - at) < capMs)) {
    endRestoreBacklog();
    return false;
  }
  if (restoring > 0) return true; // the copy itself is running
  if (!row) return true; // the first pass has not written its row yet (still inside the cap)
  const mark = markOf(row);
  if ((mark.stuckMs ?? 0) >= STUCK_PASS_MS) return false; // reported stuck: not a backlog that is draining
  if (typeof mark.pullOkAt === 'number' && mark.pullOkAt >= at) {
    endRestoreBacklog(); // a pull caught up since the restore started
    return false;
  }
  if (passFromStart(row) || passUnderWay(row)) return true;
  endRestoreBacklog();
  return false;
}

export type PageKind = {
  /** A pass from the start (no cursor). */
  fromStart: boolean;
  /** A deep or full pass this device started (its marks): the pulls' to carry. */
  ours: boolean;
};

/** For the guard, before a page: 'stop' ends this sync here, the page not merged. A pull starts its slice's clock. */
export function beforePage(deviceSik: string, page: PageKind, now = sliceClock()): 'stop' | 'go' {
  if (restoring > 0) return 'go';
  const mode = modes.get(deviceSik);
  if (mode === 'defer' && (page.fromStart || page.ours)) return 'stop';
  if (mode === undefined && page.ours) return 'stop';
  if (mode && !sliceStart.has(deviceSik)) sliceStart.set(deviceSik, now);
  return 'go';
}

/**
 * For the guard, after a merged page: 'yield' ends this sync (its slice is used up, or an own payment is waiting; the
 * checkpoint has the page). A device-sync pull ('slice') lets a payment from the wallet's own pages go first (owner's
 * seal, 7 Nov 2026: services/ownPayments.ts); the same device-sync run carries on once it has finished.
 *
 * ⚠ WHY A PULL MAY PAUSE MID-PASS WHEN A PUSH MAY NOT (review, 7 Nov 2026; services/pushView.ts). A checkpoint's
 * offsets index the READER's rows filtered by updated_at. A push reads this device's store, which the payment writes, so
 * a paused push cycle can skip a row. A pull reads the BACKUP: the payment writes only this device's store, and this
 * device's push can't run while the pull is paused (it comes after the pull in the same run, and a Store payment's
 * pushNow waits for the running run), so the pause changes nothing the pull's offsets index. Rows other devices push to
 * the backup can land between any two pages, paused or not (there is no lock across devices); those are what the
 * 3-second slices already live with and the 15-minute overlap (PULL_OVERLAP_MS) and the daily full pass bring in. The
 * merge keeps the newer updated_at, so the payment's own rows are not overwritten by older backup copies.
 */
export function afterPage(
  deviceSik: string,
  now = sliceClock(),
  payments: Pick<OwnPaymentGate, 'waiting'> = ownPayments,
): 'yield' | 'go' {
  if (restoring > 0 || !modes.get(deviceSik)) return 'go';
  if (modes.get(deviceSik) === 'slice' && payments.waiting()) {
    paymentYieldCount++;
    return 'yield';
  }
  const start = sliceStart.get(deviceSik);
  return start !== undefined && now - start >= sliceMs ? 'yield' : 'go';
}

/** Pulls ended for an own payment so far: the device-sync pull compares it before and after to carry on at once. */
let paymentYieldCount = 0;
export const paymentYields = () => paymentYieldCount;

let sliceMs = FULL_PASS_SLICE_MS;
/** Test hook: the slice length (ms); no argument restores the default. */
export const _setFullPassSlice = (ms?: number) => void (sliceMs = ms ?? FULL_PASS_SLICE_MS);

let sliceClock: () => number = Date.now;
/**
 * Test hook: the clock a pull's slice is measured on (beforePage / afterPage); no argument restores Date.now. A test
 * can give each backup page a fixed cost on it, so what it checks is the yield decision, not how fast a loaded machine
 * merges a page.
 */
export const _setFullPassClock = (clock?: () => number) => void (sliceClock = clock ?? Date.now);

// ── a deadline on the device-sync pull (review 23, M2) ──

/** Each backup request in a device-sync pull gets this long, and the whole pull this long (then requests fail at once). */
export const PULL_CALL_MS = 20_000;
export const PULL_TOTAL_MS = 45_000;
const READER_CALLS = new Set(['makeAvailable', 'getSyncChunk', 'getSyncCheckpoint', 'findOrInsertUser']);

/**
 * The backup as a device-sync pull reads it, with a deadline on each request: a backup that stops answering fails the
 * pull in seconds (and frees the storage locks) instead of holding every read and payment until fetch gives up. A view,
 * never a change to the connection itself (a heal may be arming its own deadlines on it).
 */
export function withDeadlines<T extends object>(reader: T, callMs = PULL_CALL_MS, totalMs = PULL_TOTAL_MS): T {
  const endsAt = Date.now() + totalMs;
  return new Proxy(reader, {
    get(target, p) {
      const v = Reflect.get(target, p, target) as unknown;
      if (typeof v !== 'function') return v;
      const fn = v as (...a: unknown[]) => unknown;
      if (!READER_CALLS.has(String(p))) return fn.bind(target);
      return (...a: unknown[]) => {
        const ms = Math.max(0, Math.min(callMs, endsAt - Date.now()));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const call = Promise.resolve().then(() => fn.apply(target, a));
        call.catch(() => undefined);
        return Promise.race([
          call,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`network: the backup did not answer in time (${String(p)})`)),
              ms,
            );
          }),
        ]).finally(() => clearTimeout(timer));
      };
    },
  });
}

// ── rows that reach the backup late, with old times (services/pullTail.ts; extension, 6 Nov 2026) ──

/** How often the tail check runs (about two one-row probes per entity when nothing is missing). */
export const TAIL_CHECK_EVERY_MS = 6 * HOUR;
/** After a check the backup refused or couldn't answer: again this soon, not before every pull. */
export const TAIL_RETRY_MS = 30 * 60_000;

export type TailPlan = 'tail' | 'in-step' | 'not-due' | 'busy' | 'unknown';

/**
 * Before a device-sync pull: every TAIL_CHECK_EVERY_MS, look for backup rows this device never merged (rows another
 * copy pushed late, with times older than the cursor, which no incremental pull asks for). Found: the next pull is a
 * TAIL pass, the cursor unset and each entity's offset at its first such row, so it reads only from there in the
 * backup's insert order; when it completes the cursor is put back where it was (the inbound guard: finishTail). Never
 * while a pass is under way. The probes run outside the storage lock; the rewind is written under it. A refused or
 * failed check is tried again after TAIL_RETRY_MS.
 */
export async function requestTailPass(o: {
  manager: { runAsSync<T>(fn: (sync: unknown) => Promise<T>): Promise<T> };
  store: SyncStateStore;
  identityKey: string;
  readerSik: string;
  /** The backup as the pull reads it (its own deadlines). */
  reader: { getSyncChunk: GetSyncChunk };
  now?: number;
}): Promise<TailPlan> {
  const now = o.now ?? Date.now();
  // A deep or heal pass set to start (rewound, no page merged yet) counts as under way too.
  const busy = (r: SyncStateRow | undefined) =>
    !r || typeof r.syncStateId !== 'number' || passFromStart(r) || passUnderWay(r) || oursMarked(markOf(r));
  const row0 = await o.manager.runAsSync(() => syncStateFor(o.store, o.identityKey, o.readerSik));
  if (busy(row0)) return 'busy';
  const mark0 = markOf(row0);
  if (typeof mark0.tailCheckedAt === 'number' && now - mark0.tailCheckedAt < TAIL_CHECK_EVERY_MS) return 'not-due';
  const toSik = (o.store as { getSettings?: () => { storageIdentityKey?: string } }).getSettings?.()
    ?.storageIdentityKey;
  const found = await findTailOffsets(
    (a) => o.reader.getSyncChunk(a),
    { identityKey: o.identityKey, fromStorageIdentityKey: o.readerSik, toStorageIdentityKey: toSik ?? '' },
    mergedIds(row0!.syncMap),
    { seen: mark0.tailSeen, counts: mark0.tailCounts },
  ).catch(() => undefined);
  return o.manager.runAsSync(async () => {
    const row = await syncStateFor(o.store, o.identityKey, o.readerSik);
    if (busy(row)) return 'busy';
    if (!found) {
      // Refused (an offset cap) or unanswered: due again in TAIL_RETRY_MS.
      await updateMark(o.store, row!, { tailCheckedAt: now - TAIL_CHECK_EVERY_MS + TAIL_RETRY_MS });
      return 'unknown';
    }
    if (!found.tail) {
      // In step, or an entity too large to check (logged; the weekly full pass covers it): checked either way.
      await updateMark(o.store, row!, { tailCheckedAt: now, tailSeen: found.memo.seen, tailCounts: found.memo.counts });
      return 'in-step';
    }
    const tail = found.tail;
    await write(o.store, row!, (ss) => {
      const from = row!.when == null ? undefined : new Date(row!.when as string | Date).getTime();
      ss.when = undefined;
      const sm = ss.syncMap as unknown as Record<string, { count?: number }>;
      for (const { name, offset } of tail) if (sm[name] && typeof sm[name] === 'object') sm[name].count = offset;
      setMark(ss, {
        ...markOf(row),
        tailCheckedAt: now,
        tailStartedAt: now,
        tailFromWhen: from,
        tailSeen: found.memo.seen,
        tailCounts: found.memo.counts,
        tailUntil: found.skipped,
      });
    });
    return 'tail';
  });
}

/** A tail pass (and not a pass from the start) is under way on this sync state. */
export const tailUnderWay = (mark: FullPassMark) =>
  typeof mark.tailStartedAt === 'number' && typeof mark.startedAt !== 'number';

/**
 * A tail pass completed (the inbound guard, after the toolbox set the cursor to the newest time it has seen): the
 * cursor goes back to where it was before the pass, so a row updated meanwhile at an offset before the tail still
 * comes on the next incremental pull; recorded as a tail pass, never as a full pass. Every backup row up to the
 * highest id now in the map has been read, so a purged row's hole below it is never compared again (`tailSeen`).
 */
export const finishTail = (store: SyncStateStore, row: SyncStateRow, now = Date.now()) =>
  write(store, row, (ss) => {
    const mark = markOf(row);
    if (typeof mark.tailFromWhen === 'number') ss.when = new Date(mark.tailFromWhen);
    resetCounts(ss); // a pass ended at tailUntil stops before the toolbox's own end (which resets them)
    setMark(ss, {
      ...mark,
      tailStartedAt: undefined,
      tailFromWhen: undefined,
      tailUntil: undefined,
      tailDoneAt: now,
      tailSeen: { ...(mark.tailSeen ?? {}), ...readIds(highestIds(mergedIds(row.syncMap)), mark.tailUntil) },
    });
  });

/**
 * Only the entities a tail pass really read (those before tailUntil) are confirmed: one too large to check was cut out of
 * the pass, and confirming its highest merged id would hide every row of it this device never had, for good.
 */
const readIds = (ids: Record<string, number>, until: string | undefined): Record<string, number> => {
  const end = until ? TAIL_ENTITIES.findIndex((e) => e.name === until) : -1;
  if (end < 0) return ids;
  const read = new Set<string>(TAIL_ENTITIES.slice(0, end).map((e) => e.name));
  return Object.fromEntries(Object.entries(ids).filter(([k]) => read.has(k)));
};

/**
 * A tail pass that can't go on (it met a row whose transaction lies before the tail): the cursor back where it was and
 * the offsets reset, so it never looks like a pass under way; `patch` says what comes next (a full pass when due).
 */
export const abandonTail = (store: SyncStateStore, row: SyncStateRow, patch: FullPassMark = {}) =>
  write(store, row, (ss) => {
    const mark = markOf(row);
    if (typeof mark.tailFromWhen === 'number') ss.when = new Date(mark.tailFromWhen);
    resetCounts(ss);
    setMark(ss, { ...mark, tailStartedAt: undefined, tailFromWhen: undefined, tailUntil: undefined, ...patch });
  });
