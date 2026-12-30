// bTrust seed-only recovery: find every inheritance lock from the recovery phrase alone, no plan file, no server.
//
// Derivation (BRC-42 self-derivation under the BRC-43 protocol [1, 'btrust']):
//   owner key for lock slot i   keyID 'owner' (i = 0, the key bTrust has always used) or 'owner <i>' (i >= 1)
//   heir key (same for all)     keyID 'heir'
// A seed always gives the same keys, so every bTrust lock the seed owns has a known owner key.
//
// Finding the locks: the lock script is not a standard address, so funding and every check-in also pay a
// 1-sat P2PKH "beacon" to the owner key's own address. The scan derives slot 0, 1, 2… , asks WhatsOnChain
// for each address's history and stops after `gapLimit` empty slots in a row (like a BIP44 gap limit). In
// every transaction it finds, it decodes any output that is a bTrust lock for that owner key: the script
// itself carries the heir keys and both heights, so the plan rebuilds from the chain (only the heirs'
// names are lost; a saved plan file fills them back in).

import { Lock } from '@1sat/templates';
import { OP, P2PKH, PublicKey, Script, Transaction, Utils, type LockingScript } from '@bsv/sdk';
import { GATE_KEY, inheritanceLock, validatePlan, type InheritancePlan } from './inheritance';

export const ownerKeyID = (index = 0) => {
  if (!Number.isInteger(index) || index < 0) throw new Error('lock slot must be a whole number');
  return index === 0 ? 'owner' : `owner ${index}`;
};
export const heirKeyID = () => 'heir';

export const DEFAULT_GAP_LIMIT = 5;
export const MAX_SLOTS = 200;

/** The beacon output: P2PKH to the owner key's own address (spendable by the owner, 1 sat). */
export const beaconScript = (ownerPubKey: string): LockingScript =>
  new P2PKH().lock(PublicKey.fromString(ownerPubKey).toAddress());

export const beaconAddress = (ownerPubKey: string) => PublicKey.fromString(ownerPubKey).toAddress();

const hexOf = (c: { data?: number[] } | undefined) => (c?.data ? Utils.toHex(c.data) : '');

/**
 * Rebuild the plan from a lock script found on chain, or null if it is not a bTrust inheritance lock.
 * The result is only returned when inheritanceLock(plan) is byte-for-byte the same script.
 */
export function planFromScript(script: Script, names?: string[]): InheritancePlan | null {
  try {
    const c = script.chunks;
    if (c[0]?.op !== OP.OP_IF || c[2]?.op !== OP.OP_CHECKSIG || c[5]?.op !== OP.OP_2 || c[9]?.op !== OP.OP_3)
      return null;
    const ownerPubKey = hexOf(c[1]);
    const heirKeys = [hexOf(c[6]), hexOf(c[7]), hexOf(c[8])];
    // Gate Lock starts at chunk 11; its length does not depend on the height, so measure it with a dummy.
    const n = Lock.lock(GATE_KEY.toPublicKey().toAddress(), 1).chunks.length;
    const gate = Lock.decode(new Script(c.slice(11, 11 + n)));
    const lead = Lock.decode(new Script(c.slice(12 + n, 12 + 2 * n)));
    if (!gate || !lead) return null;
    const plan = validatePlan({
      v: 1,
      ownerPubKey,
      heirs: heirKeys.map((pubKey, i) => ({ name: names?.[i]?.trim() || `Heir ${i + 1}`, pubKey })),
      heirsHeight: gate.until,
      leadHeight: lead.until,
    });
    return inheritanceLock(plan).toHex() === script.toHex() ? plan : null;
  } catch {
    return null;
  }
}

export type FoundLock = {
  slot: number;
  txid: string;
  vout: number;
  sats: number;
  plan: InheritancePlan;
  spent: boolean;
  /** The funding transaction, needed to sign a check-in or claim. */
  tx: Transaction;
};

/** bTrust lock outputs in `tx` owned by `ownerPubKey`. */
export function locksInTx(tx: Transaction, ownerPubKey: string) {
  const out: { vout: number; sats: number; plan: InheritancePlan }[] = [];
  tx.outputs.forEach((o, vout) => {
    const plan = planFromScript(o.lockingScript);
    if (plan && plan.ownerPubKey === ownerPubKey && (o.satoshis ?? 0) > 0)
      out.push({ vout, sats: o.satoshis ?? 0, plan });
  });
  return out;
}

