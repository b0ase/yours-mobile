/**
 * Which bills were paid, and by which payment: one row for each period of an order, added and never rewritten by a
 * window that knows less. Kept in IndexedDB, not beside the orders in localStorage: a page can read localStorage a few
 * milliseconds after another page changed it and still get the old text, also while it holds a Web Lock, because each
 * browser process has its own copy. IndexedDB transactions take turns across all pages, so of two windows that want
 * the same bill one gets it, whatever either of them last read.
 *
 * A bill is taken here right before its payment is signed, the signed payment is written down before it is kept or sent,
 * and it is looked up again right before sending. The order's own place and count (pots.ts) can fall behind when another
 * window writes an older copy back; `catchUp` puts them right from here.
 */
import { clearPending, getPending, getSub, savePending, saveSub, type PendingPayment } from './pots';

/** A window that took a bill and was closed before it signed: free again after this. */
export const TAKEN_TTL_MS = 2 * 60_000;
type Row = {
  sub: string;
  period: number;
  /** The run that took it. */
  by: string;
  at: number;
  /** From here on this bill is only ever paid by this payment. Without the raw transaction once it is done. */
  p?: PendingPayment;
  /** Periods counted as paid before this one. */
  before?: number;
  done?: { at: number };
  /** false: never sent, for sure. Set right before the first time it is. */
  sent?: boolean;
  /** Never to be sent: the person said none of these. Its bills are skipped. */
  dropped?: true;
};
export type PaidBills = {
  /** Take these bills. False: another window has one of them, or one is paid. */
  take(sub: string, from: number, count: number, by: string): Promise<boolean>;
  /** Let go of what was taken and not signed. */
  free(sub: string, by: string): Promise<void>;
  /** Write a signed payment on the bills it took. False: they are no longer this run's, so it must not be sent. */
  sign(p: PendingPayment, by: string, before: number): Promise<boolean>;
  /** Right before sending: these bills are this payment's. One from before there was a list takes them now. */
  isFor(p: PendingPayment, before: number, now: number): Promise<boolean>;
  /** The person said none: what never left never will, and what is being signed isn't written. */
  drop(sub: string): Promise<void>;
  done(p: PendingPayment, now: number): Promise<void>;
  signed(sub: string): Promise<Row[]>;
};

const DB = 'bwallet-paid-bills';
const STORE = 'bills';
const WAIT_MS = 10_000;

const ask = <T>(r: IDBRequest<T>) =>
  new Promise<T>((ok, bad) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });

export const openPaidBills = (idb: Pick<IDBFactory, 'open'>): PaidBills => {
  const open = async (): Promise<IDBDatabase> => {
    const r = idb.open(DB, 1);
    r.onupgradeneeded = () => void r.result.createObjectStore(STORE, { keyPath: ['sub', 'period'] });
    return ask(r);
  };
  /** One transaction: nobody else reads or writes in between, in any window. Rejects when it isn't surely stored. */
  const inOne = async <T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => Promise<T>): Promise<T> => {
    let db: IDBDatabase | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async () => {
      // Opened each time: a phone drops a connection that was open while the app slept.
      db = await open();
      const tx = db.transaction(STORE, mode, { durability: 'strict' });
      const ended = new Promise<void>((ok, bad) => {
        tx.oncomplete = () => ok();
        tx.onerror = tx.onabort = () => bad(tx.error ?? new Error('not stored'));
      });
      ended.catch(() => undefined);
      const out = await run(tx.objectStore(STORE));
      await ended;
      return out;
    };
    const late = new Promise<never>((_, bad) => (timer = setTimeout(() => bad(new Error('no answer')), WAIT_MS)));
    try {
      return await Promise.race([work(), late]);
    } finally {
      clearTimeout(timer);
      (db as IDBDatabase | null)?.close();
    }
  };
  const rows = (s: IDBObjectStore, sub: string, from = 0, to = Infinity) =>
    ask(s.getAll(IDBKeyRange.bound([sub, from], [sub, to])) as IDBRequest<Row[]>);
  const span = (p: PendingPayment) => [p.periodIndex, p.periodIndex + p.count - 1] as const;

  return {
    take: (sub, from, count, by) =>
      inOne('readwrite', async (s) => {
        // The clock now, not when the run began: that can be minutes ago.
        const now = Date.now();
        const there = await rows(s, sub, from, from + count - 1);
        if (there.some((r) => r.p || (r.by !== by && Math.abs(now - r.at) < TAKEN_TTL_MS))) return false;
        for (let i = 0; i < count; i++) s.put({ sub, period: from + i, by, at: now } satisfies Row);
        return true;
      }),
    free: (sub, by) =>
      inOne('readwrite', async (s) => {
        for (const r of await rows(s, sub)) if (!r.p && r.by === by) s.delete([sub, r.period]);
      }),
    sign: (p, by, before) =>
      inOne('readwrite', async (s) => {
        const there = await rows(s, p.subId, ...span(p));
        if (there.length !== p.count || there.some((r) => r.p || r.by !== by)) return false;
        for (const r of there) s.put({ ...r, p, before, sent: false } satisfies Row);
        return true;
      }),
    isFor: (p, before, now) =>
      inOne('readwrite', async (s) => {
        const there = await rows(s, p.subId, ...span(p));
        if (there.some((r) => r.dropped || (r.p && r.p.txid !== p.txid))) return false;
        for (const r of there) if (r.p && !r.sent) s.put({ ...r, sent: true } satisfies Row);
        const has = new Set(there.filter((r) => r.p).map((r) => r.period));
        for (let k = p.periodIndex; k < p.periodIndex + p.count; k++)
          if (!has.has(k)) s.put({ sub: p.subId, period: k, by: p.txid, at: now, p, before, sent: true } satisfies Row);
        return true;
      }),
    drop: (sub) =>
      inOne('readwrite', async (s) => {
        for (const r of await rows(s, sub))
          if (!r.p) s.delete([sub, r.period]);
          else if (r.sent === false && !r.done) s.put({ ...r, dropped: true } satisfies Row);
      }),
    done: (p, now) =>
      inOne('readwrite', async (s) => {
        for (const r of await rows(s, p.subId, ...span(p)))
          if (r.p?.txid === p.txid && !r.done)
            s.put({ ...r, p: { ...r.p, rawTx: '' }, done: { at: now } } satisfies Row);
      }),
    signed: (sub) => inOne('readonly', async (s) => (await rows(s, sub)).filter((r) => r.p)),
  };
};

