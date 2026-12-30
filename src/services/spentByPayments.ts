/**
 * The coins a payment made on another device spends, marked spent on this one from the payment's own bytes (comparing two
 * devices of one account, 30 Dec 2026: a payment and its change had arrived while the coin it spends still counted here,
 * until the coin check).
 *
 * The backup's row for such a coin says so too, but it is merged only when its time is later than this device's row, and
 * it may not be in the backup at all: a clock, or any write to the coin here, is enough to lose it. The bytes hash to the
 * payment's txid, so they need no time.
 *
 * Which payments: those new to this device, and those a page brings as completed. One held here already and still
 * unconfirmed is left alone when its rows come again: the network may have dropped it, and the coin check may have given
 * its coin back since. One held here as failed (cancelled, given up on, refused) never counts.
 *
 * A coin is marked at its own time, so it says nothing to the other copies. One that another payment here is still using
 * is left to that payment, and noted: should that one fail, the coin goes to the synced payment, in the same write that
 * would have freed it. If the synced payment is given up on, its coins go to the chain check (inboundSync.ts settleTx).
 *
 * The payments still to do are written down before the page is merged and crossed off once done, so an app closed in
 * between does them at the next sync. Doing one twice changes nothing.
 */
import { Transaction } from '@bsv/sdk';
import { coinAt } from './paymentInputs';
import { passTx } from './pushPassStore';

type Row = Record<string, unknown>;
type Bytes = number[] | Uint8Array;
type Trx = unknown;
export type MarkStore = {
  getSettings?(): { storageIdentityKey?: string } | undefined;
  findUsers(a: { partial: { identityKey: string } }): Promise<{ userId: number }[]>;
  findTransactions(a: Row & { partial: Row; noRawTx?: boolean; trx?: Trx }): Promise<Row[]>;
  findOutputs(a: Row & { partial: Row; noScript?: boolean; trx?: Trx }): Promise<Row[]>;
  getProvenOrRawTx?(txid: string): Promise<{ rawTx?: Bytes; proven?: { rawTx?: Bytes } }>;
  updateOutput?(id: number, update: Row, trx?: Trx): Promise<unknown>;
  transaction?<T>(scope: (trx: Trx) => Promise<T>): Promise<T>;
};

/** A payment made here or elsewhere whose coins may still come free, if it fails. */
const UNSETTLED = ['nosend', 'unsigned', 'unprocessed', 'sending', 'unproven', 'nonfinal', 'unfail'];
const counts = (status: unknown) => typeof status === 'string' && status !== 'failed' && status !== 'unfail';

async function inputsOf(store: MarkStore, userId: number, txid: string) {
  const got = await store.getProvenOrRawTx?.(txid).catch(() => undefined);
  let raw = got?.rawTx ?? got?.proven?.rawTx;
  if (!raw?.length) raw = (await store.findTransactions({ partial: { userId, txid } }))[0]?.rawTx as Bytes | undefined;
  if (!raw?.length) return undefined;
  try {
    const tx = Transaction.fromBinary(Array.from(raw));
    if (tx.id('hex') !== txid.toLowerCase()) return undefined;
    const coins = tx.inputs
      .filter((i) => i.sourceTXID)
      .map((i) => ({ txid: i.sourceTXID!.toLowerCase(), vout: i.sourceOutputIndex }));
    return { coins, bytes: raw.length };
  } catch {
    return undefined;
  }
}

export type Marked = {
  /** Coins marked spent. */
  n: number;
  /** Its coins another unsettled payment here is using ("txid.vout"). */
  held: string[];
  /** The size of what was read, for a caller doing many. */
  bytes?: number;
  /** The payment, or its bytes, aren't here yet. */
  missing?: true;
};