/** Chain access the scan needs. wocChain() is the default; tests pass a fake. */
export type ChainReader = {
  /** txids that touched this address (confirmed and unconfirmed). */
  history: (address: string) => Promise<string[]>;
  rawTx: (txid: string) => Promise<string>;
  /** Which of these vouts of txid are spent. */
  spent: (txid: string, vouts: number[]) => Promise<Set<number>>;
  /** The transaction that spent this output, null when unspent. Optional: lets a lock be followed without its history. */
  spentBy?: (txid: string, vout: number) => Promise<string | null>;
};

/** Public key for a bTrust keyID, from the wallet (getPublicKey) or a local KeyDeriver. */
export type OwnerKeys = (keyID: string) => Promise<string>;

/**
 * Seed-only scan. Derives owner slots 0, 1, 2…, reads each beacon address's history and returns every bTrust
 * lock found (spent ones too, so the history is complete). Stops after `gapLimit` slots in a row with no history.
 */
export async function scanForLocks(
  keys: OwnerKeys,
  chain: ChainReader,
  { gapLimit = DEFAULT_GAP_LIMIT, maxSlots = MAX_SLOTS } = {},
): Promise<{ locks: FoundLock[]; nextSlot: number }> {
  const locks: FoundLock[] = [];
  let gap = 0;
  let lastUsed = -1;
  for (let slot = 0; slot < maxSlots && gap < gapLimit; slot++) {
    const pub = await keys(ownerKeyID(slot));
    const txids = [...new Set(await chain.history(beaconAddress(pub)))];
    if (!txids.length) {
      gap++;
      continue;
    }
    gap = 0;
    lastUsed = slot;
    for (const txid of txids) {
      const tx = Transaction.fromHex(await chain.rawTx(txid));
      const found = locksInTx(tx, pub);
      if (!found.length) continue;
      const spent = await chain.spent(
        txid,
        found.map((f) => f.vout),
      );
      for (const f of found) locks.push({ slot, txid, ...f, spent: spent.has(f.vout), tx });
    }
  }
  return { locks, nextSlot: lastUsed + 1 };
}

const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
/** Pages of address history to read before giving up out loud (a lock is never hidden by stopping quietly). */
const MAX_HISTORY_PAGES = 50;

