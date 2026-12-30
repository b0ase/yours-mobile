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
import { verifyInputSignature, verifySpend } from './sign';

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
  /** The chain service couldn't (fully) say whether these coins are still here, or whether these are the latest dates. */
  unchecked?: true;
  /** Owner's scan only: this wallet funded it, or the owner's own signature moved it here. Anyone can plant a lock with
   * this owner's key and other heirs, so without this it must never be treated as the owner's plan. */
  own?: boolean;
  /** The funding transaction, needed to sign a check-in or claim. */
  tx: Transaction;
};

/** bTrust lock outputs in `tx` owned by `ownerPubKey`, holding more than `over` sats. */
export function locksInTx(tx: Transaction, ownerPubKey: string, over = 0) {
  const out: { vout: number; sats: number; plan: InheritancePlan }[] = [];
  // Rebuilding a plan is slow, and one transaction can hold thousands of copies: each script is only rebuilt once.
  const known = new Map<string, InheritancePlan | null>();
  tx.outputs.forEach((o, vout) => {
    const sats = o.satoshis ?? 0;
    if (sats <= over || hexOf(o.lockingScript.chunks[1]) !== ownerPubKey) return;
    const hex = o.lockingScript.toHex();
    if (!known.has(hex)) known.set(hex, planFromScript(o.lockingScript));
    const plan = known.get(hex);
    if (plan) out.push({ vout, sats, plan });
  });
  return out;
}

/** Chain access the scan needs. wocChain() is the default; tests pass a fake. */
export type ChainReader = {
  /** txids that touched this address: unconfirmed first, then newest first. */
  history: (address: string) => Promise<string[]>;
  rawTx: (txid: string) => Promise<string>;
  /** Which of these vouts of txid are spent. */
  spent: (txid: string, vouts: number[]) => Promise<Set<number>>;
  /** The transaction that spent this output, null when unspent. Optional: lets a lock be followed without its history. */
  spentBy?: (txid: string, vout: number) => Promise<string | null>;
};

/** The longest any one question to a chain service may take, with its tries. */
export const ASK_MS = 10_000;
/** The longest the cross-check at the owner's address may take in all. */
export const CROSS_CHECK_MS = 10_000;
/** Reading an address (page by page), and the transactions on it, when that is the only way to the lock. */
const READ_MS = 60_000;
/** Transactions asked for at a time, so a few that never arrive don't hold up the rest. */
const AT_ONCE = 4;
/** Outputs the service takes in one question. */
const SPENT_AT_ONCE = 20;
/** Hex longer than this (1 MB of transaction) at an address anyone can pay is not read: it would freeze a phone. */
const MAX_HEX = 2_000_000;

export class TooSlow extends Error {
  constructor() {
    super('The chain service took too long to answer. Try again in a minute.');
    this.name = 'TooSlow';
  }
}

