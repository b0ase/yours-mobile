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

/** A transaction from the chain service, or null when it can't return it or sends a different one. */
async function readTx(chain: ChainReader, txid: string): Promise<Transaction | null> {
  try {
    const tx = Transaction.fromHex(await chain.rawTx(txid));
    return tx.id('hex') === txid ? tx : null;
  } catch {
    return null;
  }
}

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
): Promise<{ locks: FoundLock[]; nextSlot: number; unread: number }> {
  const locks: FoundLock[] = [];
  // Anyone can pay this address, so one transaction the service can't return must not hide the locks: skip and count it.
  let unread = 0;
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
      const tx = await readTx(chain, txid);
      if (!tx) {
        unread++;
        continue;
      }
      const found = locksInTx(tx, pub);
      if (!found.length) continue;
      const spent = await chain.spent(
        txid,
        found.map((f) => f.vout),
      );
      for (const f of found) locks.push({ slot, txid, ...f, spent: spent.has(f.vout), tx });
    }
  }
  return { locks, nextSlot: lastUsed + 1, unread };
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
    type Row = {
      utxo?: { txid?: string; vout?: number };
      spentIn?: { txid?: string; status?: string } | null;
      error?: string;
    };
    const rows = (await r.json()) as Row[];
    // An error or a missing row is not "unspent": say we couldn't check.
    return vouts.map((vout) => {
      const row = Array.isArray(rows) ? rows.find((x) => x.utxo?.txid === txid && x.utxo.vout === vout) : undefined;
      // For an output it doesn't know, WhatsOnChain fills `spentIn` with the output's own txid and "Unknown UTXO".
      const unknown = /unknown/i.test(row?.spentIn?.status ?? '') || row?.spentIn?.txid === txid;
      if (!row || row.error || unknown)
        throw new Error('Could not check whether the coins were spent. Try again in a minute.');
      return { vout, by: row.spentIn ? (row.spentIn.txid ?? '') : null };
    });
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
      new Set((await spentRows(txid, vouts)).filter((x) => x.by !== null).map((x) => x.vout)),
    spentBy: async (txid, vout) => (await spentRows(txid, [vout]))[0].by || null,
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

/** The current block height from WhatsOnChain, for when the wallet's own source has no answer. */
export async function wocHeight(fetcher: typeof fetch = fetch): Promise<number> {
  const r = await fetcher(`${WOC}/chain/info`);
  if (!r.ok) throw new Error('Could not read the block height.');
  const { blocks } = (await r.json()) as { blocks?: number };
  if (!Number.isInteger(blocks) || (blocks as number) < 1) throw new Error('Could not read the block height.');
  return blocks as number;
}

/** A lock holding no more than this can't pay for its own claim (a two-heir claim is about 253 sats), so it isn't one. */
export const DUST_LOCK_SATS = 254;
/** How much of the address to read when the file already named its funding transaction: only a cross-check. */
const CROSS_CHECK_TXS = 200;

/**
 * Find the live lock for a plan file (what an heir has), however old the file is. When the lock in the file was spent,
 * follow the spend: a check-in re-locks under the same owner and heir keys with later dates. The returned plan carries
 * the dates on chain now (and the names from the file), so a claim must use it, never the file's own dates.
 *
 * Two ways in. The file usually names its funding transaction: follow that, one check-in at a time, so payments
 * strangers send to the owner's address can't get in the way. Otherwise (older files, or a chain service that no longer
 * has it) read the owner's beacon address, where every check-in also pays.
 *
 * What it won't do:
 * - follow a copy with other dates. The scripts are public, so anyone can pay one, but it doesn't come from spending the
 *   real lock, which only the owner or the heirs can do. Among exact copies the largest is the lock.
 * - call a lock live on a service's word when a transaction we hold spends it (a slow service would show old dates).
 * - say "no coins" when something couldn't be read: it throws instead. Null means every record was read and none is live.
 */
