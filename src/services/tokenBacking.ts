/**
 * Are the BSV-21 tokens a site puts in this wallet real? A token output only says how many it is; what makes it true is
 * the coins its transaction spends. Anyone can write "1,000,000" on a coin that spends no tokens at all.
 *
 * The transaction must spend at least as many of the token as it hands out. Each coin it spends is followed back
 * through the transactions the site sent, to the token's own deploy; where that trail ends at a mined transaction, the
 * token indexer is asked about the coin there. The answer:
 *  - real: every token handed out is accounted for;
 *  - fake: it hands out more than it spends;
 *  - unknown: the trail or the indexer gave no answer (a token nobody pays to have indexed gets none).
 */
import { Beef, type Transaction } from '@bsv/sdk';
import { tokenFacts } from './inboundSync';

export type Backing = 'real' | 'fake' | 'unknown';

type Source = { txid: string; vout: number };
export type BackingArgs = {
  tokenId: string;
  /** The coins the transaction spends. */
  inputs: Source[];
  /** Every output script of the transaction. */
  outputs: string[];
  /** A transaction the site sent, by txid (its bytes hash to it). */
  sourceTx: (txid: string) => Transaction | undefined;
  /** Tokens of this id on one of the wallet's own coins, already taken in. */
  own?: (outpoint: string) => bigint | undefined;
  /** The token indexer's word on these coins ("txid.vout"), by outpoint: 'valid', 'spent', anything else. */
  states?: (tokenId: string, outpoints: string[]) => Promise<Map<string, string>>;
};

const MAX_STEPS = 2_000;
const ASK_MS = 6_000;
/** The indexer has checked the coin and found it real, whether or not it has been spent since. */
const CHECKED = new Set(['valid', 'spent']);

/**
 * The right to mint more of a token (op 'auth'): more than any amount. A transaction that spends it may hand out what it
 * likes, that right included; one that hands it out without spending it is made up.
 */
const MINTER = 1n << 256n;

const amountIn = (script: string, tokenId: string, txid?: string, vout?: number) => {
  const f = tokenFacts(script, txid, vout);
  if (f?.kind !== 'bsv21' || f.id !== tokenId) return undefined;
  if (f.auth) return { amt: MINTER, deploy: f.deploy };
  return /^\d+$/.test(f.amt) ? { amt: BigInt(f.amt), deploy: f.deploy } : undefined;
};

/** What a transaction must have spent to hand these out. */
const needed = (amts: (bigint | undefined)[]): bigint =>
  amts.includes(MINTER) ? MINTER : amts.reduce<bigint>((n, a) => n + (a ?? 0n), 0n);

export async function tokenBacking(a: BackingArgs): Promise<Backing> {
  const tokenId = a.tokenId.toLowerCase().replace('.', '_');
  /** Coins only the indexer can settle: outpoint, and what they say they hold. */
  const ask = new Set<string>();
  let blind = false;
  let steps = 0;
  const known = new Map<string, Backing>();

  /** Do these inputs carry at least `out` of the token? 'unknown' when it hangs on `ask`, or on a coin nobody showed. */
  const carried = (inputs: Source[], out: bigint): Backing => {
    let sum = 0n;
    let unsure = false;
    let unseen = false;
    for (const op of new Set(inputs.map((i) => `${i.txid.toLowerCase()}.${i.vout}`))) {
      const mine = a.own?.(op);
      if (mine !== undefined) {
        sum += mine;
        continue;
      }
      const [txid, v] = op.split('.');
      const tx = a.sourceTx(txid);
      if (!tx) {
        unseen = true;
        continue;
      }
      const script = tx.outputs[Number(v)]?.lockingScript.toHex();
      const held = script ? amountIn(script, tokenId, txid, Number(v)) : undefined;
      if (!held) continue;
      const b = coin(op, tx, held.deploy);
      if (b === 'fake') continue;
      if (b === 'unknown') unsure = true;
      sum += held.amt;
    }
    if (sum >= out) return unsure ? 'unknown' : 'real';
    if (!unseen) return 'fake';
    blind = true;
    return 'unknown';
  };

  /** One token coin of a transaction the site sent. */
  const coin = (op: string, tx: Transaction, deploy: boolean): Backing => {
    if (deploy) return 'real'; // its id is its own outpoint: the mint itself
    const txid = op.split('.')[0];
    const had = known.get(txid);
    let b = had;
    if (!b) {
      if (++steps > MAX_STEPS) b = 'unknown';
      else {
        const inputs = tx.inputs.map((i) => ({ txid: i.sourceTXID ?? '', vout: i.sourceOutputIndex }));
        const out = needed(tx.outputs.map((o, v) => amountIn(o.lockingScript.toHex(), tokenId, txid, v)?.amt));
        // Mined, with nothing before it shown: that is where the trail ends, and the indexer is asked.
        b = inputs.every((i) => !a.sourceTx(i.txid)) ? 'unknown' : carried(inputs, out);
      }
      known.set(txid, b);
    }
    if (b === 'unknown') ask.add(op);
    return b;
  };

  const out = needed(a.outputs.map((s) => amountIn(s, tokenId)?.amt));
  const first = carried(a.inputs, out);
  if (first !== 'unknown' || blind || !ask.size || !a.states) return first;
  /** The coins this transaction spends itself: if the indexer vouches for each unsure one, nothing further back matters. */
  const spent = new Set(a.inputs.map((i) => `${i.txid.toLowerCase()}.${i.vout}`));
  const direct = [...ask].filter((op) => spent.has(op));
  let said: Map<string, string>;
  try {
    said = await Promise.race([
      a.states(tokenId, [...ask]),
      new Promise<never>((_, no) => setTimeout(() => no(new Error('no answer')), ASK_MS)),
    ]);
  } catch {
    return 'unknown';
  }
  const good = (op: string) => CHECKED.has(String(said.get(op)).toLowerCase());
  if (direct.every(good)) return 'real';
  // Further back: a coin the indexer vouches for is real, so the trail is walked again from there.
  const own = (op: string) => {
    const mine = a.own?.(op);
    if (mine !== undefined || !good(op)) return mine;
    const [txid, v] = op.split('.');
    const script = a.sourceTx(txid)?.outputs[Number(v)]?.lockingScript.toHex();
    return script ? amountIn(script, tokenId, txid, Number(v))?.amt : undefined;
  };
  return tokenBacking({ ...a, own, states: undefined });
}

/** The transactions in a site's BEEF, by txid. Unreadable: none. */
export const beefSources = (beef: unknown): ((txid: string) => Transaction | undefined) => {
  let b: Beef | undefined;
  try {
    b = Array.isArray(beef) || beef instanceof Uint8Array ? Beef.fromBinary(Array.from(beef)) : undefined;
  } catch {
    b = undefined;
  }
  return (txid) => {
    try {
      const t = b?.findTxid(txid.toLowerCase());
      return t && !t.isTxidOnly ? t.tx : undefined;
    } catch {
      return undefined;
    }
  };
};
