/**
 * Can this payment never be in a block? Yes when a coin it spends was spent by another payment that is BLOCKS_DEEP deep
 * in the chain (a newer block can still be undone, and this payment go into the one that replaces it), WhatsOnChain
 * doesn't know this one, and no source says the network has it. A broadcaster that keeps the record of a payment it
 * refused (DOUBLE_SPEND_ATTEMPTED, REJECTED) never answers "not found", so waiting for every source to say that waits for
 * ever. A rival that isn't that deep proves nothing, nor does any answer that isn't clear.
 */
import { Transaction } from '@bsv/sdk';
import type { ChainLookup } from './unsentGuard';

/** The rival's own block, and six on top. */
export const BLOCKS_DEEP = 7;
type F = (url: string, init?: RequestInit) => Promise<Response>;
/** Is this payment that deep, by WhatsOnChain? No answer: no. */
export const buriedLookup =
  (f: F = (u, i) => fetch(u, i)) =>
  async (txid: string): Promise<boolean> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10_000);
    try {
      const url = `https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`;
      const r = await f(url, { credentials: 'omit', signal: ctl.signal });
      if (!r.ok) return false;
      const j = (await r.json()) as { txid?: unknown; confirmations?: unknown } | null;
      return j?.txid === txid && typeof j.confirmations === 'number' && j.confirmations >= BLOCKS_DEEP;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

type Spent = { state: string; by?: string; confirmed?: boolean };

export async function neverGoes(
  txid: string,
  d: {
    raw: (txid: string) => Promise<number[] | undefined>;
    /** WhatsOnChain first. */
    lookups: ChainLookup[];
    /** Who spent "txid.vout"; only WhatsOnChain says `confirmed`. */
    spent: (outpoint: string) => Promise<Spent>;
    /** Is this payment deep enough in the chain to stay (buriedLookup)? */
    buried: (txid: string) => Promise<boolean>;
  },
): Promise<boolean> {
  const said = await Promise.all(d.lookups.map((look) => look(txid).catch(() => 'unclear' as const)));
  if (said[0] !== 'missing' || said.includes('seen')) return false;
  const raw = await d.raw(txid).catch(() => undefined);
  if (!raw?.length) return false;
  let tx: Transaction;
  try {
    tx = Transaction.fromBinary(Array.from(raw));
  } catch {
    return false;
  }
  if (tx.id('hex') !== txid.toLowerCase()) return false;
  let never = false;
  for (const i of tx.inputs.slice(0, 50)) {
    if (!i.sourceTXID) continue;
    const s = await d.spent(`${i.sourceTXID}.${i.sourceOutputIndex}`).catch((): Spent => ({ state: 'unclear' }));
    if (s.state !== 'spent') continue;
    if (s.by === txid.toLowerCase()) return false;
    if (!never && s.by && s.confirmed) never = await d.buried(s.by).catch(() => false);
  }
  return never;
}
