import { Transaction } from '@bsv/sdk';
import { readRun } from './runIdentify';

/**
 * Run NFTs (jigs) must never be spent as plain sats: a Run jig is an ordinary P2PKH output whose Run state lives
 * in an OP_RETURN of the tx that made it, so a value-only sweep or fee spend destroys the NFT for good (owner,
 * 17 Oct 2026: RelayX collections). RelayX jig dust is 1 sat (2023), 273 (2022) or 546 sats, so every output of
 * those sizes is checked against its source tx for the Run marker, and held back when the tx can't be read.
 */
export const RUN_JIG_SATS = 273;
/** Output sizes a Run jig can have: these are checked before any sweep. */
export const JIG_DUST = new Set([1, 273, 546]);

/** OP_FALSE OP_RETURN PUSH3 "run". */
const RUN_PREFIX = [0x00, 0x6a, 0x03, 0x72, 0x75, 0x6e];

export const isRunJig = (o: { satoshis?: number; events?: readonly string[] }): boolean =>
  o.satoshis === RUN_JIG_SATS ||
  (o.events ?? []).some((e) => /^(type|app|proto|protocol):run\b/i.test(e) || e === 'run');

/** Does this raw tx carry a Run payload (an output starting OP_FALSE OP_RETURN "run")? */
export function isRunTx(raw: readonly number[] | Uint8Array): boolean {
  const tx = Transaction.fromBinary([...raw]);
  return tx.outputs.some((o) => {
    const b = o.lockingScript.toBinary();
    return b.length >= RUN_PREFIX.length && RUN_PREFIX.every((x, i) => b[i] === x);
  });
}

const isReturn = (b: number[]): boolean => b[0] === 0x6a || (b[0] === 0x00 && b[1] === 0x6a);
const isP2pkh = (b: number[]): boolean =>
  b.length === 25 && b[0] === 0x76 && b[1] === 0xa9 && b[2] === 0x14 && b[23] === 0x88 && b[24] === 0xac;

/**
 * Where the payer's change starts, when the transaction has the one layout that leaves no doubt: a single Run record,
 * then exactly the NFTs it lists, then ordinary payments and nothing else. Null for anything else, such as a data
 * output after the record (it moves every count) or more NFTs listed than there are outputs.
 */
const changeFrom = (tx: Transaction): number | null => {
  const scripts = tx.outputs.map((o) => o.lockingScript.toBinary());
  const records = scripts.flatMap((b, i) => (RUN_PREFIX.every((x, k) => b[k] === x) ? [i] : []));
  if (records.length !== 1 || scripts.slice(records[0] + 1).some(isReturn)) return null;
  const r = readRun(tx);
  const nfts = r?.run.out;
  if (!r || r.firstJig !== records[0] + 1 || !Array.isArray(nfts) || !nfts.length) return null;
  const from = r.firstJig + nfts.length;
  return from <= scripts.length && scripts.slice(from).every(isP2pkh) ? from : null;
};

/**
 * Is output `vout` of this transaction a Run NFT, whatever its size? Only an ordinary payment after the NFTs its own
 * record lists is money. In any other layout every output is held back: change kept back can still be spent later, a
 * spent NFT is gone.
 */
export function isJigOutput(tx: Transaction, vout: number): boolean {
  if (!isRunTx(tx.toBinary())) return false;
  if (JIG_DUST.has(tx.outputs[vout]?.satoshis ?? 0)) return true;
  const from = changeFrom(tx);
  return from === null || vout < from;
}

/**
 * The txids among `txids` that are Run txs, plus those that could not be read. Callers hold back outputs from
 * both: an unreadable source tx is never assumed safe to sweep.
 */
export async function runOrUnknownTxids(
  txids: readonly string[],
  getRawTx: (txid: string) => Promise<readonly number[] | Uint8Array>,
  concurrency = 6,
): Promise<Set<string>> {
  const out = new Set<string>();
  const queue = [...new Set(txids)];
  const worker = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      try {
        const raw = await getRawTx(t);
        if (!raw.length || isRunTx(raw)) out.add(t);
      } catch {
        out.add(t);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out;
}
