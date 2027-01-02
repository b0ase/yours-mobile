/**
 * Recover change from my 12 words (3 Nov 2026).
 *
 * Why: the wallet-toolbox used to pick each change output's BRC-29 derivation (prefix and suffix, 16 random bytes each)
 * at random and keep it only in the storage row. When a device's storage was wiped, restored short, or lost an
 * in-memory payment, that change could not be found or spent from the 12 words. That stranded 28.667 BSV of the owner's
 * money and a customer's 0.94 BSV.
 *
 * Since the toolbox patch (patches/@bopen-io__wallet-toolbox-client@2.14.5.patch, "bwx: deterministic change"), new
 * change is derived from the wallet's key and the transaction's own inputs:
 *   derivationPrefix = base64(first 16 bytes of HMAC-SHA256(K, "bwx-change-v1\n" + sorted input outpoints))
 *   derivationSuffix = base64(UTF-8 of the output's vout)
 *   K = BRC-42 symmetric key to self, protocol [2, 'bwx change recovery'], key 'v1' (never leaves the key deriver).
 * So any transaction this wallet made can be checked for its change with nothing but the seed: take its inputs,
 * compute the prefix, derive each output's expected script, compare.
 *
 * What a run does (read only on chain; it writes only this wallet's storage):
 *  1. Start points: every coin storage already holds whose spender it doesn't know, and the history of every address
 *     the seed derives (identity, legacy pay and ordinals, deposit addresses).
 *  2. For each coin, ask WhatsOnChain which transaction spent it (rate-limited). For each transaction found (or seen in
 *     an address's history), recompute the change it should carry and check its outputs.
 *  3. Walk forward: each change output found is looked up in turn, until it is unspent (then it is claimed) or the
 *     depth or time limit is reached. Progress is saved after every few steps, so a later run carries on.
 *  4. Claim: a mined, unspent change output storage holds no row for is added through the toolbox's normal
 *     internalizeAction path as a 'wallet payment' with its derivation. Nothing is broadcast. A row storage already
 *     holds is never edited here (the other repair tools own those).
 * It cannot find change made with the old random derivation (before the patch): that never touched the seed.
 *
 * Which change is deterministic (review 07b, M1): the wallet's own calls (originator undefined, or the admin originator
 * registered with registerWalletOriginator), and any call whose inputs the wallet picks itself (no explicit inputs, no
 * noSendChange). A site that names inputs gets random change, so it can't replay a past payment's inputs and read its
 * change script back out of a signable transaction. Wallet-funded store, seal and send payments stay recoverable.
 *
 * A scan always finishes and never starves (reviews M2 and liveness):
 *  - start points are read again every run, and seed addresses are read before any coin is looked up;
 *  - an "unspent" answer is reused within a scan; once the walk has drained, answers older than recheckMs are asked
 *    again in one pass per scan (claims re-check before writing, so an old answer never adds a spent coin);
 *  - an item that fails maxTries runs is given up on and reported; a scan "expires" after maxRuns runs or maxAgeMs,
 *    which only gives those items another chance: queues, spends and examined transactions are kept;
 *  - a finished scan's next tap starts a new scan that keeps the spends WhatsOnChain reported mined;
 *  - "Start fresh" begins again from the ids of every coin the saved search knew. One that can't be read is only replaced
 *    once the person has been told what that may cost.
 * Runs are per account, WhatsOnChain calls time out, and the claims fit inside the run's time budget. It refuses to run
 * while the remote store is the active one (review L1).
 */
import { Hash, P2PKH, Transaction, Utils } from '@bsv/sdk';
import { Wallet } from '@bsv/wallet-toolbox-client';
import { brc29Script, type TxidRecoverDeps } from './recoverByTxid';
import { readSpentRows } from './wocSpentRows';

const TXID = /^[0-9a-f]{64}$/;
const OUTPOINT = /^[0-9a-f]{64}\.(?:0|[1-9]\d{0,9})$/;

/** The toolbox patch's derivation, read from the patched Wallet class (one copy of the formula). */
type ChangeStatics = {
  bwxChangePrefix: (kd: unknown, outpoints: string[]) => string | undefined;
  bwxChangeSuffix: (vout: number) => string;
};
function statics(): ChangeStatics {
  const W = Wallet as unknown as Partial<ChangeStatics>;
  if (typeof W.bwxChangePrefix !== 'function' || typeof W.bwxChangeSuffix !== 'function')
    throw new Error('this build has no deterministic change (toolbox patch missing)');
  return W as ChangeStatics;
}

export type SeedKeyDeriver = TxidRecoverDeps['keyDeriver'] & {
  deriveSymmetricKey: (protocolID: [0 | 1 | 2, string], keyID: string, counterparty: string) => unknown;
};

/** The change derivation for one output of a transaction with these inputs ("txid.vout"). */
export function changeDerivation(
  kd: SeedKeyDeriver,
  inputOutpoints: string[],
  vout: number,
): { derivationPrefix: string; derivationSuffix: string } | undefined {
  const s = statics();
  const derivationPrefix = s.bwxChangePrefix(kd, inputOutpoints);
  return derivationPrefix ? { derivationPrefix, derivationSuffix: s.bwxChangeSuffix(vout) } : undefined;
}

export type FoundChange = { vout: number; satoshis: number; derivationPrefix: string; derivationSuffix: string };

/** Every output of tx that is this wallet's deterministic change (empty for anyone else's transaction). */
export function deterministicChangeOf(kd: SeedKeyDeriver, tx: Transaction): FoundChange[] {
  const inputs = tx.inputs.map((i) => `${(i.sourceTXID ?? '').toLowerCase()}.${i.sourceOutputIndex}`);
  const s = statics();
  const derivationPrefix = s.bwxChangePrefix(kd, inputs);
  if (!derivationPrefix) return [];
  const out: FoundChange[] = [];
  tx.outputs.forEach((o, vout) => {
    const script = o.lockingScript.toHex();
    // P2PKH only (76a914 <20 bytes> 88ac): skip the derivation for anything else.
    if (script.length !== 50 || !script.startsWith('76a914') || !script.endsWith('88ac')) return;
    const derivationSuffix = s.bwxChangeSuffix(vout);
    if (brc29Script(kd, { derivationPrefix, derivationSuffix }) === script)
      out.push({ vout, satoshis: o.satoshis ?? 0, derivationPrefix, derivationSuffix });
  });
  return out;
}

/** Mark an originator as the wallet itself: its calls may name inputs and still get deterministic change (sweeps). */
export function registerWalletOriginator(originator: string): void {
  const W = Wallet as unknown as { bwxWalletOriginators?: Set<string> };
  W.bwxWalletOriginators?.add(originator);
}

