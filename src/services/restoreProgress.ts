/**
 * What the balance card says while a restored wallet is copied from the backup to this device (owner's restore of
 * 19 Nov 2026: about 30 minutes of "$0.00 Couldn't refresh" before the $0.95 showed).
 *
 * Before the copy starts, the backup's own spendable total is read once (a few bounded requests) and shown as
 * "Arriving: $X". DISPLAY ONLY: this module has no path to coin selection, the
 * headline balance or any spend; the number lives here and in the card's lines, nowhere else. While the copy runs the
 * card also shows "Loading your wallet: N of M"; when the copy and the coin checks are done the view is
 * cleared and the real balance is all that is left.
 */

export type RestoreView = {
  /** 'copying': rows are coming across; 'checking': the copy is in, the coin checks are running. */
  phase: 'copying' | 'checking';
  /** What the backup says is spendable (satoshis). Never spendable here until the copy is verified. */
  arrivingSats: number;
  done: number;
  total: number;
};

let view: RestoreView | null = null;

export const getRestoreView = (): RestoreView | null => (view ? { ...view } : null);
export const setRestoreView = (v: RestoreView | null) => void (view = v ? { ...v } : null);
export const clearRestoreView = () => void (view = null);

/** Progress as the rows arrive; `done` never passes `total` and never goes back. */
export const noteRestoreProgress = (done: number, total?: number) => {
  if (!view) return;
  const t = total !== undefined ? Math.max(0, Math.floor(total)) : view.total;
  view = { ...view, total: t, done: Math.max(view.done, Math.min(Math.max(0, Math.floor(done)), t)) };
};

/** Bounded reads of the backup's listing: the page size and a deadline on each request. */
export const PREVIEW_PAGE = 500;
/** 8 s was too tight for 1Sat's backup at busy times (F-485 to F-536: "the wallet listing did not answer in 8 s"). */
export const PREVIEW_CALL_MS = 15_000;

/**
 * Reads of the backup (the listing, a page of the copy) are tried this many times in all, with these waits between:
 * one slow answer from 1Sat no longer fails the whole move and sends it into backoff. Reads only, so a retry is safe.
 */
export const BACKUP_READ_TRIES = 3;
export const BACKUP_READ_WAITS_MS: readonly number[] = [1_000, 3_000];

/** `call` again after a failure, up to `tries` in all; the last failure is thrown as it came. */
export async function retryRead<T>(
  call: () => Promise<T>,
  o: { tries?: number; waitsMs?: readonly number[] } = {},
): Promise<T> {
  const tries = Math.max(1, o.tries ?? BACKUP_READ_TRIES);
  const waits = o.waitsMs ?? BACKUP_READ_WAITS_MS;
  for (let i = 1; ; i++) {
    try {
      return await call();
    } catch (e) {
      if (i >= tries) throw e;
      const ms = waits[Math.min(i - 1, waits.length - 1)] ?? 0;
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    }
  }
}

/** Methods boundCopyRequests has given their own deadline and retries: boundRemoteCalls leaves them alone. */
const selfBounded = new WeakSet<object>();