/** `p`, or TooSlow after `ms`. */
export function within<T>(p: Promise<T>, ms: number, stop?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(
      () => {
        no(new TooSlow());
        stop?.();
      },
      Math.max(0, ms),
    );
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A transaction from the chain service, or null when it can't return it in time or sends a different one. */
async function readTx(chain: ChainReader, txid: string, ms = ASK_MS, maxHex = Infinity): Promise<Transaction | null> {
  try {
    const hex = await within(chain.rawTx(txid), ms);
    if (hex.length > maxHex) return null;
    const tx = Transaction.fromHex(hex);
    return tx.id('hex') === txid ? tx : null;
  } catch {
    return null;
  }
}

/** Runs `f` over `list` in order, a few at a time, until `until`. Whatever wasn't reached by then is left out. */
async function each<T>(list: T[], until: number, f: (x: T, left: number) => Promise<void>) {
  let n = 0;
  const work = async () => {
    while (n < list.length && Date.now() < until) {
      const x = list[n++];
      await f(x, until - Date.now());
      await new Promise((r) => setTimeout(r, 0)); // let the screen draw between two
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, work));
}

const inputOf = (tx: Transaction, txid: string, vout: number) =>
  tx.inputs.findIndex((i) => (i.sourceTXID ?? i.sourceTransaction?.id('hex')) === txid && i.sourceOutputIndex === vout);

/** Does `tx` really spend `from`:`vout`? Its script is run here, so a made-up spend doesn't count. */
function realSpend(tx: Transaction, from: Transaction, txid: string, vout: number): boolean {
  const i = inputOf(tx, txid, vout);
  if (i < 0) return false;
  tx.inputs[i].sourceTransaction = from;
  return verifySpend(tx, i);
}

/** Block 982,053 was found at about 07:00 on 30 December 2026. They come about every ten minutes. */
const KNOWN_BLOCK = { height: 982_053, at: Date.UTC(2026, 11, 30, 7) };
const heightByDate = (now = Date.now()) => Math.floor(KNOWN_BLOCK.height + (now - KNOWN_BLOCK.at) / 600_000);
/** The height may have been read a little while ago. */
const FEW_BLOCKS = 12;

/**
 * Could this be in a block by now? Two heirs can sign a claim dated years ahead. It is a good signature but not a spend:
 * the coins are still there, and the owner can still check in.
 */
function canBeMined(tx: Transaction, height = 0): boolean {
  if (!tx.lockTime || tx.inputs.every((i) => (i.sequence ?? 0xffffffff) === 0xffffffff)) return true;
  if (tx.lockTime >= 500_000_000) return tx.lockTime <= Date.now() / 1000;
  return tx.lockTime <= (height || heightByDate()) + FEW_BLOCKS;
}

export const sameHeirs = (a: InheritancePlan, b: InheritancePlan) =>
  a.ownerPubKey === b.ownerPubKey && a.heirs.every((h, i) => h.pubKey === b.heirs[i].pubKey);

/** Asks about many outputs, 20 at a time; when a group fails, one by one. Any not told by `until` is 'unknown'. */
async function spentStates(chain: ChainReader, txid: string, vouts: number[], ms: number, until = Date.now() + 3 * ms) {
  const out = new Map<number, 'spent' | 'live' | 'unknown'>(vouts.map((v) => [v, 'unknown']));
  /** False when the service gave no answer at all, so it isn't asked again and again. */
  const ask = async (some: number[]): Promise<'ok' | 'failed' | 'stop'> => {
    if (Date.now() >= until) return 'stop';
    try {
      const spent = await within(chain.spent(txid, some), Math.min(ms, until - Date.now()));
      for (const v of some) out.set(v, spent.has(v) ? 'spent' : 'live');
      return 'ok';
    } catch (e) {
      return e instanceof TooSlow ? 'stop' : 'failed';
    }
  };
  for (let i = 0; i < vouts.length; i += SPENT_AT_ONCE) {
    const some = vouts.slice(i, i + SPENT_AT_ONCE);
    const got = await ask(some);
    if (got === 'stop') break;
    if (got === 'failed' && some.length > 1) for (const v of some) if ((await ask([v])) === 'stop') return out;
  }
  return out;
}

/** The service says this lock was spent. Can it show the transaction, and is that a real spend that can be in a block? */
async function spendShown(
  lock: FoundLock,
  txs: Map<string, Transaction>,
  chain: ChainReader,
  ms: number,
  height?: number,
): Promise<boolean> {
  if (ms <= 0 || !chain.spentBy) return false;
  const until = Date.now() + ms;
  const named = await within(chain.spentBy(lock.txid, lock.vout), ms).catch(() => null);
  const tx = named ? (txs.get(named) ?? (await readTx(chain, named, until - Date.now(), MAX_HEX))) : null;
  return !!tx && realSpend(tx, lock.tx, lock.txid, lock.vout) && canBeMined(tx, height);
}

/** Public key for a bTrust keyID, from the wallet (getPublicKey) or a local KeyDeriver. */
export type OwnerKeys = (keyID: string) => Promise<string>;

export type ScanOptions = {
  gapLimit?: number;
  maxSlots?: number;
  /** Transactions this wallet made itself (its own records and saved plans): their locks are the owner's own. */
  funded?: ReadonlySet<string>;
  askMs?: number;
  /** The longest one slot may take in each of its steps. */
  readMs?: number;
  /** Today's block height, when it is confirmed. Without it, the date gives a rough one. */
  height?: number;
};

/**
 * Seed-only scan. Derives owner slots 0, 1, 2…, reads each beacon address's history and returns every bTrust
 * lock found (spent ones too, but not specks too small to be claimed). Stops after `gapLimit` slots in a row with no
 * history. One record or lock that can't be read or checked never stops the rest: it is counted, or marked `unchecked`.
 * `nextSlot` is past every slot that has, or may have, been used.
 */
export async function scanForLocks(
  keys: OwnerKeys,
  chain: ChainReader,
  {
    gapLimit = DEFAULT_GAP_LIMIT,
    maxSlots = MAX_SLOTS,
    funded = new Set<string>(),
    askMs = ASK_MS,
    readMs = READ_MS,
    height,
  }: ScanOptions = {},
): Promise<{ locks: FoundLock[]; nextSlot: number; unread: number }> {
  const locks: FoundLock[] = [];
  // Anyone can pay this address, so one transaction the service can't return must not hide the locks: skip and count it.
  let unread = 0;
  let gap = 0;
  let lastUsed = -1;
  let answered = false;
  for (let slot = 0; slot < maxSlots && gap < gapLimit; slot++) {
    const pub = await keys(ownerKeyID(slot));
    let txids: string[];
    try {
      txids = [...new Set(await within(chain.history(beaconAddress(pub)), readMs))];
      answered = true;
    } catch (e) {
      if (!answered) throw e; // no answer at all
      unread++;
      gap++;
      lastUsed = slot; // perhaps used, so never offered for a new lock
      continue;
    }
    if (!txids.length) {
      gap++;
      continue;
    }
    gap = 0;
    lastUsed = slot;
    // This wallet's own first, so strangers' payments can't use up the time.
    txids.sort((a, b) => Number(funded.has(b)) - Number(funded.has(a)));
    const txs = new Map<string, Transaction>();
    await each(txids, Date.now() + readMs, async (txid, left) => {
      const tx = await readTx(chain, txid, Math.min(askMs, left), funded.has(txid) ? Infinity : MAX_HEX);
      if (tx) txs.set(txid, tx);
    });
    unread += txids.length - txs.size;
    const until = Date.now() + readMs;
    const found: (FoundLock & { own: boolean })[] = [];
    for (const txid of txids) {
      const tx = txs.get(txid);
      for (const f of tx ? locksInTx(tx, pub, DUST_LOCK_SATS) : []) {
        const own =
          funded.has(txid) || (await movedByOwner(tx!, f.plan, txs, chain, Math.min(askMs, until - Date.now())));
        const spent = [...txs.values()].some((t) => realSpend(t, tx!, txid, f.vout) && canBeMined(t, height));
        found.push({ slot, txid, ...f, spent, own, tx: tx! });
      }
    }
    // The proven ones are asked about first, for the same reason.
    for (const own of [true, false])
      for (const txid of txids) {
        const ask = found.filter((f) => f.own === own && f.txid === txid && !f.spent);
        if (!ask.length) continue;
        const state = await spentStates(
          chain,
          txid,
          ask.map((f) => f.vout),
          askMs,
          until,
        );
        for (const f of ask) {
          const said = state.get(f.vout);
          // "Spent" alone never hides a lock: it may be a claim dated ahead, and checking in is how the owner beats one.
          f.spent = said === 'spent' && (await spendShown(f, txs, chain, Math.min(askMs, until - Date.now()), height));
          if (said !== 'live' && !f.spent) f.unchecked = true;
        }
      }
    locks.push(...found);
  }
  return { locks, nextSlot: lastUsed + 1, unread };
}

/**
 * Did the owner's own signature move coins from an earlier lock (same heirs) into this one? That is a check-in, and only
 * the owner can make it. Coins the heirs moved prove nothing: whoever plants a lock chooses its heirs.
 */
async function movedByOwner(
  tx: Transaction,
  plan: InheritancePlan,
  txs: Map<string, Transaction>,
  chain: ChainReader,
  ms: number,
): Promise<boolean> {
  for (const [n, i] of tx.inputs.entries()) {
    const c = i.unlockingScript?.chunks ?? [];
    if (c.length !== 2 || c[1].op !== OP.OP_1 || !c[0].data) continue; // not the owner's way of opening a lock
    const id = i.sourceTXID ?? i.sourceTransaction?.id('hex') ?? '';
    // A check-in has one input, so only then is a record that isn't at the address worth asking for.
    const from = txs.get(id) ?? (tx.inputs.length === 1 && ms > 0 ? await readTx(chain, id, ms, MAX_HEX) : null);
    const before = from && locksInTx(from, plan.ownerPubKey).find((l) => l.vout === i.sourceOutputIndex);
    if (!from || !before || !sameHeirs(before.plan, plan)) continue;
    i.sourceTransaction = from;
    if (verifyInputSignature(tx, n, plan.ownerPubKey, c[0].data) && verifySpend(tx, n)) return true;
  }
  return false;
}

/**
 * The first slot after every one that was ever used, for a new lock. Only the addresses are read, so nothing a stranger
 * pays there can get in the way. `used`: slots this device knows it used, which the service may not show yet. When any
 * address can't be read it throws: a slot is never guessed to be free.
 */
export async function firstFreeSlot(
  keys: OwnerKeys,
  chain: ChainReader,
  used: number[] = [],
  { gapLimit = DEFAULT_GAP_LIMIT, maxSlots = MAX_SLOTS, readMs = READ_MS } = {},
): Promise<number> {
  let last = Math.max(-1, ...used);
  for (let slot = 0, gap = 0; slot < maxSlots && gap < gapLimit; slot++) {
    const history = await within(chain.history(beaconAddress(await keys(ownerKeyID(slot)))), readMs);
    gap = history.length ? 0 : gap + 1;
    if (history.length) last = Math.max(last, slot);
  }
  if (last + 1 >= maxSlots) throw new Error('This wallet has used every place it has for a lock.');
  return last + 1;
}

const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
/** Pages of address history to read before giving up out loud (a lock is never hidden by stopping quietly). */
const MAX_HISTORY_PAGES = 50;

/** WhatsOnChain reader (public API, no account): the same source bwalletx.com/lock/verify uses. */
export function wocChain(fetcher: typeof fetch = fetch, askMs = ASK_MS): ChainReader {
  /** One question, with its tries and its whole answer, in `askMs`. */
  const get = async (url: string, init?: RequestInit) => {
    const until = Date.now() + askMs;
    for (let i = 0; ; i++) {
      const stop = new AbortController();
      const ask = async () => {
        const r = await fetcher(url, { ...init, signal: stop.signal });
        return { status: r.status, ok: r.ok, body: await r.text() };
      };
      const r = await within(ask(), until - Date.now(), () => stop.abort()).catch((e: unknown) => {
        if (i >= 3 || e instanceof TooSlow) throw e;
        return null;
      });
      if (r && (r.status !== 429 || i >= 3)) return r;
      const wait = 800 * 2 ** i;
      if (Date.now() + wait >= until) throw new TooSlow();
      await new Promise((res) => setTimeout(res, wait));
    }
  };
  type HistoryRow = { tx_hash?: string; height?: number };
  const rowsOf = (j: unknown) =>
    (Array.isArray(j) ? j : ((j as { result?: unknown[] } | null)?.result ?? [])) as HistoryRow[];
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
    const rows = JSON.parse(r.body) as Row[];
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
      const out: HistoryRow[] = [];
      for (const kind of ['unconfirmed', 'confirmed']) {
        const rows: HistoryRow[] = [];
        let token = '';
        for (let page = 0; ; page++) {
          if (page >= MAX_HISTORY_PAGES) throw new Error('This address has too much history to read here.');
          const q = token ? `?token=${encodeURIComponent(token)}` : '';
          const r = await get(`${WOC}/address/${address}/${kind}/history${q}`);
          if (r.status === 404) break;
          if (!r.ok) throw new Error('Could not read the chain. Try again in a minute.');
          const j = JSON.parse(r.body) as unknown;
          rows.push(...rowsOf(j));
          const next = (j as { nextPageToken?: string } | null)?.nextPageToken;
          if (!next || next === token) break;
          token = next;
        }
        // Newest first, so that when time runs out it is the oldest that weren't read.
        out.push(...rows.sort((a, b) => (b.height ?? 0) - (a.height ?? 0)));
      }
      return out.map((r) => r.tx_hash).filter((t): t is string => !!t);
    },
    rawTx: async (txid) => {
      const r = await get(`${WOC}/tx/${txid}/hex`);
      if (!r.ok) throw new Error('Transaction not found.');
      return r.body.trim();
    },
    spent: async (txid, vouts) =>
      new Set((await spentRows(txid, vouts)).filter((x) => x.by !== null).map((x) => x.vout)),
    spentBy: async (txid, vout) => (await spentRows(txid, [vout]))[0].by || null,
  };
}