/** Mark the coins `txid` spends that this device still counts. One write, as things are at that moment. */
export async function markInputs(store: MarkStore, userId: number, txid: string): Promise<Marked> {
  const none: Marked = { n: 0, held: [] };
  if (!store.updateOutput) return none;
  const [seen] = await store.findTransactions({ partial: { userId, txid }, noRawTx: true });
  if (!seen) return { ...none, missing: true };
  if (!counts(seen.status)) return none;
  const read = await inputsOf(store, userId, txid);
  if (!read) return { ...none, missing: true };
  const look = async (write: boolean, trx?: Trx): Promise<Marked> => {
    const st: Pick<MarkStore, 'findTransactions' | 'findOutputs'> = {
      findTransactions: (a) => store.findTransactions({ ...a, trx }),
      findOutputs: (a) => store.findOutputs({ ...a, trx }),
    };
    const out: Marked = { n: 0, held: [], bytes: read.bytes };
    const [t] = await st.findTransactions({ partial: { userId, txid }, noRawTx: true });
    if (typeof t?.transactionId !== 'number' || !counts(t.status)) return out;
    for (const i of read.coins) {
      const row = await coinAt(st, userId, i.txid, i.vout);
      if (typeof row?.outputId !== 'number') continue;
      if (row.spentBy != null) {
        if (row.spentBy === t.transactionId) continue;
        const [by] = await st.findTransactions({ partial: { transactionId: row.spentBy }, noRawTx: true });
        if (UNSETTLED.includes(String(by?.status))) out.held.push(`${i.txid}.${i.vout}`);
      } else if (row.spendable === true) {
        if (write)
          await store.updateOutput!(
            row.outputId,
            {
              spendable: false,
              spentBy: t.transactionId,
              ...(row.updated_at ? { updated_at: row.updated_at } : {}),
            },
            trx,
          );
        out.n++;
      }
    }
    return out;
  };
  // Most payments have nothing to mark: read first, and open a write only for one that has.
  const now = await look(false);
  if (!now.n) return now;
  return store.transaction ? store.transaction((trx) => look(true, trx)) : look(true);
}

// ── what is still to do ──

type Note = { at: number; held?: string[] };
type Notes = Record<string, Note>;
const memory = new Map<string, Notes>();
/** A payment whose bytes never came is dropped after this: the coin check has long had its coins. */
const KEEP_MS = 7 * 24 * 3_600_000;
const sikOf = (s: MarkStore): string | undefined => {
  try {
    return s.getSettings?.()?.storageIdentityKey;
  } catch {
    return undefined; // not open
  }
};
const at = (sik: string, identityKey: string) => `to-mark|${sik}|${identityKey}`;

/** Read this device's notes into memory: at wallet open, so a payment that fails before the first sync finds them. */
export async function loadToMark(sik: string, identityKey: string): Promise<Notes> {
  const key = at(sik, identityKey);
  const had = memory.get(key);
  if (had) return had;
  const kept = await passTx<Notes | undefined>('readonly', (s) => s.get(key) as IDBRequest<Notes | undefined>).catch(
    () => undefined,
  );
  // Another caller may have read, and changed, them meanwhile.
  const now = memory.get(key) ?? kept ?? {};
  memory.set(key, now);
  return now;
}
async function saveToMark(sik: string, identityKey: string, notes: Notes) {
  const key = at(sik, identityKey);
  memory.set(key, notes);
  await passTx('readwrite', (s) => (Object.keys(notes).length ? s.put(notes, key) : s.delete(key)) as IDBRequest);
}
/** Test hook: a relaunch (what was written down stays). */
export const _forgetToMark = () => {
  memory.clear();
  noCoins.clear();
};

/** Stores with no coin to mark: known until a coin is written spendable (inboundSync.ts hookWrites). */
const noCoins = new Set<string>();
export const noteSpendable = (sik: string | undefined, row: Row | undefined) => {
  if (sik && row?.spendable === true) noCoins.delete(sik);
};
/** Any coin here that a synced payment could be spending: one that counts, or one an unsettled payment is using. */
async function anyCoins(store: MarkStore, sik: string, userId: number): Promise<boolean> {
  if (!noCoins.has(sik)) {
    noCoins.add(sik); // first: a coin written while this reads takes it off again
    const [coin] = await store.findOutputs({ partial: { spendable: true }, noScript: true, paged: { limit: 1 } });
    if (coin) noCoins.delete(sik);
  }
  if (!noCoins.has(sik)) return true;
  for (const status of UNSETTLED)
    for (const t of await store.findTransactions({ partial: { userId, status }, noRawTx: true }))
      if ((await store.findOutputs({ partial: { spentBy: t.transactionId }, noScript: true })).length) return true;
  return false;
}

