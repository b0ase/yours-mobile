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
 *
 * It lasts as long as the payment might still be sent: a week after it was made every device gives up on it, and so does
 * this (endLocalCancels, run by the queued-send review). A device restored meanwhile has the coin as not spendable and
 * doesn't know which payment spent it, so its own give-up can't free it: this one asks the chain about it
 * and, if it is unspent, says so with a row written now.
 */
import { coinAt, inputRows, leftBehind, type InputStore, type QueueCoins } from './paymentInputs';
import { passStoreOpens, passTx } from './pushPassStore';

type Row = Record<string, unknown>;
/** The coins a cancelled payment spent, as "txid.vout" (a rebuilt store numbers its rows afresh). By the payment's txid. */
type Record_ = Record<string, string[]>;
type Store = {
  getSettings?(): { storageIdentityKey?: string } | undefined;
  findTransactions(a: { partial: Row; noRawTx?: boolean }): Promise<Row[]>;
  findOutputs(a: { partial: Row; noScript?: boolean }): Promise<Row[]>;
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

async function keep(sik: string, all: Record_): Promise<void> {
  const kept = await passTx('readwrite', (s) => s.put(all, at(sik)));
  if (kept === undefined) throw new Error('This device’s storage is full or blocked, so nothing was cancelled');
  memory.set(sik, all);
}
/** This account's own payment, as the store has it now (another account of this device may have received it). */
const paymentIn = async (st: Store, txid: string) =>
  (await st.findTransactions({ partial: { txid, isOutgoing: true }, noRawTx: true }))[0] as
    | (Row & { transactionId: number; userId: number })
    | undefined;
/** Cancelled here and nothing since: not found on chain, not made good. */
const stillCancelled = (t: Row | undefined) => t?.status === 'failed' && t.provenTxId == null;
const outpointOf = async (st: Store, o: Row): Promise<string> =>
  `${o.txid || (await st.findTransactions({ partial: { transactionId: o.transactionId }, noRawTx: true }))[0]?.txid}.${o.vout}`.toLowerCase();

/**
 * Note it BEFORE the cancel is written. Throws when it can't be kept: then nothing may be cancelled. Answers whether some
 * coin it spends isn't linked to it here (a restored device), so the cancel frees that one only when the week is over.
 */
export async function noteCancelledHere(store: object, txid: string): Promise<boolean> {
  const st = store as Store;
  const sik = sikOf(st);
  const t = await paymentIn(st, txid);
  if (!sik || !t) throw new Error('This payment can’t be cancelled here right now');
  const inputs = await inputRows(store as InputStore, t.userId, txid);
  const coins = new Set(inputs.map((i) => `${i.txid}.${i.vout}`));
  for (const o of await st.findOutputs({ partial: { spentBy: t.transactionId }, noScript: true }))
    coins.add(await outpointOf(st, o));
  await keep(sik, { ...(await load(sik)), [txid.toLowerCase()]: [...coins] });
  return inputs.some(leftBehind);
}

/**
 * Hold a coin back until the chain has been asked, linked to no payment. At the epoch, so it says nothing to the other
 * copies: at its own time it could override a device that has already asked and freed the coin.
 */
export const holdQuietly = (
  st: { updateOutput(id: number, u: Row): Promise<unknown> },
  outputId: number,
): Promise<unknown> => st.updateOutput(outputId, { spendable: false, spentBy: undefined, updated_at: new Date(0) });

type EndStore = Store & {
  findProvenTxReqs(a: { partial: Row }): Promise<{ provenTxReqId: number }[]>;
  updateProvenTxReq(id: number, u: Row): Promise<unknown>;
  updateTransaction(id: number, u: Row): Promise<unknown>;
  updateOutput(id: number, u: Row): Promise<unknown>;
  findUsers(a: { partial: Row }): Promise<{ identityKey?: string }[]>;
};
export type EndDeps = {
  /** A turn with this device's store, no sync running (WalletStorageManager.runAsStorageProvider). */
  run: <T>(fn: (store: unknown) => Promise<T>) => Promise<T>;
  /** Might the network have it? Any doubt is a yes (stuckSends.ts, the same check the give-up makes). */
  knownOnChain: (txid: string) => Promise<boolean>;
  /** Puts coins to the chain check (inboundSync.ts queueForAdmission). */
  queue: QueueCoins;
  /** How old the payment must be, and the time now. */
  after: number;
  now: number;
};
/**
 * End the cancels whose payment has its proof (it went out after all: nothing is left to do), and those whose payment is
 * a week old and unknown to the network. For these the cancel is written again as of now, so it goes to the backup like
 * any give-up, and the coins go to the chain check (inboundSync.ts admitPending), the one way a coin is freed for other
 * devices: this device may have slept while the payment's maker gave it up and spent the coin. Until the chain has said
 * plainly that a coin is unspent it isn't counted here either.
 *
 * A merge may only ever lower what is spendable (inboundSync.ts rules 2 and 3), because another copy's "spendable" can be
 * old news and a coin counted twice is money that isn't there; a coin wrongly held back is only asked about again. So
 * neither this device's word nor a backup's frees a coin on another device: each asks the chain itself.
 *
 * A payment the network has, or may have, stays as it is until the next look. Answers how many are left. Safe to repeat:
 * the record goes last, in the same turn, so a sync sees neither or both, and an app closed in between does it again.
 */
export async function endLocalCancels(d: EndDeps): Promise<number> {
  const look = await d.run(async (store) => {
    const sik = sikOf(store as Store);
    const txids = sik ? Object.keys(await load(sik)) : [];
    const out: { txid: string; made: number; proven: boolean }[] = [];
    for (const txid of txids) {
      const t = await paymentIn(store as Store, txid);
      out.push({
        txid,
        made: t ? new Date(t.created_at as string).getTime() : -Infinity,
        proven: t?.provenTxId != null,
      });
    }
    return out;
  });
  let left = 0;
  for (const { txid, made, proven } of look) {
    if (!proven && (!(d.now - made >= d.after) || (await d.knownOnChain(txid).catch(() => true)))) {
      left++;
      continue;
    }
    await d.run(async (store) => {
      const st = store as EndStore;
      const sik = sikOf(st);
      const all = sik ? await load(sik) : {};
      const coins = all[txid];
      if (!sik || !coins) return;
      const t = await paymentIn(st, txid);
      if (t && stillCancelled(t)) {
        for (const q of await st.findProvenTxReqs({ partial: { txid } }))
          await st.updateProvenTxReq(q.provenTxReqId, { status: 'invalid' });
        await st.updateTransaction(t.transactionId, { status: 'failed' });
        for (const o of await st.findOutputs({ partial: { transactionId: t.transactionId }, noScript: true }))
          await st.updateOutput(o.outputId as number, { spendable: false });
        const ask: { txid: string; vout: number }[] = [];
        for (const c of coins) {
          const [source, vout] = [c.slice(0, 64), Number(c.slice(65))];
          const row = await coinAt(st, t.userId, source, vout);
          // Spent since, or in use by another payment: that has gone as spent.
          if (!row || row.spentBy != null || row.basketId == null) continue;
          if (row.spendable === true) await holdQuietly(st, row.outputId as number);
          ask.push({ txid: source, vout });
        }
        const [user] = await st.findUsers({ partial: { userId: t.userId } });
        if (ask.length && user?.identityKey) await d.queue(store as never, user.identityKey, ask);
      }
      const { [txid]: _ended, ...rest } = all;
      await keep(sik, rest);
    });
  }
  return left;
}

/** The page as this device may hand it on (see the file comment): the same rows, the cancelled ones as they were. */
export async function withoutLocalCancels<P extends SyncPage>(store: object, page: P): Promise<P> {
  const sik = sikOf(store as Store);
  if (!sik || !(page.transactions?.length || page.outputs?.length || page.provenTxReqs?.length)) return page;
  const all = await load(sik);
  const txids = Object.keys(all);
  if (!txids.length) return page;
  const st = store as Store;
  // Only while it is still failed here: found on chain, or made good, its rows are the truth again. Always by txid, so
  // the numbers are the store's of now.
  const live = new Set<number>();
  const named = new Set<string>();
  const freed = new Map<string, number>();
  for (const txid of txids) {
    const t = await paymentIn(st, txid);
    if (!t || !stillCancelled(t)) continue;
    live.add(t.transactionId);
    named.add(txid);
    for (const c of all[txid]) freed.set(c, t.transactionId);
  }
  if (!live.size) return page;
  const old = new Date(0);
  const held = new Map<Row, number>();
  for (const o of page.outputs ?? [])
    if (o.spendable && o.spentBy == null) {
      const by = freed.get(await outpointOf(st, o));
      if (by !== undefined) held.set(o, by);
    }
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
        const by = held.get(o);
        return by === undefined ? o : { ...o, spendable: false, spentBy: by, updated_at: old };
      }),
    }),
    ...(page.provenTxReqs && {
      provenTxReqs: page.provenTxReqs.map((q) =>
        named.has(String(q.txid).toLowerCase()) ? { ...q, status: 'nosend', updated_at: old } : q,
      ),
    }),
  };
}