let closed = false;
/** The wallet is being removed: nothing here opens the list again, so it isn't made anew after it is deleted. */
export const closePaidBills = () => void (closed = true);
/** The list on this device. Where there is no IndexedDB every use of it rejects, and nothing is paid. */
const real = openPaidBills({
  open: (name: string, version?: number) => {
    if (closed) throw new Error('closed');
    return indexedDB.open(name, version);
  },
});
export const paidBills = (): PaidBills => real;

/**
 * Put an order's place and count right from the list, and bring back a signed payment that was written there and got no
 * further. The place only moves forward: skipped bills stay skipped, and Pause and Cancel stay as they are. Rejects when it can't be read.
 */
export const catchUp = async (bills: PaidBills, id: string): Promise<void> => {
  if (getSub(id)?.dropUnsent) await bills.drop(id);
  const all = await bills.signed(id);
  let s = getSub(id);
  if (s?.dropUnsent) s = saveSub({ ...s, dropUnsent: undefined });
  const dropped = all.filter((r) => r.dropped);
  if (dropped.some((r) => r.p?.txid === getPending(id)?.txid)) clearPending(id);
  // Its bills are skipped, also in an older copy.
  const past = Math.max(-1, ...dropped.map((r) => r.period)) + 1;
  if (s && s.periodIndex < past) s = saveSub({ ...s, periodIndex: past });
  const signed = all.filter((r) => !r.dropped);
  if (!s || !signed.length) return;
  const waiting = signed.find((r) => !r.done)?.p;
  if (waiting && !getPending(id)) savePending(waiting);
  const done = signed.filter((r) => r.done && r.p);
  const pending = getPending(id);
  if (pending && done.some((r) => r.p?.txid === pending.txid)) clearPending(id);
  if (!done.length) return;
  const last = done.reduce((a, b) => (b.period > a.period ? b : a));
  const periodIndex = Math.max(s.periodIndex, last.period + 1);
  // Exactly: an old copy can also make two windows count one payment twice. The first row knows what came before the list.
  const paidCount = (signed[0].before ?? 0) + done.length;
  if (periodIndex === s.periodIndex && paidCount === s.paidCount) return;
  const p = last.p as PendingPayment;
  const over = s.maxCount !== null && periodIndex >= s.maxCount && (s.status === 'active' || s.status === 'lowFunds');
  saveSub({
    ...s,
    periodIndex,
    paidCount,
    ...(over && !getPending(id) ? { status: 'ended' as const } : {}),
    ...((s.lastReceipt?.at ?? 0) < (last.done?.at ?? 0)
      ? {
          lastReceipt: {
            at: last.done!.at,
            txid: p.txid,
            usd: p.usd,
            sats: p.sats ?? 0,
            ...(p.to ? { to: p.to } : {}),
          },
        }
      : {}),
  });
};
