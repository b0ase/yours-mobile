/**
 * The evidence for releasing a seal refused as a double spend (owner's iPhone, 7 Dec 2026, chat/nativeSeal.ts
 * sealTxsDead): this wallet's own signed transaction for a txid, and who spent each of its inputs on chain.
 *
 * A payment the network refused as a double spend is marked 'failed' by the toolbox, which releases its inputs
 * (spentBy cleared), so listActions can no longer name them, and the chain's services never had it, so no BEEF. Its
 * signed bytes stay in the store's proven_tx_reqs row (the transactions row's rawTx is cleared at commit: wallet-toolbox
 * 2.14.5 processAction transactionUpdate `rawTx: undefined`). They are read here, for THIS user's transactions only,
 * whatever the status, and each input is asked of WhatsOnChain (mempool or mined).
 *
 * Fail closed: a store that isn't the active one, a txid this user doesn't hold, bytes that don't hash to the txid →
 * null. An input whose lookup throws is left out of `spenders` (the caller reads a missing answer as "can't tell").
 * Read only: nothing is written.
 */
import { Transaction, Utils } from '@bsv/sdk';

const TXID = /^[0-9a-f]{64}$/;

export type SealTxSpendsStorage = {
  isActiveStorageProvider(): boolean;
  getAuth(mustBeActive?: boolean): Promise<{ userId?: number }>;
  runAsStorageProvider<T>(
    f: (sp: {
      findTransactions(a: {
        partial: { userId?: number; txid?: string };
        noRawTx?: boolean;
      }): Promise<{ txid?: string; rawTx?: number[] }[]>;
      findProvenTxReqs(a: { partial: { txid?: string } }): Promise<{ txid?: string; rawTx?: number[] }[]>;
    }) => Promise<T>,
  ): Promise<T>;
};

/** WhatsOnChain's spender of one outpoint ("txid_vout"): null when unspent (404); throws when it can't tell. */
export type SpenderOf = (outpoint: string) => Promise<{ txid: string; confirmed: boolean } | null>;

export interface SealTxSpends {
  /** The signed transaction, hex. */
  rawTx: string;
  /** Per input outpoint ("txid_vout"): its spender, or null while unspent. Missing: the lookup couldn't tell. */
  spenders: Record<string, { txid: string; mined: boolean } | null>;
}

/** This user's own signed transaction for `txid`, from the active store (any status), or null. Throws on a store fault. */
export async function ownSignedTx(storage: SealTxSpendsStorage, txid: string): Promise<number[] | null> {
  const t = String(txid ?? '').toLowerCase();
  if (!TXID.test(t)) throw new Error('not a txid');
  if (!storage.isActiveStorageProvider()) throw new Error("this device's store is not the active one");
  const { userId } = await storage.getAuth(true);
  if (userId === undefined) throw new Error('no user in the active store');
  const raw = await storage.runAsStorageProvider(async (sp) => {
    // Only a transaction of THIS user: proven_tx_reqs are shared by every user of the store.
    const mine = await sp.findTransactions({ partial: { userId, txid: t } });
    if (!mine.length) return null;
    const own = mine.find((m) => Array.isArray(m.rawTx) && m.rawTx.length)?.rawTx;
    if (own) return own;
    const reqs = await sp.findProvenTxReqs({ partial: { txid: t } });
    return reqs.find((r) => Array.isArray(r.rawTx) && r.rawTx.length)?.rawTx ?? null;
  });
  if (!raw) return null;
  try {
    return Transaction.fromBinary(raw).id('hex') === t ? raw : null;
  } catch {
    return null;
  }
}

/** The evidence for one txid (see the file note). Null when the transaction can't be had. Never throws. */
export async function sealTxSpends(
  storage: SealTxSpendsStorage,
  txid: string,
  spenderOf: SpenderOf,
): Promise<SealTxSpends | null> {
  let raw: number[] | null;
  try {
    raw = await ownSignedTx(storage, txid);
  } catch {
    return null;
  }
  if (!raw) return null;
  let tx: Transaction;
  try {
    tx = Transaction.fromBinary(raw);
  } catch {
    return null;
  }
  const spenders: SealTxSpends['spenders'] = {};
  for (const i of tx.inputs) {
    const src = (i.sourceTXID ?? '').toLowerCase();
    if (!TXID.test(src)) continue; // left out: "can't tell"
    const op = `${src}_${i.sourceOutputIndex}`;
    try {
      const w = await spenderOf(op);
      if (w === null) spenders[op] = null;
      else if (w && typeof w.txid === 'string' && TXID.test(w.txid.toLowerCase()) && typeof w.confirmed === 'boolean')
        spenders[op] = { txid: w.txid.toLowerCase(), mined: w.confirmed };
      // Any other shape: left out ("can't tell").
    } catch {
      /* left out: "can't tell" */
    }
  }
  return { rawTx: Utils.toHex(raw), spenders };
}