/** WhatsOnChain reader (public API, no account): the same source bwalletx.com/lock/verify uses. */
export function wocChain(fetcher: typeof fetch = fetch): ChainReader {
  const get = async (url: string, init?: RequestInit) => {
    for (let i = 0; ; i++) {
      const r = await fetcher(url, init).catch((e: unknown) => {
        if (i >= 3) throw e;
        return null;
      });
      if (r && (r.status !== 429 || i >= 3)) return r;
      await new Promise((res) => setTimeout(res, 800 * 2 ** i));
    }
  };
  const txids = (j: unknown): string[] => {
    const rows = Array.isArray(j) ? j : ((j as { result?: unknown[] })?.result ?? []);
    return rows.map((r) => (r as { tx_hash?: string }).tx_hash).filter((t): t is string => !!t);
  };
  const spentRows = async (txid: string, vouts: number[]) => {
    const r = await get(`${WOC}/utxos/spent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ utxos: vouts.map((vout) => ({ txid, vout })) }),
    });
    if (!r.ok) throw new Error('Could not read spent status.');
    return (await r.json()) as { utxo: { vout: number }; spentIn?: { txid?: string } | null }[];
  };
  return {
    history: async (address) => {
      const out: string[] = [];
      for (const kind of ['confirmed', 'unconfirmed']) {
        let token = '';
        for (let page = 0; ; page++) {
          if (page >= MAX_HISTORY_PAGES) throw new Error('This address has too much history to read here.');
          const q = token ? `?token=${encodeURIComponent(token)}` : '';
          const r = await get(`${WOC}/address/${address}/${kind}/history${q}`);
          if (r.status === 404) break;
          if (!r.ok) throw new Error('Could not read the chain. Try again in a minute.');
          const j = (await r.json()) as unknown;
          out.push(...txids(j));
          const next = (j as { nextPageToken?: string } | null)?.nextPageToken;
          if (!next || next === token) break;
          token = next;
        }
      }
      return out;
    },
    rawTx: async (txid) => {
      const r = await get(`${WOC}/tx/${txid}/hex`);
      if (!r.ok) throw new Error('Transaction not found.');
      return (await r.text()).trim();
    },
    spent: async (txid, vouts) =>
      new Set((await spentRows(txid, vouts)).filter((x) => x.spentIn).map((x) => x.utxo.vout)),
    spentBy: async (txid, vout) =>
      (await spentRows(txid, [vout])).find((x) => x.utxo.vout === vout && x.spentIn)?.spentIn?.txid ?? null,
  };
}

/** Broadcast a signed transaction through WhatsOnChain. Returns the txid. */
export async function broadcast(tx: Transaction, fetcher: typeof fetch = fetch): Promise<string> {
  const r = await fetcher(`${WOC}/tx/raw`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ txhex: tx.toHex() }),
  });
  const text = (await r.text()).trim();
  if (!r.ok) throw new Error(`Broadcast failed: ${text.slice(0, 200)}`);
  return text.replace(/"/g, '');
}

/**
 * Find the live lock for a plan file (what an heir has), however old the file is. When the lock in the file was spent,
 * follow the spend: a check-in re-locks under the same owner and heir keys with later dates. The returned plan carries
 * the dates on chain now (and the names from the file), so a claim must use it, never the file's own dates.
 *
 * Two ways in. The file usually names its funding transaction: follow that, one check-in at a time, reading nothing
 * else, so payments strangers send to the owner's address can't get in the way. Otherwise (older files, or a chain
 * service that no longer has it) read the owner's beacon address, where every check-in also pays.
 *
 * The scripts are public, so anyone can pay a copy. A copy with other dates is never followed, because it does not come
 * from spending the real lock, which only the owner or the heirs can do. Among exact copies the largest is the lock
 * (every heir picks the same one; the first when equal).
 */
export async function findPlanLock(plan: InheritancePlan, chain: ChainReader): Promise<FoundLock | null> {
  const want = inheritanceLock(plan).toHex();
  const seats = plan.heirs.map((h) => h.pubKey).join();
  const txs = new Map<string, Transaction>();
  const load = async (txid: string) => {
    const known = txs.get(txid);
    if (known) return known;
    const tx = Transaction.fromHex(await chain.rawTx(txid));
    if (tx.id('hex') !== txid) throw new Error('The chain service sent the wrong transaction.');
    txs.set(txid, tx);
    return tx;
  };

  type Tip = { txid: string; vout: number; sats: number; plan: InheritancePlan };
  const sameHeirs = (p: InheritancePlan) => p.heirs.map((h) => h.pubKey).join() === seats;
  const locks = async (txid: string, keep: (p: InheritancePlan) => boolean): Promise<Tip[]> =>
    locksInTx(await load(txid), plan.ownerPubKey).flatMap((f) => (keep(f.plan) ? [{ txid, ...f }] : []));
  const spends = (t: Transaction, a: Tip) =>
    t.inputs.some((i) => i.sourceTXID === a.txid && i.sourceOutputIndex === a.vout);

  /** Follow each lock through its check-ins to what is still unspent; the largest is the lock. */
  const follow = async (queue: Tip[]): Promise<FoundLock | null> => {
    const seen = new Set<string>();
    let best: FoundLock | null = null;
    for (let at = queue.shift(); at; at = queue.shift()) {
      const { txid, vout, sats } = at;
      if (seen.has(`${txid}:${vout}`)) continue;
      seen.add(`${txid}:${vout}`);
      if ((await chain.spent(txid, [vout])).has(vout)) {
        const here = at;
        const by = (await chain.spentBy?.(txid, vout)) ?? [...txs].find(([, t]) => spends(t, here))?.[0];
        // Not a check-in (or no spend we can see): withdrawn or claimed, so there is nothing to follow.
        if (by && spends(await load(by), here)) queue.push(...(await locks(by, sameHeirs)));
      } else if (sats > (best?.sats ?? 0)) {
        const { heirsHeight, leadHeight } = at.plan;
        const live: InheritancePlan = {
          v: 1,
          ownerPubKey: plan.ownerPubKey,
          ...(plan.test ? { test: true as const } : {}),
          heirs: plan.heirs,
          heirsHeight,
          leadHeight,
        };
        best = { slot: -1, txid, vout, sats, plan: live, spent: false, tx: await load(txid) };
      }
    }
    return best;
  };

  if (plan.fundingTxid && chain.spentBy) {
    // The file's dates may be newer than its funding transaction (a file saved after a check-in), so match the keys.
    const start = await locks(plan.fundingTxid, sameHeirs).catch(() => []);
    const from = plan.vout === undefined ? start : start.filter((l) => l.vout === plan.vout);
    const found = from.length ? await follow(from) : null;
    if (found) return found;
  }
  for (const txid of new Set(await chain.history(beaconAddress(plan.ownerPubKey)))) await load(txid);
  const exact = await Promise.all([...txs.keys()].map((t) => locks(t, (p) => inheritanceLock(p).toHex() === want)));
  return follow(exact.flat());
}