/** A spend answer; confirmed = WhatsOnChain says the spending transaction is mined (such answers never change). */
export type SpendState =
  | { state: 'unspent' }
  | { state: 'spent'; by: string; confirmed?: boolean }
  | { state: 'unclear' };

type F = (url: string, init?: RequestInit) => Promise<Response>;

type WocOptions = {
  /** A pacer to share with another lookup (wocChainLookups). */
  pacing?: ReturnType<typeof wocPacing>;
  fetch?: F;
  network?: 'main' | 'test';
  minIntervalMs?: number;
  attempts?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Calls to anonymous WhatsOnChain (about 3 a second): spaced by minIntervalMs, each abandoned after timeoutMs even if
 * the fetch ignores its abort signal. Shared by the spend and history clients below.
 */
function wocPacing(o: WocOptions) {
  const f = o.fetch ?? ((u, i) => fetch(u, i));
  const gap = o.minIntervalMs ?? 350;
  const timeoutMs = o.timeoutMs ?? 15_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let next = 0;
  let chain = Promise.resolve();
  const slot = () => {
    const mine = chain.then(async () => {
      const wait = next - Date.now();
      if (wait > 0) await sleep(wait);
      next = Date.now() + gap;
    });
    chain = mine.catch(() => undefined);
    return mine;
  };
  const timed = async (url: string, init?: RequestInit): Promise<Response> => {
    const ctl = typeof AbortController === 'function' ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        f(url, { ...init, credentials: 'omit', signal: ctl?.signal }),
        new Promise<never>((_, no) => {
          timer = setTimeout(() => {
            ctl?.abort();
            no(new Error(`WhatsOnChain did not answer in ${Math.round(timeoutMs / 1000)} s`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return { slot, timed, sleep, net: o.network ?? 'main', attempts: o.attempts ?? 4 };
}

/**
 * WhatsOnChain's spender for an outpoint ("txid.vout"): GET /tx/<txid>/<vout>/spent, 404 = unspent (the route the wallet
 * already uses, services/unsentExpiry.ts). Calls are spaced (anonymous WhatsOnChain allows about 3 a second), each has a
 * timeout, and a 429, 5xx, timeout or network error is retried with growing waits. Anything still unclear is reported
 * as unclear, never as spent or unspent.
 */
export function wocSpentLookup(o: WocOptions = {}): (outpoint: string) => Promise<SpendState> {
  const { slot, timed, sleep, net, attempts } = o.pacing ?? wocPacing(o);
  return async (outpoint) => {
    if (!OUTPOINT.test(outpoint)) return { state: 'unclear' };
    const [txid, vout] = outpoint.split('.');
    for (let i = 0; i < attempts; i++) {
      await slot();
      try {
        const r = await timed(`https://api.whatsonchain.com/v1/bsv/${net}/tx/${txid}/${vout}/spent`);
        if (r.status === 404) return { state: 'unspent' };
        if (r.status === 429 || r.status >= 500) {
          await sleep(Math.min(8000, 1000 * 2 ** i));
          continue;
        }
        if (!r.ok) return { state: 'unclear' };
        const j = (await r.json()) as { txid?: unknown; status?: unknown };
        return typeof j.txid === 'string' && TXID.test(j.txid.toLowerCase())
          ? { state: 'spent', by: j.txid.toLowerCase(), confirmed: j.status === 'confirmed' }
          : { state: 'unclear' };
      } catch {
        await sleep(Math.min(8000, 1000 * 2 ** i));
      }
    }
    return { state: 'unclear' };
  };
}

/**
 * WhatsOnChain's word on whether a transaction exists (GET /tx/hash/<txid>: 200 known, 404 unknown), paced and retried
 * like wocSpentLookup. /spent answers 404 for an outpoint WoC has never seen, so a backup row is "unspent" only when its
 * transaction is known too (services/inboundSync.ts, review 16 F4).
 */
export function wocTxKnownLookup(o: WocOptions = {}): (txid: string) => Promise<'known' | 'unknown' | 'unclear'> {
  const { slot, timed, sleep, net, attempts } = o.pacing ?? wocPacing(o);
  return async (txid) => {
    if (!TXID.test(txid)) return 'unclear';
    for (let i = 0; i < attempts; i++) {
      await slot();
      try {
        const r = await timed(`https://api.whatsonchain.com/v1/bsv/${net}/tx/hash/${txid}`);
        if (r.status === 404) return 'unknown';
        if (r.status === 429 || r.status >= 500) {
          await sleep(Math.min(8000, 1000 * 2 ** i));
          continue;
        }
        if (!r.ok) return 'unclear';
        const j = (await r.json().catch(() => null)) as { txid?: unknown; hash?: unknown } | null;
        const id = typeof j?.txid === 'string' ? j.txid : typeof j?.hash === 'string' ? j.hash : '';
        return id.toLowerCase() === txid ? 'known' : 'unclear';
      } catch {
        await sleep(Math.min(8000, 1000 * 2 ** i));
      }
    }
    return 'unclear';
  };
}

/** WhatsOnChain takes at most this many coins in one request. */
export const WOC_LOOK_MAX = 20;
/**
 * WhatsOnChain's word on up to WOC_LOOK_MAX coins in one request (POST /utxos/spent), paced and retried like
 * wocSpentLookup. Each row names its coin: with a spender, spent; with none, unspent; and one whose transaction or output
 * it has never seen comes back "spent" by its own txid with the status "Unknown UTXO" (checked against it, 30 Dec 2026).
 * A coin with an error, or no row, is left out: no answer.
 */
export function wocLookMany(
  o: WocOptions = {},
): (outpoints: string[]) => Promise<Map<string, SpendState | { state: 'unknown' }>> {
  const { slot, timed, sleep, net, attempts } = o.pacing ?? wocPacing(o);
  return async (outpoints) => {
    const out = new Map<string, SpendState | { state: 'unknown' }>();
    const ask = [...new Set(outpoints)].filter((op) => OUTPOINT.test(op)).slice(0, WOC_LOOK_MAX);
    if (!ask.length) return out;
    const utxos = ask.map((op) => ({ txid: op.slice(0, 64), vout: Number(op.slice(65)) }));
    for (let i = 0; i < attempts; i++) {
      await slot();
      try {
        const r = await timed(`https://api.whatsonchain.com/v1/bsv/${net}/utxos/spent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ utxos }),
        });
        if (r.status === 429 || r.status >= 500) {
          await sleep(Math.min(8000, 1000 * 2 ** i));
          continue;
        }
        if (!r.ok) return out;
        const rows: unknown = await r.json();
        return readSpentRows(rows, ask);
      } catch {
        await sleep(Math.min(8000, 1000 * 2 ** i));
      }
    }
    return out;
  };
}

/** A transaction as the chain has it: its raw bytes (which hash to the txid), not there, or no clear answer. */
export type ChainTxAnswer = { state: 'found'; rawTx: number[] } | { state: 'unknown' } | { state: 'unclear' };

/**
 * A transaction's raw bytes from WhatsOnChain (GET /tx/<txid>/hex), paced and retried like wocSpentLookup: what an
 * output really locks and holds, whatever a backup row claims (services/inboundSync.ts, review 16d D5). 404 is
 * unknown; bytes that don't hash to the txid are unclear, never "found".
 */
export function wocRawTxLookup(o: WocOptions = {}): (txid: string) => Promise<ChainTxAnswer> {
  const { slot, timed, sleep, net, attempts } = o.pacing ?? wocPacing(o);
  return async (txid) => {
    if (!TXID.test(txid)) return { state: 'unclear' };
    for (let i = 0; i < attempts; i++) {
      await slot();
      try {
        const r = await timed(`https://api.whatsonchain.com/v1/bsv/${net}/tx/${txid}/hex`);
        if (r.status === 404) return { state: 'unknown' };
        if (r.status === 429 || r.status >= 500) {
          await sleep(Math.min(8000, 1000 * 2 ** i));
          continue;
        }
        if (!r.ok) return { state: 'unclear' };
        const text = (await r.text()).trim().toLowerCase();
        if (!/^[0-9a-f]+$/.test(text)) return { state: 'unclear' };
        const tx = Transaction.fromHex(text);
        return tx.id('hex') === txid ? { state: 'found', rawTx: tx.toBinary() } : { state: 'unclear' };
      } catch {
        await sleep(Math.min(8000, 1000 * 2 ** i));
      }
    }
    return { state: 'unclear' };
  };
}

/**
 * The chain questions the inbound sync check asks (services/inboundSync.ts), sharing ONE pacer so together they stay
 * within anonymous WhatsOnChain's ~3 calls a second (review 16b, R4: two pacers doubled the rate, and the 429s).
 */
export function wocChainLookups(o: WocOptions = {}) {
  const pacing = wocPacing(o);
  const shared = { ...o, pacing };
  return {
    spent: wocSpentLookup(shared),
    txKnown: wocTxKnownLookup(shared),
    chainTx: wocRawTxLookup(shared),
    look: wocLookMany(shared),
  };
}

/** WhatsOnChain's script hash for a locking script: sha256 of the script's bytes, byte-reversed, as hex. */
export const wocScriptHash = (scriptHex: string): string =>
  Utils.toHex(Hash.sha256(Utils.toArray(scriptHex, 'hex')).reverse());

/**
 * Every transaction that touched an address, from WhatsOnChain's script history (release click-through, 4 Nov 2026,
 * F-B). The toolbox's getScriptHashHistory reported WhatsOnChain's 404 for an address with no history as an error, so
 * every unused seed address read as "the network was busy" and was given up after 3 runs; and it read only the first
 * page, while WhatsOnChain returns confirmed history 100 entries a page.
 *  - 404 on the FIRST page of the history call = the address has no history: an empty list. Any other 404 (a later
 *    page) is unclear.
 *  - Every page is read, following nextPageToken (?token=…), confirmed and unconfirmed history alike, up to maxPages
 *    each; a longer history is unclear, never a silently cut list.
 *  - 429, 5xx, timeouts and network errors are retried with growing waits; an answer that is still unclear, a non-empty
 *    `error` or a body that isn't a history page gives undefined (unclear), never "no history".
 */
export function wocAddressHistory(
  o: WocOptions & { maxPages?: number } = {},
): (address: string) => Promise<string[] | undefined> {
  const { slot, timed, sleep, net, attempts } = wocPacing(o);
  const maxPages = o.maxPages ?? 200;
  type Page = { items: unknown[]; next?: string } | 'none' | undefined;
  const page = async (url: string, first: boolean): Promise<Page> => {
    for (let i = 0; i < attempts; i++) {
      await slot();
      try {
        const r = await timed(url);
        if (r.status === 404) return first ? 'none' : undefined;
        if (r.status === 429 || r.status >= 500) {
          await sleep(Math.min(8000, 1000 * 2 ** i));
          continue;
        }
        if (!r.ok) return undefined;
        const j = (await r.json()) as { result?: unknown; nextPageToken?: unknown; error?: unknown };
        if (!j || !Array.isArray(j.result) || (typeof j.error === 'string' && j.error !== '')) return undefined;
        const next = typeof j.nextPageToken === 'string' && j.nextPageToken !== '' ? j.nextPageToken : undefined;
        return { items: j.result, next };
      } catch {
        await sleep(Math.min(8000, 1000 * 2 ** i));
      }
    }
    return undefined;
  };
  const history = async (hash: string, kind: 'confirmed' | 'unconfirmed'): Promise<string[] | undefined> => {
    const base = `https://api.whatsonchain.com/v1/bsv/${net}/script/${hash}/${kind}/history`;
    const out: string[] = [];
    let token: string | undefined;
    for (let n = 0; n < maxPages; n++) {
      const p = await page(token ? `${base}?token=${encodeURIComponent(token)}` : base, n === 0);
      if (p === 'none') return out;
      if (!p) return undefined;
      for (const it of p.items) {
        const txid = String((it as { tx_hash?: unknown })?.tx_hash ?? '').toLowerCase();
        if (TXID.test(txid)) out.push(txid);
      }
      if (!p.next) return out;
      token = p.next;
    }
    return undefined;
  };
  return async (address) => {
    const script = p2pkhHex(address);
    if (!script) return [];
    const hash = wocScriptHash(script);
    const confirmed = await history(hash, 'confirmed');
    if (!confirmed) return undefined;
    const unconfirmed = await history(hash, 'unconfirmed');
    if (!unconfirmed) return undefined;
    return [...new Set([...confirmed, ...unconfirmed])];
  };
}

/** What the walk found for one change output. */
export type FoundEntry = {
  txid: string;
  vout: number;
  satoshis: number;
  /**
   * unspent: found, not added yet. spent: the chain (or storage) names a spender, so the walk goes on from there.
   * restored: added this scan. already: storage already holds it as spendable. held: storage holds a row for it that
   * this tool leaves alone. pending: its transaction isn't mined yet. failed: adding it failed (tried again next run).
   */
  state: 'unspent' | 'spent' | 'restored' | 'already' | 'held' | 'pending' | 'failed';
  detail?: string;
};

/** Work the walk could not finish (network busy, not served yet); tried again next run, up to maxTries runs. */
type Retry = { kind: 'tx' | 'outpoint' | 'address'; id: string; depth: number; tries: number };

/** Saved between runs (no keys or derivations: only public outpoints, txids and amounts). */
export type SeedChangeState = {
  v: 3;
  startedAt: number;
  updatedAt: number;
  /** Runs since the scan began or last expired; expiry only gives items given up on another chance. */
  runs: number;
  done: boolean;
  /** This scan's one pass re-asking stale "unspent" answers has been made (it runs once the walk has drained). */
  rechecked: boolean;
  /** Seed addresses whose history is still to be read (a queue; each is read once per scan). */
  addresses: string[];
  /** Seed addresses read in this scan, and when (the recheck pass reads those older than recheckMs again). */
  addressesRead: [string, number][];
  /** Transactions to examine, with their walk depth: what spent this wallet's own coins, first. */
  txs: [string, number][];
  /** …and those only read in an address's history (anybody's payments to it), after every coin of the wallet's own. */
  seenTxs?: string[];
  /** Outpoints whose spender is still to be looked up, with their depth. */
  outpoints: [string, number][];
  examined: string[];
  /** Spender per outpoint ('' = unspent). */
  spends: [string, string][];
  /** When each "unspent" answer was given (the recheck pass re-asks those older than recheckMs). */
  unspentAt: [string, number][];
  /** Outpoints whose spend WhatsOnChain reported mined: kept into the next scan, so a re-scan needn't ask again. */
  confirmed: string[];
  retry: Retry[];
  /** Items that failed maxTries runs: skipped until the scan expires or Start fresh. */
  gaveUp: Retry[];
  found: FoundEntry[];
  tooDeep: number;
  stats: { lookups: number; txs: number; addresses: number };
  /** Every coin known when the last scan ended ("txid.0,1,4"): where the next scan starts, beside storage's own. */
  known?: string[];
  /** The restore this scan was begun for (services/changeSearch.ts). */
  restartedFor?: number;
};

/** Coins as "txid.vout", written by transaction: about 80 bytes for a payment, however much change it has. */
const pack = (outpoints: Iterable<string>): string[] => {
  const by = new Map<string, Set<string>>();
  for (const o of outpoints) {
    if (!OUTPOINT.test(o)) continue;
    const [txid, vout] = o.split('.');
    by.set(txid, (by.get(txid) ?? new Set()).add(vout));
  }
  return [...by].map(([txid, vouts]) => `${txid}.${[...vouts].join(',')}`);
};
const unpack = (packed: string[]): string[] =>
  packed.flatMap((p) => {
    const [txid, vouts = ''] = String(p).split('.');
    return vouts.split(',').map((v) => `${txid}.${v}`);
  });
/** Every coin a scan has heard of, whatever it made of it. */
const knownTo = (s: SeedChangeState): string[] => [
  ...unpack(s.known ?? []),
  ...s.outpoints.map(([o]) => o),
  ...s.spends.map(([o]) => o),
  ...s.found.map((f) => `${f.txid}.${f.vout}`),
  ...[...s.retry, ...s.gaveUp].filter((r) => r.kind === 'outpoint').map((r) => r.id),
];
/** …and every transaction it knew only by its id. */
const txsKnownTo = (s: SeedChangeState): string[] => [
  ...(s.seenTxs ?? []),
  ...s.txs.map(([t]) => t),
  ...[...s.retry, ...s.gaveUp].filter((r) => r.kind === 'tx').map((r) => r.id),
];
/**
 * A new scan that starts from everything `old` had heard of, with nothing taken as examined or added: the records those
 * answers were about may be gone, and a coin paid by name is on no address the words make. `mined`: spends reported
 * mined are kept (they never change), so they needn't be asked about again.
 */
const startingFrom = (old: SeedChangeState, now: number, mined: boolean): SeedChangeState => {
  const s = fresh(now);
  s.outpoints = [...new Set(knownTo(old))].filter((o) => OUTPOINT.test(o)).map((o) => [o, 0]);
  s.seenTxs = [...new Set(txsKnownTo(old))].filter((t) => TXID.test(t));
  if (mined) {
    const confirmed = new Set(old.confirmed);
    s.spends = old.spends.filter(([o, by]) => by !== '' && confirmed.has(o));
    s.confirmed = s.spends.map(([o]) => o);
  }
  return s;
};

/** All that a later scan needs of one that is over: the ids to start from. Small, whatever was found on the way. */
const endedFrom = (s: SeedChangeState, now: number): SeedChangeState => ({
  ...fresh(s.startedAt),
  updatedAt: now,
  runs: s.runs,
  done: true,
  restartedFor: s.restartedFor,
  known: pack(knownTo(s)),
  seenTxs: [...new Set(txsKnownTo(s))],
});

const isText = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isPair = (second: (x: unknown) => boolean) => (x: unknown) =>
  Array.isArray(x) && x.length === 2 && isText(x[0]) && second(x[1]);
const isRetry = (x: unknown) => {
  const r = x as Retry | null;
  return !!r && ['tx', 'outpoint', 'address'].includes(r.kind) && isText(r.id) && isNum(r.depth) && isNum(r.tries);
};
const isFound = (x: unknown) => {
  const f = x as FoundEntry | null;
  return !!f && isText(f.txid) && isNum(f.vout) && isNum(f.satoshis) && isText(f.state);
};
const LISTS: Record<string, (x: unknown) => boolean> = {
  addresses: isText,
  addressesRead: isPair(isNum),
  txs: isPair(isNum),
  outpoints: isPair(isNum),
  examined: isText,
  spends: isPair(isText),
  unspentAt: isPair(isNum),
  confirmed: isText,
  retry: isRetry,
  gaveUp: isRetry,
  found: isFound,
};
const LATER_LISTS: Record<string, (x: unknown) => boolean> = { seenTxs: isText, known: isText };
/** The saved scan with whatever in it can't be used left out, and whether that was anything. */
function readable(loaded: unknown): { s: SeedChangeState; damaged: boolean } {
  const s = fresh(0);
  const from = (loaded && typeof loaded === 'object' ? loaded : {}) as Record<string, unknown>;
  let damaged = from.v !== 3;
  for (const [name, ok] of Object.entries({ ...LISTS, ...LATER_LISTS })) {
    const list = from[name];
    if (list === undefined && name in LATER_LISTS) continue;
    const good = Array.isArray(list) ? list.filter(ok) : [];
    if (!Array.isArray(list) || good.length < list.length) damaged = true;
    (s as unknown as Record<string, unknown>)[name] = good;
  }
  for (const name of ['startedAt', 'updatedAt', 'runs', 'tooDeep'] as const)
    if (isNum(from[name])) s[name] = from[name];
    else damaged = true;
  const stats = from.stats as SeedChangeState['stats'] | undefined;
  if (stats && isNum(stats.lookups) && isNum(stats.txs) && isNum(stats.addresses)) s.stats = { ...stats };
  else damaged = true;
  s.done = from.done === true;
  s.rechecked = from.rechecked === true;
  if (isNum(from.restartedFor)) s.restartedFor = from.restartedFor;
  return { s, damaged };
}

export type SeedChangeKV = { load: () => Promise<SeedChangeState | null>; save: (s: SeedChangeState) => Promise<void> };

/** The claim's verdict per output (services/seedChangeWiring.ts: the toolbox's internalize path). */
export type ClaimResult = { vout: number; state: FoundEntry['state']; detail?: string }[];

export type SeedChangeDeps = {
  keyDeriver: SeedKeyDeriver;
  /**
   * Start points from storage, read on every run. open: outputs whose spender is looked up on chain. settled: outputs
   * storage holds as spent by a completed (mined) payment of its own, with that payment's txid. The walk takes the
   * spender from storage (no network call) and still examines it, so change rows missing from storage, all or some, are
   * found (review L2).
   */
  storageOutpoints: () => Promise<{
    open: string[];
    settled: [string, string][];
    /** Backups this wallet has that couldn't be read: coins only they know of are missing from `open`. */
    unread?: number;
  }>;
  /** Addresses the seed derives (each history is read once per scan, ahead of coins up to 30% of a run). */
  seedAddresses: () => Promise<string[]>;
  /** Txids in an address's history (funding and spending); undefined when it couldn't be read. */
  addressHistory: (address: string) => Promise<string[] | undefined>;
  spentBy: (outpoint: string) => Promise<SpendState>;
  getRawTx: (txid: string) => Promise<number[] | undefined>;
  /** Add unspent change of one mined transaction to storage (never broadcasts; re-checks unspent first). */
  claim: (txid: string, change: FoundChange[]) => Promise<ClaimResult>;
  /** Ask for what was added to be saved to the backups, once at the end. Never waited on with the storage held. */
  pushBackups?: () => unknown;
  /** No payment of the person's own is running (services/ownPayments.ts): waited for before a run and each addition. */
  idle?: () => Promise<void>;
  /** After a restore: a new scan, once for this restore, from every coin the saved one had heard of. */
  restartFor?: number;
  /** A reason not to run at all (e.g. the remote store is still the active one), or undefined. */
  refusal?: () => string | undefined;
  /** A new scan ("Start fresh"): only which coins to start from is kept of the saved one. */
  fresh?: boolean;
  /** …also when the saved one can't be read or is damaged: the person was told what that may cost. */
  freshAnyway?: boolean;
  kv: SeedChangeKV;
  progress?: (step: string) => void;
  log?: (msg: string) => void;
  now?: () => number;
  /** True: stop as at the time limit, saving how far it got (the wallet was locked or another account opened). */
  stop?: () => boolean;
  /** Per-run time budget, claims included (default 4 min). */
  runMs?: number;
  /** Transactions one run examines (default 20 000); the next run goes on from there. */
  maxTxs?: number;
  /** Runs an item may fail before it is given up on (default 3). */
  maxTries?: number;
  /**
   * After this many runs (default 20) or this age (default 2 days) a scan expires: items given up on get another chance.
   * Walk progress (queues, spends, examined transactions, found change) is always kept.
   */
  maxRuns?: number;
  maxAgeMs?: number;
  /**
   * Once the walk has drained, "unspent" answers older than this (default 10 min) are asked again, once per scan: the
   * coin may have been spent, and that payment lost, since. Claims re-check before writing, so a stale answer never adds
   * a spent coin; it only delays finding a later loss until the end of the walk.
   */
  recheckMs?: number;
};

export type SeedChangeReport = {
  /** The whole walk finished (nothing queued or waiting to retry). The next run starts a new scan. */
  done: boolean;
  /** This run stopped at its time budget; the next run carries on from the saved state. */
  paused: boolean;
  restoredSats: number;
  /** Of that, what this run added. */
  addedSats: number;
  restored: number;
  alreadySats: number;
  pendingSats: number;
  heldSats: number;
  failed: number;
  /** Items waiting to be tried again next run. */
  retry: number;
  /** Items skipped after maxTries failed runs. */
  gaveUp: number;
  /** Payments and coins left for the next run when this one reached its limit. */
  tooDeep: number;
  /** Backups that couldn't be read: what only they know of was not looked for. */
  unread: number;
  /** How far this run got couldn't be saved, so the next one begins where this one did. */
  unsaved: boolean;
  examined: number;
  lookups: number;
  runs: number;
  error?: string;
  /** The saved scan couldn't be read, or only part of it could: nothing was done, and only Start fresh goes on. */
  damaged?: 'unreadable' | 'damaged';
};

const fresh = (now: number): SeedChangeState => ({
  v: 3,
  startedAt: now,
  updatedAt: now,
  runs: 0,
  done: false,
  rechecked: false,
  addresses: [],
  addressesRead: [],
  txs: [],
  outpoints: [],
  examined: [],
  spends: [],
  unspentAt: [],
  confirmed: [],
  retry: [],
  gaveUp: [],
  found: [],
  tooDeep: 0,
  stats: { lookups: 0, txs: 0, addresses: 0 },
});

/**
 * The state this run starts from.
 * - Nothing saved, or an older format: a new scan.
 * - Start fresh, the last scan finished, or the account was restored since: a new scan that starts from every coin the
 *   saved one had heard of, each to be asked about again. The saved one is only replaced once the new one is saved.
 * - The scan expired (maxRuns runs or maxAgeMs): the same scan, with items given up on queued again. Nothing else is
 *   reset, so a long walk never loses its progress.
 * - Otherwise: carry on.
 */
function startState(
  loaded: SeedChangeState | null,
  deps: SeedChangeDeps,
  t0: number,
  maxRuns: number,
  maxAgeMs: number,
) {
  if (!loaded) return fresh(t0);
  const restart = deps.restartFor !== undefined && loaded.restartedFor !== deps.restartFor;
  const anew = deps.fresh || deps.freshAnyway;
  if (anew || loaded.done || restart) return startingFrom(loaded, t0, !anew && !restart);
  if (loaded.runs >= maxRuns || t0 - loaded.startedAt > maxAgeMs) {
    for (const r of loaded.gaveUp.splice(0)) loaded.retry.push({ ...r, tries: 0 });
    loaded.runs = 0;
    loaded.startedAt = t0;
  }
  return loaded;
}

const bsv = (sats: number) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, '');

/** One run at a time per account; a second tap on the same account joins the run in flight. */
const running = new Map<string, Promise<SeedChangeReport>>();

export function recoverSeedChange(deps: SeedChangeDeps): Promise<SeedChangeReport> {
  const account = deps.keyDeriver.identityKey;
  const inFlight = running.get(account);
  if (inFlight) return inFlight;
  const run = runOnce(deps).finally(() => {
    running.delete(account);
  });
  running.set(account, run);
  return run;
}

/** The search has stopped trying by itself: only the ids are kept. Left alone when it can't be read, or while one runs. */
export async function keepOnlyIds(account: string, kv: SeedChangeKV, now = Date.now()): Promise<void> {
  const saved: unknown = await kv.load();
  if (!saved || running.has(account)) return;
  const { s, damaged } = readable(saved);
  if (!damaged && !(s.done && s.known)) await kv.save(endedFrom(s, now));
}

const CLAIMABLE: FoundEntry['state'][] = ['unspent', 'pending', 'failed'];

async function runOnce(deps: SeedChangeDeps): Promise<SeedChangeReport> {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const progress = deps.progress ?? (() => undefined);
  const stop = deps.stop ?? (() => false);
  const t0 = now();
  const runMs = deps.runMs ?? 240_000;
  // The walk stops at 80% of the budget so the claims fit inside it (the extension worker is killed at 5 min).
  const walkMs = Math.floor(runMs * 0.8);
  const maxTxs = deps.maxTxs ?? 20_000;
  const maxTries = deps.maxTries ?? 3;
  const maxRuns = deps.maxRuns ?? 20;
  const maxAgeMs = deps.maxAgeMs ?? 2 * 24 * 3600_000;
  const recheckMs = deps.recheckMs ?? 10 * 60_000;
  // Address histories may use at most this much of a run while coins are waiting (review 07c F1).
  const addressMs = Math.floor(walkMs * 0.3);

  const refused = deps.refusal?.();
  if (refused) return { ...emptyReport(), error: refused };

  await deps.idle?.();
  let loaded: SeedChangeState | null = null;
  // Neither is taken for "nothing saved": a new scan would be written over one that may be the only way to some coins.
  const cant = (damaged: 'unreadable' | 'damaged', why: string): SeedChangeReport => ({
    ...emptyReport(),
    damaged,
    error: `the saved search couldn’t be read (${why})`,
  });
  try {
    const saved: unknown = await deps.kv.load();
    const version = (saved as { v?: unknown } | null)?.v;
    if (saved != null && version !== 1 && version !== 2) {
      const r = readable(saved);
      if (r.damaged && !deps.freshAnyway) return cant('damaged', 'part of it is missing');
      loaded = r.s;
    }
  } catch (e) {
    if (!deps.freshAnyway) return cant('unreadable', e instanceof Error ? e.message : String(e));
  }
  const s = startState(loaded, deps, t0, maxRuns, maxAgeMs);
  s.restartedFor = deps.restartFor ?? s.restartedFor;
  s.runs++;
  const examined = new Set(s.examined);
  const spends = new Map(s.spends);
  const unspentAt = new Map(s.unspentAt);
  const confirmed = new Set(s.confirmed);
  const addressesRead = new Map(s.addressesRead);
  const key = (txid: string, vout: number) => `${txid}.${vout}`;
  const found = new Map(s.found.map((f) => [key(f.txid, f.vout), f]));
  const tag = (kind: Retry['kind'], id: string) => `${kind}:${id}`;
  const gaveUp = new Set(s.gaveUp.map((r) => tag(r.kind, r.id)));
  const tries = new Map(s.retry.map((r) => [tag(r.kind, r.id), r.tries]));
  const fail = (kind: Retry['kind'], id: string, depth: number) => {
    const n = (tries.get(tag(kind, id)) ?? 0) + 1;
    tries.set(tag(kind, id), n);
    if (n >= maxTries) {
      s.gaveUp.push({ kind, id, depth, tries: n });
      gaveUp.add(tag(kind, id));
      log(`[seedChange] gave up on ${kind} ${id} after ${n} tries`);
    } else s.retry.push({ kind, id, depth, tries: n });
  };

  let unsaved = false;
  let unread = 0;
  const save = async () => {
    s.examined = [...examined];
    s.spends = [...spends];
    s.unspentAt = [...unspentAt].filter(([o]) => spends.get(o) === '');
    s.confirmed = [...confirmed].filter((o) => !!spends.get(o));
    s.addressesRead = [...addressesRead];
    s.found = [...found.values()];
    s.updatedAt = now();
    unsaved = await deps.kv.save(s).then(
      () => false,
      (e: unknown) => {
        log(`[seedChange] saving progress failed: ${String(e)}`);
        return true;
      },
    );
  };
  /**
   * The end: only the coins' ids are kept (the next scan starts from them too), not what was found about each, which is
   * about 700 bytes a payment for nothing.
   */
  const saveEnded = async () => {
    await save(); // gathers it all into `s`
    unsaved = await deps.kv.save(endedFrom(s, now())).then(
      () => false,
      () => true,
    );
  };
  const say = () => {
    const total = [...found.values()]
      .filter((f) => f.state === 'unspent' || f.state === 'restored')
      .reduce((n, f) => n + f.satoshis, 0);
    progress(
      `Checked ${s.stats.lookups} coins and ${s.stats.txs} payments${total ? `, found ${bsv(total)} BSV` : ''}…`,
    );
  };
  let restoredNow = 0;
  const tally = (): SeedChangeReport => {
    const all = [...found.values()];
    const sum = (k: FoundEntry['state']) => all.filter((f) => f.state === k).reduce((t, f) => t + f.satoshis, 0);
    return {
      done: s.done,
      paused: false,
      restoredSats: sum('restored'),
      addedSats: restoredNow,
      restored: all.filter((f) => f.state === 'restored').length,
      alreadySats: sum('already'),
      pendingSats: sum('pending'),
      heldSats: sum('held'),
      failed: all.filter((f) => f.state === 'failed').length,
      retry: s.retry.length,
      gaveUp: s.gaveUp.length,
      tooDeep: s.tooDeep,
      unread,
      unsaved,
      examined: s.stats.txs,
      lookups: s.stats.lookups,
      runs: s.runs,
    };
  };

  try {
    // 1. Unfinished work from the last run goes back in its queue first.
    for (const r of s.retry.splice(0)) {
      if (r.kind === 'tx') s.txs.push([r.id, r.depth]);
      else if (r.kind === 'outpoint') s.outpoints.push([r.id, r.depth]);
      else s.addresses.push(r.id);
    }
    // 2. Start points, read again on every run: storage changes (a coin restored in an earlier run may have been
    //    spent and lost again since), and so do the seed addresses' histories.
    progress('Reading this wallet’s records…');
    const fromStorage = await deps.storageOutpoints();
    unread = fromStorage.unread ?? 0;
    const settled = new Map(fromStorage.settled);
    const queued = new Set(s.outpoints.map(([o]) => o));
    const openStarts: [string, number][] = [];
    const settledStarts: [string, number][] = [];
    const enqueue = (o: string, into: [string, number][], depth = 0) => {
      if (!OUTPOINT.test(o) || queued.has(o) || gaveUp.has(tag('outpoint', o))) return;
      const by = spends.get(o);
      if (by === '' || (by && examined.has(by))) return; // answered and followed already
      queued.add(o);
      into.push([o, depth]);
    };
    for (const o of fromStorage.open) enqueue(o, openStarts);
    // Change found earlier and not yet in the wallet whose spend isn't known: look it up.
    for (const f of found.values()) if (CLAIMABLE.includes(f.state)) enqueue(key(f.txid, f.vout), openStarts);
    for (const [o] of fromStorage.settled) enqueue(o, settledStarts);
    // The stack pops from the end: the walk in progress carries on first, then open coins (where losses are), and only
    // then storage's settled history, so the transaction cap can't use itself up before an open coin (review 07c F2).
    s.outpoints = [...settledStarts, ...openStarts, ...s.outpoints];
    progress('Listing the addresses your 12 words make…');
    const seedScripts = new Set<string>();
    for (const a of new Set(await deps.seedAddresses())) {
      const script = p2pkhHex(a);
      if (script) seedScripts.add(script);
      // Once per scan (review 07c F1): re-reading every address every run could leave no time for any coin.
      if (!addressesRead.has(a) && !s.addresses.includes(a) && !gaveUp.has(tag('address', a))) s.addresses.push(a);
    }
    await save();

    let steps = 0;
    let addressSpent = 0;
    let seenTaken = 0;
    const examinedBefore = examined.size;
    const full = () => examined.size - examinedBefore >= maxTxs;
    s.seenTxs ??= [];
    while (now() - t0 < walkMs && !stop() && !full()) {
      if (++steps % 20 === 0) {
        await save();
        say();
      }
      // a. Examine a transaction: does it carry this wallet's change, or pay a seed address?
      // What spent the wallet's own coins first. One only seen in an address's history may be a stranger's: while coins
      // are waiting, those take no more than the addresses' share of the time, and a quarter of the run's limit.
      const waiting = s.outpoints.length + s.addresses.length > 0;
      const seenToo = !waiting || (addressSpent < addressMs && seenTaken < maxTxs / 4);
      const own = s.txs.pop();
      const seen = !own && seenToo ? s.seenTxs.pop() : undefined;
      const t: [string, number] | undefined = own ?? (seen ? [seen, 0] : undefined);
      if (t) {
        const [txid, depth] = t;
        if (examined.has(txid) || gaveUp.has(tag('tx', txid))) continue;
        const before = now();
        const raw = await deps.getRawTx(txid).catch(() => undefined);
        if (seen) {
          seenTaken++;
          addressSpent += now() - before;
        }
        let tx: Transaction | undefined;
        try {
          tx = raw?.length ? Transaction.fromBinary(raw) : undefined;
        } catch {
          tx = undefined;
        }
        if (!tx || tx.id('hex') !== txid) {
          fail('tx', txid, depth); // not served yet, busy, or a bad answer: try again next run
          continue;
        }
        examined.add(txid);
        s.stats.txs++;
        for (const c of deterministicChangeOf(deps.keyDeriver, tx)) {
          const k = key(txid, c.vout);
          const f = found.get(k) ?? { txid, vout: c.vout, satoshis: c.satoshis, state: 'unspent' };
          found.set(k, f);
          if (spends.get(k) && CLAIMABLE.includes(f.state)) f.state = 'spent';
          enqueue(k, s.outpoints, depth + 1); // depth first: the walk reaches the unspent tail sooner
        }
        // A coin paid to a seed address: whoever spent it may have made this wallet's change.
        tx.outputs.forEach((out, vout) => {
          if (seedScripts.has(out.lockingScript.toHex())) enqueue(key(txid, vout), s.outpoints, depth + 1);
        });
        continue;
      }
      // b. Read one seed address's history, in queue order. Addresses come before coins, up to addressMs of the run
      //    while coins are waiting, so neither can starve the other (reviews 03261054 and 07c F1).
      if (s.addresses.length && (addressSpent < addressMs || !s.outpoints.length)) {
        const a = s.addresses.shift()!;
        progress(`Reading the history of ${a.slice(0, 8)}…`);
        const before = now();
        const h = await deps.addressHistory(a).catch(() => undefined);
        addressSpent += now() - before;
        s.stats.addresses++;
        if (!h) {
          fail('address', a, 0);
          continue;
        }
        addressesRead.set(a, now());
        for (const txid of new Set(h)) if (TXID.test(txid) && !examined.has(txid)) s.seenTxs.push(txid);
        continue;
      }
      // c. Find who spent a coin: storage's own record of a settled payment, a spend known already, or WhatsOnChain.
      const o = s.outpoints.pop();
      if (o) {
        const [outpoint, depth] = o;
        queued.delete(outpoint);
        let by = spends.get(outpoint);
        if (by === '') continue;
        if (by === undefined && settled.has(outpoint)) {
          by = settled.get(outpoint)!;
          spends.set(outpoint, by);
        }
        if (by === undefined) {
          const r = await deps.spentBy(outpoint).catch((): SpendState => ({ state: 'unclear' }));
          s.stats.lookups++;
          if (r.state === 'unclear') {
            fail('outpoint', outpoint, depth);
            continue;
          }
          if (r.state === 'unspent') {
            spends.set(outpoint, '');
            unspentAt.set(outpoint, now());
            continue;
          }
          by = r.by;
          spends.set(outpoint, by);
          if (r.confirmed) confirmed.add(outpoint);
        }
        const f = found.get(outpoint);
        if (f && CLAIMABLE.includes(f.state)) f.state = 'spent';
        if (!examined.has(by)) s.txs.push([by, depth]);
        continue;
      }
      // d. The walk has drained. Once per scan, ask again about coins first seen unspent long enough ago that they may
      //    have been spent (and that payment lost) since, and read again addresses read that long ago; then carry on
      //    walking from what that finds.
      if (!s.rechecked) {
        const cutoff = now() - recheckMs;
        const stale = [...spends].filter(([o, v]) => v === '' && (unspentAt.get(o) ?? 0) < cutoff).map(([o]) => o);
        const staleAddresses = [...addressesRead].filter(([, at]) => at < cutoff).map(([a]) => a);
        if (stale.length || staleAddresses.length) {
          s.rechecked = true;
          progress(`Checking ${stale.length} coins again…`);
          for (const so of stale) {
            spends.delete(so);
            unspentAt.delete(so);
            enqueue(so, s.outpoints);
          }
          for (const sa of staleAddresses) {
            addressesRead.delete(sa);
            s.addresses.push(sa);
          }
          continue;
        }
      }
      break;
    }
    const left = s.txs.length + s.seenTxs.length + s.outpoints.length + s.addresses.length;
    const walkDone = !left && !s.retry.length;
    s.tooDeep = full() ? left : 0;

    // 3. Claim change found unspent (and any an earlier run couldn't add), inside the run's budget. The claim asks the
    //    chain again before it writes anything, so an older "unspent" answer can't add a spent coin.
    const byTx = new Map<string, FoundEntry[]>();
    for (const f of found.values())
      if (CLAIMABLE.includes(f.state) && spends.get(key(f.txid, f.vout)) === '')
        byTx.set(f.txid, [...(byTx.get(f.txid) ?? []), f]);
    let claimsLeft = false;
    let n = 0;
    for (const [txid, entries] of byTx) {
      if (now() - t0 >= runMs || stop()) {
        claimsLeft = true; // carried over to the next run
        break;
      }
      progress(`Adding change ${++n} of ${byTx.size}…`);
      try {
        await deps.idle?.();
        if (stop()) {
          claimsLeft = true; // locked or switched while it waited
          break;
        }
        const raw = await deps.getRawTx(txid);
        const tx = raw?.length ? Transaction.fromBinary(raw) : undefined;
        const change =
          tx && tx.id('hex') === txid
            ? deterministicChangeOf(deps.keyDeriver, tx).filter((c) => entries.some((e) => e.vout === c.vout))
            : [];
        if (!change.length) throw new Error('the transaction couldn’t be fetched');
        const results = await deps.claim(txid, change);
        for (const e of entries) {
          const r = results.find((x) => x.vout === e.vout);
          if (!r) continue;
          e.state = r.state;
          e.detail = r.detail;
          if (r.state === 'restored') restoredNow += e.satoshis;
          if (r.state === 'spent') {
            // Spent since it was looked up: follow the new spender on the next run.
            const k = key(e.txid, e.vout);
            spends.delete(k);
            unspentAt.delete(k);
            s.retry.push({ kind: 'outpoint', id: k, depth: 0, tries: 0 });
          }
        }
      } catch (err) {
        for (const e of entries) {
          e.state = 'failed';
          e.detail = err instanceof Error ? err.message : String(err);
        }
      }
      await save(); // checkpoint after every claim
    }
    if (restoredNow > 0) deps.pushBackups?.();

    s.done = walkDone && !s.retry.length && !claimsLeft;
    const report = { ...tally(), paused: !s.done && (now() - t0 >= walkMs || claimsLeft || stop() || full()) };
    // With something still to settle the next try needs more than the ids: it is kept whole until then. Not one that gave
    // up on something: the next begins again anyway, and whole it can fill what the web has for everything.
    const open = report.failed + report.pendingSats + report.heldSats + unread;
    if (s.done && (!open || report.gaveUp)) await saveEnded();
    else await save();
    report.unsaved = unsaved;
    log(
      `[seedChange] run ${s.runs}, ${now() - t0} ms: ${report.examined} txs, ${report.lookups} lookups, restored ${report.restoredSats} sats${report.paused ? ' (paused)' : ''}`,
    );
    return report;
  } catch (e) {
    await save();
    return { ...tally(), done: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const emptyReport = (): SeedChangeReport => ({
  done: false,
  paused: false,
  restoredSats: 0,
  addedSats: 0,
  restored: 0,
  alreadySats: 0,
  pendingSats: 0,
  heldSats: 0,
  failed: 0,
  retry: 0,
  gaveUp: 0,
  tooDeep: 0,
  unread: 0,
  unsaved: false,
  examined: 0,
  lookups: 0,
  runs: 0,
});

/** The P2PKH script hex of an address ('' when it isn't one). */
export const p2pkhHex = (address: string): string => {
  try {
    return new P2PKH().lock(address).toHex();
  } catch {
    return '';
  }
};

/** One line for Settings › Troubleshooting. */
export function seedChangeSummary(r: SeedChangeReport): string {
  if (r.damaged)
    return 'The search saved on this device can’t be read, so it can’t carry on. Nothing was changed. Start fresh begins a new one, but coins paid to your name that only the old search knew may not be found again.';
  if (r.error) return `Couldn’t run: ${r.error}`;
  const parts: string[] = [];
  if (r.restoredSats > 0)
    parts.push(`Found ${bsv(r.restoredSats)} BSV of change from your 12 words and added it to your wallet.`);
  if (r.pendingSats > 0)
    parts.push(`${bsv(r.pendingSats)} BSV is in a payment still waiting for a block; tap again after it confirms.`);
  if (r.heldSats > 0)
    parts.push(`${bsv(r.heldSats)} BSV is held by this wallet’s own records (Find mined payments can check it).`);
  if (r.failed > 0) parts.push(`${r.failed} coin${r.failed === 1 ? '' : 's'} couldn’t be added; tap again to retry.`);
  if (r.paused)
    parts.push(
      `Paused: checked ${r.lookups} coins and ${r.examined} payments so far. Tap again to carry on where it stopped.`,
    );
  else if (r.retry > 0)
    parts.push(`${r.retry} lookups got no clear answer (the network was busy); tap again to retry them.`);
  if (r.gaveUp > 0)
    parts.push(
      `${r.gaveUp} item${r.gaveUp === 1 ? '' : 's'} couldn’t be checked after several tries and ${r.gaveUp === 1 ? 'was' : 'were'} skipped; Start fresh tries again.`,
    );
  if (r.unread > 0)
    parts.push(
      `Your online backup couldn’t be read, so coins only it knows about weren’t looked for; tap again when it answers.`,
    );
  if (r.unsaved && !r.done)
    parts.push('How far it got couldn’t be saved (this device’s storage may be full), so the next tap begins again.');
  if (!parts.length)
    parts.push(
      r.alreadySats > 0
        ? `Checked ${r.examined} payments: all the change your 12 words can find is already in your wallet.`
        : `Checked ${r.examined} payments: no missing change found.`,
    );
  parts.push('Change from payments made before this update can’t be found this way.');
  return parts.join(' ');
}