/** Reject if `p` has not settled in `ms` (the late answer is ignored). */
export const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  p.catch(() => undefined);
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`network: ${what} did not answer in ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** The two lines the card shows while `v` is set (the text of the caller's `fmt` for the amount). */
export function restoreLines(
  v: RestoreView | null | undefined,
  fmt: (sats: number) => string,
  o: { hideAmounts?: boolean } = {},
): ({ kind: 'arriving'; text: string; sats: number } | { kind: 'progress'; text: string })[] {
  if (!v) return [];
  const out: ({ kind: 'arriving'; text: string; sats: number } | { kind: 'progress'; text: string })[] = [];
  const sats = Math.max(0, Math.round(v.arrivingSats || 0));
  if (!o.hideAmounts && sats > 0) out.push({ kind: 'arriving', text: `Arriving: ${fmt(sats)}`, sats });
  out.push({
    kind: 'progress',
    text:
      v.phase === 'checking' || v.total <= 0
        ? 'Loading your wallet: checking your coins'
        : `Loading your wallet: ${v.done} of ${v.total}`,
  });
  return out;
}

type ChunkStore = { getSyncChunk?: (args: Record<string, unknown>) => Promise<unknown> };

/**
 * While a copy runs: every request for a page of the backup gets a smaller page and a deadline, and each page that
 * arrives moves the progress. Patches the store's own method and puts it back (the returned function), whatever
 * happens. A page that does not come in time fails the copy in seconds instead of holding it for minutes; the caller's
 * retry (the move's backoff) starts again from the checkpoint the toolbox keeps.
 */
export function boundCopyRequests(
  store: ChunkStore,
  o: {
    maxItems?: number;
    callMs?: number;
    onRows?: (rows: number) => void;
    /** Each page is tried this many times (retryRead); default BACKUP_READ_TRIES. */
    tries?: number;
    waitsMs?: readonly number[];
  },
): () => void {
  const orig = store.getSyncChunk;
  if (typeof orig !== 'function') return () => undefined;
  const maxItems = o.maxItems ?? 100;
  const callMs = o.callMs ?? 20_000;
  const bounded = (args: Record<string, unknown>) =>
    retryRead(
      () =>
        withTimeout(
          Promise.resolve().then(() =>
            orig.call(store, { ...args, maxItems: Math.min(Number(args?.maxItems) || maxItems, maxItems) }),
          ),
          callMs,
          'the backup (getSyncChunk)',
        ),
      { tries: o.tries, waitsMs: o.waitsMs },
    ).then((chunk) => {
      o.onRows?.(rowsIn(chunk));
      return chunk;
    });
  selfBounded.add(bounded);
  store.getSyncChunk = bounded;
  return () => {
    store.getSyncChunk = orig;
  };
}

/** Outputs and transactions in a sync chunk (the two the card counts). */
export const rowsIn = (chunk: unknown): number => {
  const c = chunk as { outputs?: unknown[]; transactions?: unknown[] } | null | undefined;
  return (
    (Array.isArray(c?.outputs) ? c.outputs.length : 0) + (Array.isArray(c?.transactions) ? c.transactions.length : 0)
  );
};

/** The backup calls a move's switch or pull makes: each gets a deadline while the move runs (boundRemoteCalls). */
export const REMOTE_CALLS = [
  'makeAvailable',
  'setActive',
  'findOrInsertUser',
  'findOrInsertSyncStateAuth',
  'processSyncChunk',
  'getSyncChunk',
] as const;
/** Per backup call in a move: generous (a push page can be large), never for ever. */
export const REMOTE_CALL_MS = 60_000;

/**
 * While a move's switch or pull runs (it holds every storage lock): every call it makes to a backup store gets a
 * deadline (RB, 6 Dec 2026: a payment waited on "sending" for ever with nothing broadcast). Before, only the copy's
 * page reads had one (boundCopyRequests); the second pull, the push of this device's records to the backup when the
 * backup is made active again, and the switch's own setActive could wait on a stalled backup for as long as fetch
 * did, holding the storage the whole time. A call that runs out fails the move with a plain reason (the move's backoff
 * and the wallet home notice take it from there). Patches the store's own methods and puts them back (the returned
 * function), whatever happens.
 */
export function boundRemoteCalls(store: object, o: { callMs?: number; methods?: readonly string[] } = {}): () => void {
  const s = store as Record<string, unknown>;
  const callMs = o.callMs ?? REMOTE_CALL_MS;
  const undo: (() => void)[] = [];
  for (const m of o.methods ?? REMOTE_CALLS) {
    const orig = s[m];
    // (a copy page already has its deadline per try and its retries: an outer one would cut the retries short)
    if (typeof orig !== 'function' || selfBounded.has(orig)) continue;
    const own = Object.prototype.hasOwnProperty.call(s, m);
    const fn = orig as (...a: unknown[]) => unknown;
    s[m] = (...a: unknown[]) =>
      withTimeout(
        Promise.resolve().then(() => fn.apply(store, a)),
        callMs,
        `the backup (${m})`,
      );
    undo.push(() => {
      if (own) s[m] = orig;
      else delete s[m];
    });
  }
  return () => {
    for (const f of undo.reverse()) f();
  };
}