export async function findPlanLock(plan: InheritancePlan, chain: ChainReader): Promise<FoundLock | null> {
  const want = inheritanceLock(plan).toHex();
  const seats = plan.heirs.map((h) => h.pubKey).join();
  const txs = new Map<string, Transaction>();
  const unread = new Set<string>();
  const load = async (txid: string) => {
    const known = txs.get(txid);
    if (known) return known;
    const tx = await readTx(chain, txid);
    if (tx) {
      txs.set(txid, tx);
      unread.delete(txid);
    } else unread.add(txid);
    return tx;
  };

  type Tip = { txid: string; vout: number; sats: number; plan: InheritancePlan };
  const sameHeirs = (p: InheritancePlan) => p.heirs.map((h) => h.pubKey).join() === seats;
  const locksOf = (txid: string, keep: (p: InheritancePlan) => boolean): Tip[] => {
    const tx = txs.get(txid);
    return tx ? locksInTx(tx, plan.ownerPubKey).flatMap((f) => (keep(f.plan) ? [{ txid, ...f }] : [])) : [];
  };
  const spends = (t: Transaction, a: Tip) =>
    t.inputs.some((i) => i.sourceTXID === a.txid && i.sourceOutputIndex === a.vout);
  const heldSpend = (a: Tip) => [...txs].find(([, t]) => spends(t, a))?.[0];

  /** The transaction that spent `a`, or null when it is live. Throws when it was spent and we can't see by what. */
  const spender = async (a: Tip): Promise<string | null> => {
    const held = heldSpend(a);
    if (held) return held;
    if (!(await chain.spent(a.txid, [a.vout])).has(a.vout)) return null;
    const named = await chain.spentBy?.(a.txid, a.vout);
    const tx = named ? await load(named) : null;
    if (named && tx && spends(tx, a)) return named;
    // No spentBy, or it named the wrong one: a withdrawal or claim leaves the address, so this is only certain when
    // the service could tell us.
    if (named) throw new Error(UNSURE);
    return '';
  };

  /** Follow each lock through its check-ins to what is still unspent; the largest is the lock. */
  const follow = async (queue: Tip[]): Promise<FoundLock | null> => {
    const seen = new Set<string>();
    let best: FoundLock | null = null;
    for (let at = queue.shift(); at; at = queue.shift()) {
      const { txid, vout, sats } = at;
      if (seen.has(`${txid}:${vout}`)) continue;
      seen.add(`${txid}:${vout}`);
      const by = await spender(at);
      if (by !== null) queue.push(...locksOf(by, sameHeirs));
      else if (sats > DUST_LOCK_SATS && sats > (best?.sats ?? 0)) {
        const { heirsHeight, leadHeight } = at.plan;
        const live: InheritancePlan = {
          v: 1,
          ownerPubKey: plan.ownerPubKey,
          ...(plan.test ? { test: true as const } : {}),
          heirs: plan.heirs,
          heirsHeight,
          leadHeight,
        };
        best = { slot: -1, txid, vout, sats, plan: live, spent: false, tx: txs.get(txid)! };
      }
    }
    return best;
  };

  const address = beaconAddress(plan.ownerPubKey);
  if (plan.fundingTxid && (await load(plan.fundingTxid))) {
    // The file's dates may be newer than its funding transaction (a file saved after a check-in), so match the keys.
    const start = locksOf(plan.fundingTxid, sameHeirs).filter((l) => plan.vout === undefined || l.vout === plan.vout);
    if (start.length) {
      // Best effort: a check-in seen at the address proves the older lock was spent even when the service is behind.
      for (const txid of (await chain.history(address).catch(() => [])).slice(0, CROSS_CHECK_TXS)) await load(txid);
      const found = await follow(start);
      if (found) return found;
    }
  }
  for (const txid of new Set(await chain.history(address))) await load(txid);
  const exact = [...txs.keys()].flatMap((t) => locksOf(t, (p) => inheritanceLock(p).toHex() === want));
  const found = await follow(exact);
  if (!found && unread.size) throw new Error(UNSURE);
  return found;
}

const UNSURE = 'Some records on chain couldn’t be read, so this answer isn’t certain. Try again in a minute.';