type Page = { transactions?: { transactionId?: number; txid?: string | null; status?: string }[] };

/**
 * Before a page is merged: write down the payments it brings whose coins are to be marked. `newTx`: the backup's ids of
 * those new to this device. A pass from the start sends every payment there is, so there only the new ones. A payment
 * the page calls failed is crossed off: whether it failed is the chain's to say (settleTx, which marks its coins if not).
 */
export async function noteToMark(
  store: MarkStore,
  identityKey: string,
  page: Page,
  newTx: readonly number[] | undefined,
  fromStart: boolean,
): Promise<void> {
  const sik = sikOf(store);
  if (!sik) return;
  const isNew = new Set(newTx ?? []);
  const add: string[] = [];
  const failed: string[] = [];
  for (const t of page.transactions ?? []) {
    if (!t?.txid) continue;
    const txid = t.txid.toLowerCase();
    if (t.status === 'failed') failed.push(txid);
    else if (isNew.has(t.transactionId as number) || (!fromStart && t.status === 'completed')) add.push(txid);
  }
  if (!add.length && !failed.length) return;
  const notes = await loadToMark(sik, identityKey);
  const drop = failed.filter((x) => notes[x]);
  const more = add.filter((x) => !notes[x]);
  if (!drop.length && !more.length) return;
  // Safe to skip for a coin on this same page: a new coin never arrives counted, and only the chain check can count it.
  const [user] = more.length ? await store.findUsers({ partial: { identityKey } }) : [];
  const fresh = user && (await anyCoins(store, sik, user.userId)) ? more : [];
  if (!drop.length && !fresh.length) return;
  const next = { ...notes };
  for (const x of drop) delete next[x];
  for (const x of fresh) next[x] = { at: Date.now() };
  await saveToMark(sik, identityKey, next);
}

/** Write down a payment whose coins another unsettled payment here is using: they go to it if that one fails. */
export async function keepHeld(store: MarkStore, identityKey: string, txid: string, held: string[]): Promise<void> {
  const sik = sikOf(store);
  if (!sik || !held.length) return;
  const notes = await loadToMark(sik, identityKey);
  await saveToMark(sik, identityKey, { ...notes, [txid.toLowerCase()]: { at: Date.now(), held } });
}

/** After a page is merged: mark what is written down, and cross off what is done. Answers how many coins it marked. */
export async function markNoted(store: MarkStore, identityKey: string): Promise<number> {
  const sik = sikOf(store);
  if (!sik) return 0;
  const notes = await loadToMark(sik, identityKey);
  const txids = Object.keys(notes);
  if (!txids.length) return 0;
  const [user] = await store.findUsers({ partial: { identityKey } });
  if (!user) return 0;
  let n = 0;
  const next: Notes = {};
  for (const txid of txids) {
    const r = await markInputs(store, user.userId, txid);
    n += r.n;
    if (r.held.length) next[txid] = { at: notes[txid].at, held: r.held };
    else if (r.missing && Date.now() - notes[txid].at < KEEP_MS) next[txid] = { at: notes[txid].at };
  }
  if (JSON.stringify(next) !== JSON.stringify(notes)) await saveToMark(sik, identityKey, next);
  return n;
}

/**
 * A payment here has just failed and its coins were freed, in `trx`: one that a synced payment also spends goes to that
 * payment instead, before anything can see it free. Reads only what is in memory and this store: a wait on anything else
 * would end the write.
 */