/** The longest a send may take. */
const SEND_MS = 20_000;

/** Broadcast a signed transaction through WhatsOnChain. Returns the txid. */
export async function broadcast(tx: Transaction, fetcher: typeof fetch = fetch, ms = SEND_MS): Promise<string> {
  const send = async () => {
    const r = await fetcher(`${WOC}/tx/raw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txhex: tx.toHex() }),
    });
    return { ok: r.ok, text: (await r.text()).trim() };
  };
  // Not stopped when it is slow: it may have arrived. Sending the same transaction again does no harm.
  const { ok, text } = await within(send(), ms).catch((e: unknown) => {
    if (e instanceof TooSlow)
      throw new Error('The network didn’t answer, so this may or may not have been sent. Try again in a minute.');
    throw e;
  });
  if (!ok) throw new Error(`Broadcast failed: ${text.slice(0, 200)}`);
  return text.replace(/"/g, '');
}

/** The current block height from WhatsOnChain, for when the wallet's own source has no answer. */
export async function wocHeight(fetcher: typeof fetch = fetch, ms = ASK_MS): Promise<number> {
  const ask = async () => {
    const r = await fetcher(`${WOC}/chain/info`);
    if (!r.ok) throw new Error('Could not read the block height.');
    return (await r.json()) as { blocks?: number };
  };
  const { blocks } = await within(ask(), ms);
  if (!Number.isInteger(blocks) || (blocks as number) < 1) throw new Error('Could not read the block height.');
  return blocks as number;
}

/**
 * Does this height fit today's date? A plan or a check-in counted from one far ahead would lock the heirs out for
 * decades, while the screen (counting from the same wrong height) still said "about 12 months". The room allowed is
 * three weeks, and 5% of the time since.
 */
export function plausibleHeight(height: unknown, now = Date.now()): height is number {
  if (!Number.isInteger(height)) return false;
  const passed = (now - KNOWN_BLOCK.at) / 600_000;
  const off = Math.abs((height as number) - (KNOWN_BLOCK.height + passed));
  return passed > -4320 && off <= 3000 + Math.abs(passed) * 0.05;
}

/** Once one source has answered, how much longer the others get. */
const OTHERS_MS = 4000;

/**
 * The block height, asked of every source at once. Answers that don't fit the date are dropped, and of the rest the
 * lowest counts: too low only means dates that come a little early, too high keeps the heirs out. Throws when no source
 * gives one that fits.
 */
export async function confirmedHeight(
  sources: (() => Promise<number | undefined>)[],
  { ms = ASK_MS, othersMs = OTHERS_MS, now = Date.now() } = {},
): Promise<number> {
  const good: number[] = [];
  let first = () => {};
  const one = new Promise<void>((ok) => (first = ok));
  const all = Promise.all(
    sources.map(async (ask) => {
      const h = await within(Promise.resolve().then(ask), ms).catch(() => 0);
      if (!plausibleHeight(h, now)) return;
      good.push(h);
      first();
    }),
  );
  await Promise.race([all, one]);
  if (good.length) await within(all, othersMs).catch(() => {});
  if (!good.length)
    throw new Error(
      'Couldn’t confirm the block height. Check your internet connection and that this device’s date is right.',
    );
  return Math.min(...good);
}

/** A lock holding no more than this can't pay for its own claim (a two-heir claim is about 253 sats), so it isn't one. */
export const DUST_LOCK_SATS = 254;
type Tip = { txid: string; vout: number; sats: number; plan: InheritancePlan };

const UNSURE = 'Couldn’t check where the coins are now, so this isn’t certain. Try again in a minute.';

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
 * - follow a step that isn't a real spend of the lock before it: its script is run here with the lock it spends, so a
 *   check-in made up by a chain service is never believed.
 * - follow a copy with other dates. The scripts are public, so anyone can pay one, but it doesn't come from spending the
 *   real lock, which only the owner or the heirs can do. Among exact copies the largest is the lock.
 * - call a lock live on a service's word when a transaction we hold spends it (a slow service would show old dates).
 * - count a claim dated ahead as a spend: the coins are still there.
 * - pass off an answer as certain. `unchecked` is set when the service couldn't say whether the coins are still there, or
 *   the owner's address couldn't be read to the end in time, so there may be later dates.
 * - say "no coins" when something (the file's own transaction too) couldn't be read: it throws instead. Null means the coins were seen to leave the plan,
 *   or every record was read and there is no lock.
 */
export async function findPlanLock(
  plan: InheritancePlan,
  chain: ChainReader,
  { askMs = ASK_MS, crossCheckMs = CROSS_CHECK_MS, readMs = READ_MS, height = 0 } = {},
): Promise<FoundLock | null> {
  const want = inheritanceLock(plan).toHex();
  const txs = new Map<string, Transaction>();
  const load = async (txid: string, ms = askMs, maxHex = Infinity) => {
    const tx = txs.get(txid) ?? (await readTx(chain, txid, ms, maxHex));
    if (tx) txs.set(txid, tx);
    return tx;
  };
  /** Reads these transactions until `ms` is up. True when every one was read. */
  const loadAll = async (txids: string[], ms: number) => {
    await each(
      txids.filter((t) => !txs.has(t)),
      Date.now() + ms,
      async (txid, left) => void (await load(txid, Math.min(askMs, left), MAX_HEX)),
    );
    return txids.every((t) => txs.has(t));
  };
  const locksOf = (txid: string, keep: (p: InheritancePlan) => boolean): Tip[] =>
    locksInTx(txs.get(txid)!, plan.ownerPubKey, DUST_LOCK_SATS).flatMap((f) => (keep(f.plan) ? [{ txid, ...f }] : []));
  const samePeople = (p: InheritancePlan) => sameHeirs(p, plan);

  /** What became of `a`: moved on in a transaction (seen and checked), still there, or not known. */
  const fate = async (a: Tip): Promise<{ by: string } | 'live' | 'unknown' | 'lost'> => {
    const from = txs.get(a.txid)!;
    let early = false;
    for (const [id, t] of txs)
      if (realSpend(t, from, a.txid, a.vout)) {
        if (canBeMined(t, height)) return { by: id };
        early = true;
      }
    const state = (await spentStates(chain, a.txid, [a.vout], askMs)).get(a.vout);
    if (state !== 'spent') return state === 'live' ? 'live' : 'unknown';
    // Spent, but only seeing how tells a check-in from a withdrawal.
    const named = await within(chain.spentBy?.(a.txid, a.vout) ?? Promise.resolve(null), askMs).catch(() => null);
    const tx = named ? await load(named) : null;
    if (named && tx && realSpend(tx, from, a.txid, a.vout)) return canBeMined(tx, height) ? { by: named } : 'unknown';
    return early ? 'unknown' : 'lost';
  };

  /** Follow each lock through its check-ins to where the coins are; the largest is the lock. */
  const follow = async (queue: Tip[]) => {
    const seen = new Set<string>();
    let best: FoundLock | null = null;
    /** Coins seen to leave the plan: taken back, or claimed. */
    let left = false;
    /** The largest lock whose trail was lost. */
    let lost = 0;
    for (let at = queue.shift(); at; at = queue.shift()) {
      const { txid, vout, sats } = at;
      if (seen.has(`${txid}:${vout}`)) continue;
      seen.add(`${txid}:${vout}`);
      const f = await fate(at);
      if (f === 'lost') lost = Math.max(lost, sats);
      else if (typeof f === 'object') {
        const on = locksOf(f.by, samePeople);
        queue.push(...on);
        if (!on.length) left = true;
      } else if (sats > (best?.sats ?? 0)) {
        const live: InheritancePlan = {
          v: 1,
          ownerPubKey: plan.ownerPubKey,
          ...(plan.test ? { test: true as const } : {}),
          heirs: plan.heirs,
          heirsHeight: at.plan.heirsHeight,
          leadHeight: at.plan.leadHeight,
        };
        best = {
          slot: -1,
          txid,
          vout,
          sats,
          plan: live,
          spent: false,
          ...(f === 'unknown' ? { unchecked: true as const } : {}),
          tx: txs.get(txid)!,
        };
      }
    }
    return { best, left, lost };
  };
  /** The answer, null for "gone", or undefined when the trail was lost. */
  const settle = (r: Awaited<ReturnType<typeof follow>>, all: boolean) => {
    if (r.best && r.best.sats >= r.lost) return all ? r.best : { ...r.best, unchecked: true as const };
    return r.left && !r.lost && !r.best ? null : undefined;
  };

  const address = beaconAddress(plan.ownerPubKey);
  /** The lock the file itself names. */
  let start: Tip[] = [];
  if (plan.fundingTxid && (await load(plan.fundingTxid))) {
    // The file's dates may be newer than its funding transaction (a file saved after a check-in), so match the keys.
    start = locksOf(plan.fundingTxid, samePeople).filter((l) => plan.vout === undefined || l.vout === plan.vout);
    if (start.length) {
      // A check-in seen at the address proves the older lock was spent even when the service is behind. Anyone can pay
      // the address, so this gets a set time in all, newest first.
      const until = Date.now() + crossCheckMs;
      const all = await within(chain.history(address), crossCheckMs)
        .then((ids) => loadAll([...new Set(ids)], until - Date.now()))
        .catch(() => false);
      const a = settle(await follow([...start]), all);
      if (a !== undefined) return a;
    }
  }
  const all = await loadAll([...new Set(await within(chain.history(address), readMs))], readMs);
  // When the file's own lock was found but its trail was lost, only what was read since can show the way: another copy
  // is not that lock.
  const copies = [...txs.keys()].flatMap((t) => locksOf(t, (p) => inheritanceLock(p).toHex() === want));
  const r = await follow(start.length ? [...start] : copies);
  const a = settle(r, all);
  if (a !== undefined) return a;
  // A file that names a transaction nobody can show isn't proof of "no coins" either.
  const unseen = !!plan.fundingTxid && !txs.has(plan.fundingTxid);
  if (start.length || r.best || r.lost || !all || unseen) throw new Error(UNSURE);
  return null;
}
