/**
 * The coins a payment spends, found from the payment's own bytes (three-device test, 30 Dec 2026).
 *
 * A device restored from a backup holds a coin a waiting payment spends as not spendable, with the link to that payment
 * dropped (inboundSync.ts rule 3). Failing the payment frees only the coins linked to it, so with the device that made it
 * lost, nobody ever counted such a coin again. When a device gives up on a payment (stuckSends.ts cancelQueued:
 * after the week, and only when the network doesn't have it), the coins it left behind
 * are put on the admission list, as a coin from a backup is (localCancel.ts endLocalCancels does the same with a cancel's coins). Nothing is freed here: admitPending decides, with every
 * check it makes for any coin (the wallet's own record and key, no other live payment using it, and the chain saying
 * plainly that it is unspent), and it changes only whether the coin can be spent, never its basket.
 *
 * Only rows this device already has: a payment's bytes name a coin, they never make one.
 */
import { Transaction } from '@bsv/sdk';

type Row = Record<string, unknown>;
export type InputStore = {
  findProvenTxReqs(a: { partial: Row }): Promise<unknown[]>;
  findTransactions(a: { partial: Row; noRawTx?: boolean }): Promise<unknown[]>;
  findOutputs(a: { partial: Row; noScript?: boolean }): Promise<unknown[]>;
  findUsers(a: { partial: Row }): Promise<unknown[]>;
};
/** inboundSync.ts queueForAdmission. */
export type QueueCoins = (store: never, identityKey: string, coins: { txid: string; vout: number }[]) => Promise<void>;
export type InputRow = { txid: string; vout: number; row: Row };

/** The one row here for a coin, or none. */
export async function coinAt(
  store: Pick<InputStore, 'findTransactions' | 'findOutputs'>,
  userId: number,
  txid: string,
  vout: number,
): Promise<Row | undefined> {
  const [t] = (await store.findTransactions({ partial: { userId, txid }, noRawTx: true })) as Row[];
  const rows = (await store.findOutputs({
    partial: { userId, vout, ...(t ? { transactionId: t.transactionId } : { txid }) },
    noScript: true,
  })) as Row[];
  return rows.length === 1 ? rows[0] : undefined;
}

/** The rows here of the coins `txid` spends. None when its bytes are missing or aren't that payment's. */
export async function inputRows(store: InputStore, userId: number, txid: string): Promise<InputRow[]> {
  const of = async (rows: Promise<unknown[]>) => ((await rows)[0] as Row | undefined)?.rawTx as number[] | undefined;
  let raw = await of(store.findProvenTxReqs({ partial: { txid } }));
  if (!raw?.length) raw = await of(store.findTransactions({ partial: { userId, txid } }));
  if (!raw?.length) return [];
  let tx: Transaction;
  try {
    tx = Transaction.fromBinary(Array.from(raw));
  } catch {
    return [];
  }
  if (tx.id('hex') !== txid.toLowerCase()) return [];
  const out: InputRow[] = [];
  for (const i of tx.inputs) {
    const source = i.sourceTXID?.toLowerCase();
    if (!source) continue;
    const row = await coinAt(store, userId, source, i.sourceOutputIndex);
    if (row) out.push({ txid: source, vout: i.sourceOutputIndex, row });
  }
  return out;
}

/** Held as not spendable, and by nothing this device knows of. */
export const leftBehind = (r: InputRow) => r.row.spendable !== true && r.row.spentBy == null && r.row.basketId != null;

/**
 * Give the coins a given-up payment left behind to the chain check, with any `linked` to it here. Asked twice, the
 * second adds nothing.
 */
export async function recheckInputs(
  store: InputStore,
  userId: number,
  txid: string,
  queue: QueueCoins,
  linked: { txid: string; vout: number }[] = [],
) {
  const coins = [
    ...(await inputRows(store, userId, txid)).filter(leftBehind).map((r) => ({ txid: r.txid, vout: r.vout })),
    ...linked,
  ];
  if (!coins.length) return;
  const [user] = (await store.findUsers({ partial: { userId } })) as { identityKey?: string }[];
  if (user?.identityKey) await queue(store as never, user.identityKey, coins);
}