export async function passOnFreed(store: MarkStore, trx: Trx): Promise<void> {
  const sik = sikOf(store);
  if (!sik || !store.updateOutput) return;
  const st: Pick<MarkStore, 'findTransactions' | 'findOutputs'> = {
    findTransactions: (a) => store.findTransactions({ ...a, trx }),
    findOutputs: (a) => store.findOutputs({ ...a, trx }),
  };
  for (const [key, notes] of memory) {
    if (!key.startsWith(`to-mark|${sik}|`)) continue;
    for (const [txid, { held }] of Object.entries(notes)) {
      if (!held?.length) continue;
      for (const t of await st.findTransactions({ partial: { txid }, noRawTx: true })) {
        if (!counts(t.status)) continue;
        for (const o of held) {
          const row = await coinAt(st, t.userId as number, o.slice(0, 64), Number(o.slice(65)));
          if (typeof row?.outputId === 'number' && row.spendable === true && row.spentBy == null)
            await store.updateOutput(row.outputId, { spendable: false, spentBy: t.transactionId }, trx);
        }
      }
    }
  }
}

// ── payments that arrived before this was here ──

export const OLD_PAYMENTS_MS = 30 * 24 * 3_600_000;
export type OldPaymentsDeps = {
  identityKey: string;
  /** A turn with this device's store, no sync running (WalletStorageManager.runAsStorageProvider). */
  run: <T>(fn: (store: unknown) => Promise<T>) => Promise<T>;
  kv: { get(k: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<unknown> };
  /** The wallet was locked, or another account opened, or this device's store isn't the one in use. */
  stopped: () => boolean;
  /** A payment is waiting for the store. */
  busy?: () => boolean;
  pause?: (ms: number) => Promise<unknown>;
  /** Payments a turn, at most… */
  batch?: number;
  /** …and their bytes: a turn ends with the payment that passes this (one with media can be megabytes). */
  batchBytes?: number;
};
const oldKey = (identityKey: string) => `bwxOldPaymentsMarked:${identityKey}`;

/**
 * Once per account: the same marking over the payments of the last 30 days this device already holds, for coins left
 * counting before it was here. Every coin they spend, tokens too. Its own records only, nothing asked of the network, a few
 * payments a turn. Stopped, it goes on from there next time; "done" is written only at the end.
 *
 * Only payments with their proof. For one still unconfirmed these records can't say whether the network dropped it and the
 * coin check has since given its coin back; its coins are marked when it is confirmed, or by the coin check.
 */
export async function markOldPaymentsOnce(d: OldPaymentsDeps): Promise<{ finished: boolean; marked: number }> {
  const key = oldKey(d.identityKey);
  const pause = d.pause ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let marked = 0;
  const state = (await d.kv.get(key))?.[key] as { done?: number; after?: number } | undefined;
  if (state?.done) return { finished: true, marked };
  const no = () => ({ finished: false, marked });
  const wait = async () => {
    while (!d.stopped() && d.busy?.()) await pause(500);
    return d.stopped();
  };
  if (await wait()) return no();
  const found = await d.run(async (s) => {
    const store = s as MarkStore;
    const [user] = await store.findUsers({ partial: { identityKey: d.identityKey } });
    if (!user) return undefined;
    const rows = (await store.findTransactions({
      partial: { userId: user.userId, status: 'completed' },
      from: new Date(Date.now() - OLD_PAYMENTS_MS),
      noRawTx: true,
    })) as { transactionId: number; txid?: string | null; provenTxId?: number | null }[];
    return {
      userId: user.userId,
      rows: rows
        .filter((t) => t.txid && t.provenTxId != null && t.transactionId > (state?.after ?? 0))
        .sort((a, b) => a.transactionId - b.transactionId),
    };
  });
  if (!found) return no();
  for (let i = 0; i < found.rows.length; ) {
    if (await wait()) return no();
    const first = i;
    const all = await d.run(async (s) => {
      let bytes = 0;
      while (i < found.rows.length && i - first < (d.batch ?? 10) && bytes < (d.batchBytes ?? 200_000)) {
        if (d.stopped()) return false;
        const t = found.rows[i];
        const m = await markInputs(s as MarkStore, found.userId, t.txid!);
        marked += m.n;
        await keepHeld(s as MarkStore, d.identityKey, t.txid!, m.held);
        bytes += m.bytes ?? 0;
        i++;
      }
      return true;
    });
    if (!all) return no();
    await d.kv.set({ [key]: { after: found.rows[i - 1].transactionId } });
    await pause(50);
  }
  if (d.stopped()) return no();
  await d.kv.set({ [key]: { done: Date.now() } });
  return { finished: true, marked };
}
