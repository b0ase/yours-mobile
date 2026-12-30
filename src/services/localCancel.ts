/**
 * A payment another device of this account made, cancelled by a person on this one (stuckSends.ts
 * resolveUnsent): it stays cancelled here only (review, 30 Dec 2026).
 *
 * The device that made it may still send it. A cancel that travelled reached the others as "failed", and they freed the
 * coins it spends while it could still land. So what the cancel writes here (the payment failed, its request invalid,
 * the coins it spent free again) never leaves this device: every sync page, repair and backup file carries those rows as
 * they were before, "sending" with its coins spoken for, and with the epoch as their time, so a copy that already has them
 * keeps its own. The device that made it says when it has failed, and proof on chain settles it anywhere
 * (inboundSync.ts settleTx).
 *
 * Only that much is held back. A coin freed here and then spent by a payment of this device's goes as spent; the payment
 * found on chain after all goes as found.
 */
import { passStoreOpens, passTx } from './pushPassStore';

type Row = Record<string, unknown>;
/** The cancelled payment's row here, and the coins it spent. */
type Cancelled = { transactionId: number; coins: number[] };
type Record_ = Record<string, Cancelled>;
type Store = {
  getSettings?(): { storageIdentityKey?: string } | undefined;
  findTransactions(a: { partial: Row; noRawTx?: boolean }): Promise<{ transactionId?: number }[]>;
  findOutputs(a: { partial: Row; noScript?: boolean }): Promise<{ outputId?: number }[]>;
};
export type SyncPage = { transactions?: Row[]; outputs?: Row[]; provenTxReqs?: Row[] };

const memory = new Map<string, Record_>();
const at = (sik: string) => `cancelled-here|${sik}`;
const sikOf = (s: Store): string | undefined => {
  try {
    return s.getSettings?.()?.storageIdentityKey;
  } catch {
    return undefined; // not open
  }
};
async function load(sik: string): Promise<Record_> {
  const m = memory.get(sik);
  if (m) return m;
  // A record that can't be read is an error: a page sent without it could free the coins everywhere.
  if (!(await passStoreOpens())) throw new Error('This device’s own notes can’t be read right now');
  const r =
    (await passTx<Record_ | undefined>('readonly', (s) => s.get(at(sik)) as IDBRequest<Record_ | undefined>)) ?? {};
  memory.set(sik, r);
  return r;
}

/** Test hook: a relaunch (the kept record stays). */
export const _forgetLocalCancels = () => memory.clear();

/** Note it BEFORE the cancel is written. Throws when it can't be kept: then nothing may be cancelled. */
export async function noteCancelledHere(store: object, txid: string): Promise<void> {
  const st = store as Store;
  const sik = sikOf(st);
  const [t] = await st.findTransactions({ partial: { txid }, noRawTx: true });
  if (!sik || typeof t?.transactionId !== 'number') throw new Error('This payment can’t be cancelled here right now');
  const coins = (await st.findOutputs({ partial: { spentBy: t.transactionId }, noScript: true }))
    .map((o) => o.outputId)
    .filter((x): x is number => typeof x === 'number');
  const all = { ...(await load(sik)), [txid.toLowerCase()]: { transactionId: t.transactionId, coins } };
  const kept = await passTx('readwrite', (s) => s.put(all, at(sik)));
  if (kept === undefined) throw new Error('This device’s storage is full or blocked, so nothing was cancelled');
  memory.set(sik, all);
}

/** The page as this device may hand it on (see the file comment): the same rows, the cancelled ones as they were. */
export async function withoutLocalCancels<P extends SyncPage>(store: object, page: P): Promise<P> {
  const sik = sikOf(store as Store);
  if (!sik || !(page.transactions?.length || page.outputs?.length || page.provenTxReqs?.length)) return page;
  const all = await load(sik);
  const txids = Object.keys(all);
  if (!txids.length) return page;
  const st = store as Store;
  // Only while it is still failed here: found on chain, or made good, its rows are the truth again.
  const live = new Map<number, string>();
  const freed = new Map<number, number>();
  for (const txid of txids) {
    const { transactionId, coins } = all[txid];
    const [t] = (await st.findTransactions({ partial: { transactionId }, noRawTx: true })) as Row[];
    if (t?.status !== 'failed' || t.provenTxId != null) continue;
    live.set(transactionId, txid);
    for (const c of coins) freed.set(c, transactionId);
  }
  if (!live.size) return page;
  const old = new Date(0);
  const named = new Set(live.values());
  return {
    ...page,
    ...(page.transactions && {
      transactions: page.transactions.map((t) =>
        live.has(t.transactionId as number) ? { ...t, status: 'sending', updated_at: old } : t,
      ),
    }),
    ...(page.outputs && {
      outputs: page.outputs.map((o) => {
        if (live.has(o.transactionId as number)) return { ...o, updated_at: old };
        const by = freed.get(o.outputId as number);
        return by !== undefined && o.spendable && o.spentBy == null
          ? { ...o, spendable: false, spentBy: by, updated_at: old }
          : o;
      }),
    }),
    ...(page.provenTxReqs && {
      provenTxReqs: page.provenTxReqs.map((q) =>
        named.has(String(q.txid).toLowerCase()) ? { ...q, status: 'nosend', updated_at: old } : q,
      ),
    }),
  };
}
