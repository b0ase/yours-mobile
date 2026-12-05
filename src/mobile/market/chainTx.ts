/**
 * Small chain readers shared by the Exchange: a raw transaction from GorillaPool, accepted only when its bytes hash
 * to the txid asked for, and the MAP fields of an OP_RETURN data output. Pure apart from fetchVerifiedTx.
 */
import { OP, Script, Transaction, Utils, type LockingScript } from '@bsv/sdk';
import { MAP_PREFIX } from '../names/personalToken';

const GP = 'https://ordinals.gorillapool.io/api';
const TXID = /^[0-9a-f]{64}$/;

/** Raw bytes → the transaction, or null when they don't parse or don't hash to `txid`. */
export const parseVerifiedTx = (raw: number[], txid: string): Transaction | null => {
  try {
    const tx = Transaction.fromBinary(raw);
    return tx.id('hex') === txid.toLowerCase() ? tx : null;
  } catch {
    return null;
  }
};

export type FetchLike = (url: string) => Promise<Response>;
const defaultFetch: FetchLike = (url) => fetch(url, { signal: AbortSignal.timeout(8_000) });

/**
 * The transaction `txid` from GorillaPool, checked against its id. 'error' when it couldn't be read (network, 404,
 * bad bytes): callers must not remember that as "no such data".
 */
export const fetchVerifiedTx = async (txid: string, f: FetchLike = defaultFetch): Promise<Transaction | 'error'> => {
  const id = txid.toLowerCase();
  if (!TXID.test(id)) return 'error';
  try {
    const r = await f(`${GP}/tx/${id}/raw`);
    if (!r.ok) return 'error';
    return parseVerifiedTx([...new Uint8Array(await r.arrayBuffer())], id) ?? 'error';
  } catch {
    return 'error';
  }
};

/**
 * The MAP `SET` fields of a data output (`OP_FALSE OP_RETURN 1PuQa… SET k v k v …`), or null when the script is not
 * exactly that (no other protocol parts, an even number of key/values, every push UTF-8 text).
 */
export const mapFields = (script: LockingScript | Script): Record<string, string> | null => {
  const chunks = script.chunks;
  const ret = chunks.findIndex((c) => c.op === OP.OP_RETURN);
  if (ret < 0 || ret > 1 || (ret === 1 && chunks[0].op !== OP.OP_FALSE)) return null;
  // A parsed (serialised) script can keep everything after OP_RETURN as one data blob.
  let tail = chunks.slice(ret + 1);
  if (chunks[ret].data?.length) {
    try {
      tail = Script.fromBinary(chunks[ret].data!).chunks;
    } catch {
      return null;
    }
  }
  const parts = tail.map((c) => c.data ?? []);
  if (parts.length < 4 || parts.length % 2 !== 0) return null;
  const text = parts.map((d) => Utils.toUTF8(d));
  if (text[0] !== MAP_PREFIX || text[1] !== 'SET') return null;
  const out: Record<string, string> = {};
  for (let i = 2; i + 1 < text.length; i += 2) out[text[i]] = text[i + 1];
  return out;
};
