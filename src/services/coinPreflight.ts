/**
 * Check the coins a send is about to spend against the chain BEFORE it is signed or broadcast (owner's iPhone,
 * 4 Nov 2026: the same seed is in the Chrome extension, which spent three coins of 87ccbc90… at 14:04Z and 14:33Z; the
 * phone still listed them as spendable and showed ~$10.50 when the truth was ~$0.16, so any send that picked them was
 * bound to be refused. Its $10 send also failed, but the phone stored no transaction, so the cause of that failure is
 * NOT shown to be this: review 17, F4).
 *
 * Coin selection happens inside the toolbox's storage createAction. This module wraps that one call
 * (WalletStorageManager.createAction) for the wallet's own sends (armCoinPreflight, held by the background around the
 * send). After storage has picked and locked the coins, and before anything is signed:
 *   1. every coin picked is looked up on the 1sat spend index (one batched call) and WhatsOnChain
 *      `/v1/bsv/main/tx/{txid}/{vout}/spent` (the biggest first, at most 3 requests a second), in parallel, each with a
 *      short timeout;
 *   2. a coin counts as spent elsewhere under the automatic coin check's rule (autoCoinResync.ts): the index AND
 *      WhatsOnChain name the same spender (mempool or mined), or WhatsOnChain names a MINED spender, and that spender
 *      is not a transaction this wallet holds, in any status (withoutOwnSpenders: our payment may have gone out, so
 *      picking other coins could pay twice). One unconfirmed source alone never clears a coin: the send goes ahead as
 *      today and the broadcaster decides (its refusal is the second source; invalidSendHeal + spentRetry then clear the
 *      coin and retry once, never for a spender of ours);
 *   3. if any coin is spent elsewhere: the planned action is aborted (the toolbox's own abortAction: the action is
 *      unsigned, never broadcast, has no txid; its coins are released), the spent coins are marked spendable=false with
 *      the spender recorded (spentBy when storage knows that transaction, and the automatic check's cleared list so a
 *      later run re-checks and can undo it), and storage picks again ONCE. If the new pick is clean the send goes on
 *      with it; if it is short of funds, or picks another spent coin, the send stops with SpentElsewhereError ("Some of
 *      your coins were already spent from another device…"), nothing signed. If the coins can't be marked, it stops
 *      with a real error instead (picking again would choose them again).
 * Fail open: a lookup that times out or errors leaves that coin as it is. If neither source answers, the send goes
 * ahead exactly as before this module (logged). A failed or refused abort also goes ahead as before: the coins stay
 * locked to the planned action, which would otherwise be stuck.
 *
 * When the wallet's coins were not checked for a day (services/spendingHold.ts), every payment built here is checked,
 * a site's too, and every coin it uses (checkPicked). Then no answer at all from either source refuses it, before it is
 * signed; one source answering is enough.
 */
import {
  SPENT_ELSEWHERE_MESSAGE,
  SPENT_ELSEWHERE_SHORT_MESSAGE,
  SPENT_ELSEWHERE_STUCK_MESSAGE,
} from '../utils/sendErrors';
import { Transaction } from '@bsv/sdk';
import { LocalStoreNeededError } from './localFirst';
import { checkFirst, holdText } from './spendingHold';
import { readSpentRows } from './wocSpentRows';
import { recordAutoCleared, type KV, type WocAnswer } from './autoCoinResync';
import { isInsufficientFunds } from './fundingPrep';
import { wocApiKeyFromEnv } from './wocResilience';

const TXID = /^[0-9a-f]{64}$/i;

/**
 * Per lookup, including any wait for a WhatsOnChain slot (the app-wide limit of ~3 requests a second,
 * services/wocLimiter.ts). A lookup that runs out is "can't tell": the send goes ahead as before.
 */
export const PREFLIGHT_TIMEOUT_MS = 2_500;
/**
 * WhatsOnChain lookups per check (the biggest coins first); further coins get the index only. Four start within about
 * a second under the app-wide 3/s limit, well inside the deadline (17c L2).
 */
export const PREFLIGHT_MAX_WOC = 4;
export const WOC_MAIN = 'https://api.whatsonchain.com/v1/bsv/main';
export const SPENT_ELSEWHERE_CODE = 'WERR_SPENT_ELSEWHERE';

/**
 * The send stopped before signing: coins it picked were spent from another device.
 *  - 'retry': they are cleared and the re-pick hit another one: trying again picks live coins;
 *  - 'short': they are cleared and the coins left can't pay for it;
 *  - 'stuck': they could NOT be marked, so trying again would pick them again: a real error, not "try again".
 */
export class SpentElsewhereError extends Error {
  readonly code = SPENT_ELSEWHERE_CODE;
  readonly isError = true;
  constructor(
    readonly kind: 'retry' | 'short' | 'stuck',
    /** Outpoints ("txid_vout") found spent elsewhere. */
    readonly cleared: string[],
    /** What storage said on the second pick, if it failed. */
    readonly original?: unknown,
  ) {
    super(
      kind === 'short'
        ? SPENT_ELSEWHERE_SHORT_MESSAGE
        : kind === 'stuck'
          ? SPENT_ELSEWHERE_STUCK_MESSAGE
          : SPENT_ELSEWHERE_MESSAGE,
    );
    this.name = SPENT_ELSEWHERE_CODE;
  }
  get short(): boolean {
    return this.kind === 'short';
  }
}

export type PreflightCoin = { outpoint: string; satoshis: number };
export type SpentCoin = { outpoint: string; spender: string; confirmed: boolean };
export type PreflightReport = {
  checked: number;
  /** Proven spent by another transaction (the rule above). */
  spent: SpentCoin[];
  /** One source alone names a spender that isn't mined: left as it is (the broadcaster decides). */
  suspect: string[];
  /** Neither source answered for these. */
  unknown: string[];
};

export interface PreflightLookups {
  /** 1sat spend index, batched ("txid_vout"): a spender txid, null/undefined/'' when unspent; throws when it can't tell. */
  index?: (outpoints: string[]) => Promise<(string | null | undefined)[]>;
  /** WhatsOnChain: the spender (mempool or mined), null when unspent (404); throws when it can't tell. */
  woc?: (outpoint: string, signal?: AbortSignal) => Promise<WocAnswer>;
  timeoutMs?: number;
  maxWoc?: number;
}

/** Run f with a deadline; the signal is aborted when it passes. Rejects on timeout. */
export async function withDeadline<T>(f: (signal?: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ac = typeof AbortController === 'function' ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      f(ac?.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac?.abort();
          reject(new Error(`timed out after ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const asTxid = (t: unknown): string | null => (typeof t === 'string' && TXID.test(t) ? t.toLowerCase() : null);

/** Pure apart from the lookups: which of these coins another transaction has spent. Never throws. */
export async function checkCoins(coins: PreflightCoin[], d: PreflightLookups): Promise<PreflightReport> {
  const timeoutMs = d.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const ops = coins.map((c) => c.outpoint);
  const indexAsk = d.index;
  const index: Promise<(string | null | undefined)[] | null> = indexAsk
    ? withDeadline(() => indexAsk(ops), timeoutMs)
        .then((r) => (Array.isArray(r) && r.length === ops.length ? r : null))
        .catch(() => null)
    : Promise.resolve(null);
  const wocAsk = d.woc;
  const wocOrder = [...coins]
    .sort((a, b) => b.satoshis - a.satoshis)
    .slice(0, d.maxWoc ?? PREFLIGHT_MAX_WOC)
    .map((c) => c.outpoint);
  const woc = Promise.all(
    // Started together: the app-wide WhatsOnChain limiter (services/wocLimiter.ts) spaces them, 3 a second.
    wocOrder.map(async (o): Promise<[string, WocAnswer | undefined]> => {
      if (!wocAsk) return [o, undefined];
      try {
        return [o, await withDeadline((signal) => wocAsk(o, signal), timeoutMs)];
      } catch {
        return [o, undefined];
      }
    }),
  );
  const [ix, w] = await Promise.all([index, woc]);
  return judge(ops, ix, new Map(w));
}

/** The rule above, over what the two sources said (an outpoint left out of `wocBy`, or undefined there: no answer). */
function judge(
  ops: string[],
  ix: (string | null | undefined)[] | null,
  wocBy: ReadonlyMap<string, WocAnswer | undefined>,
): PreflightReport {
  const report: PreflightReport = { checked: ops.length, spent: [], suspect: [], unknown: [] };
  ops.forEach((o, j) => {
    const fromIndex = ix ? asTxid(ix[j]) : null;
    const answer = wocBy.get(o);
    const fromWoc = answer ? asTxid(answer.txid) : null;
    if (fromIndex && fromWoc === fromIndex)
      report.spent.push({ outpoint: o, spender: fromIndex, confirmed: !!answer?.confirmed });
    else if (fromWoc && answer?.confirmed) report.spent.push({ outpoint: o, spender: fromWoc, confirmed: true });
    else if (fromIndex || fromWoc) report.suspect.push(o);
    else if ((!ix || ix[j] === undefined) && answer === undefined) report.unknown.push(o);
  });
  return report;
}

export type PickedLookups = {
  index?: PreflightLookups['index'];
  /** WhatsOnChain about many at once; one with no answer is left out. */
  many?: (outpoints: string[], signal?: AbortSignal) => Promise<Map<string, WocAnswer>>;
  /** How long both are waited for, and how much longer WhatsOnChain is when it is the only one answering. */
  timeoutMs?: number;
  aloneMs?: number;
};
export const PICKED_ALONE_MS = 4_000;
const MANY_AT_ONCE = 20;

/**
 * Every coin a payment would use, asked of both sources at once. One of them answering is enough for a coin; what
 * WhatsOnChain hasn't got to when the time is up is left out. Never throws.
 */
export async function checkPicked(coins: PreflightCoin[], d: PickedLookups): Promise<PreflightReport> {
  const timeoutMs = d.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const ops = [...coins].sort((a, b) => b.satoshis - a.satoshis).map((c) => c.outpoint);
  const ac = typeof AbortController === 'function' ? new AbortController() : undefined;
  const woc = new Map<string, WocAnswer>();
  const asks: Promise<unknown>[] = [];
  if (d.many)
    for (let i = 0; i < ops.length; i += MANY_AT_ONCE)
      asks.push(
        d
          .many(ops.slice(i, i + MANY_AT_ONCE), ac?.signal)
          .then((said) => said.forEach((v, k) => woc.set(k, v)))
          .catch(() => undefined),
      );
  const within = async (ms: number) => void (await withDeadline(() => Promise.all(asks), ms).catch(() => undefined));
  const index = d.index
    ? withDeadline(() => d.index!(ops), timeoutMs)
        .then((r) => (Array.isArray(r) && r.length === ops.length ? r : null))
        .catch(() => null)
    : Promise.resolve(null);
  const [ix] = await Promise.all([index, within(timeoutMs)]);
  if (!ix) await within(d.aloneMs ?? PICKED_ALONE_MS);
  ac?.abort();
  return judge(ops, ix, new Map(woc));
}

/** WhatsOnChain's word on up to MANY_AT_ONCE coins ("txid_vout") in one request, ahead of its other requests. */
export async function wocSpentAtOnce(
  outpoints: string[],
  signal?: AbortSignal,
  f: typeof fetch = (...a) => fetch(...a),
): Promise<Map<string, WocAnswer>> {
  const ask = outpoints.map((o) => o.toLowerCase().replace('_', '.'));
  const key = wocApiKeyFromEnv().trim();
  const r = await f(`${WOC_MAIN}/utxos/spent`, {
    method: 'POST',
    signal,
    credentials: 'omit',
    priority: 'high',
    headers: { 'content-type': 'application/json', ...(key ? { 'woc-api-key': key } : {}) },
    body: JSON.stringify({ utxos: ask.map((o) => ({ txid: o.slice(0, 64), vout: Number(o.slice(65)) })) }),
  });
  if (!r.ok) throw new Error(`woc ${r.status}`);
  const out = new Map<string, WocAnswer>();
  for (const [op, s] of readSpentRows(await r.json(), ask)) {
    const o = op.replace('.', '_');
    if (s.state === 'unspent') out.set(o, null);
    else if (s.state === 'spent') out.set(o, { txid: s.by, confirmed: 'confirmed' in s && s.confirmed });
  }
  return out;
}

/** WhatsOnChain's spender for an outpoint ("txid_vout"): null when unspent (404); throws when it can't tell. */
export async function wocSpentStatus(
  outpoint: string,
  signal?: AbortSignal,
  f: typeof fetch = (...a) => fetch(...a),
): Promise<WocAnswer> {
  const [txid, vout] = outpoint.split('_');
  if (!TXID.test(txid) || !/^\d+$/.test(vout ?? '')) throw new Error(`bad outpoint ${outpoint}`);
  // The build's optional key (wocResilience.ts) for WhatsOnChain's higher limits; anonymous otherwise.
  const key = wocApiKeyFromEnv().trim();
  const r = await f(`${WOC_MAIN}/tx/${txid}/${vout}/spent`, {
    signal,
    credentials: 'omit',
    // Ahead of this context's other WhatsOnChain requests (wocLimiter.ts): a send is waiting on it (17c L2).
    priority: 'high',
    ...(key ? { headers: { 'woc-api-key': key } } : {}),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`woc ${r.status}`);
  const j = (await r.json()) as { txid?: unknown; status?: unknown };
  if (typeof j.txid !== 'string') throw new Error('woc: no spender');
  return { txid: j.txid, confirmed: j.status === 'confirmed' };
}

/** wocSpentStatus within a deadline: null when unspent (404); throws when it can't tell (a fault or the deadline). */
export const wocSpentWithin = (
  outpoint: string,
  f?: typeof fetch,
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
): Promise<WocAnswer> => withDeadline((signal) => wocSpentStatus(outpoint, signal, f), timeoutMs);

/** Is this outpoint's spend by `spender` mined (WhatsOnChain "confirmed")? null when it can't tell. Never throws. */
export async function wocSpendMined(
  outpoint: string,
  spender: string,
  f?: typeof fetch,
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
): Promise<boolean | null> {
  try {
    const w = await withDeadline((signal) => wocSpentStatus(outpoint, signal, f), timeoutMs);
    if (!w) return false;
    return w.txid.toLowerCase() === spender.toLowerCase() ? w.confirmed : false;
  } catch {
    return null;
  }
}

// ── Scope: only the wallet's own sends, while the background holds a scope ────────────────────────────────────────

export type PreflightScope = { cleared: number; done: () => void };
const scopes = new Set<PreflightScope>();

/**
 * Turn the check on for the wallet's own send the caller is about to make (the background, around its createAction
 * retry stack). Not eligible: a no-op scope. Concurrent calls by the wallet itself while a scope is held are checked
 * too (harmless: the check only frees and re-picks storage's own coins); site calls never are (`checkApplies`).
 */
export function armCoinPreflight(eligible: boolean): PreflightScope {
  const scope: PreflightScope = { cleared: 0, done: () => void scopes.delete(scope) };
  if (eligible) scopes.add(scope);
  return scope;
}

type StorageArgs = {
  inputs?: unknown[];
  isNoSend?: boolean;
  isSignAction?: boolean;
  bwxWalletOriginated?: boolean;
};

/**
 * Pure: does the check apply to this storage createAction? A scope is held, the wallet itself is the caller (the
 * toolbox patch marks it; sites never are), storage picks every coin (no explicit inputs), and the wallet signs and
 * sends it itself (not noSend, not a two-step sign). A delayed broadcast is checked too: the BRC-100 default makes a
 * call that leaves acceptDelayedBroadcast unset "delayed", and the check runs before signing either way.
 */
export const checkApplies = (args: StorageArgs | undefined, armed: boolean): boolean =>
  armed &&
  args?.bwxWalletOriginated === true &&
  (args.inputs?.length ?? 0) === 0 &&
  args.isNoSend !== true &&
  args.isSignAction !== true;

type PlannedInput = { sourceTxid?: string; sourceVout?: number; sourceSatoshis?: number };
type Planned = { reference?: string; inputs?: PlannedInput[] };

/** Pure: the coins a storage createAction result spends. */
export const plannedCoins = (r: Planned | undefined): PreflightCoin[] =>
  (r?.inputs ?? [])
    .filter((i) => typeof i.sourceTxid === 'string' && TXID.test(i.sourceTxid) && Number.isInteger(i.sourceVout))
    .map((i) => ({
      outpoint: `${i.sourceTxid!.toLowerCase()}_${i.sourceVout}`,
      satoshis: Number(i.sourceSatoshis) || 0,
    }));

export interface PreflightDeps {
  check: (coins: PreflightCoin[]) => Promise<PreflightReport>;
  /** Mark these coins spendable=false with their spender; resolves how many rows changed. */
  markSpent: (spent: SpentCoin[]) => Promise<number>;
  /** This device's own store is the active one (the check never runs against a remote store). */
  isLocal: () => boolean;
  armed?: () => boolean;
  /** The coins were not checked for a day: every payment's are, each of them, before it is signed (spendingHold.ts). */
  first?: {
    needed: () => Promise<boolean>;
    check: (coins: PreflightCoin[]) => Promise<PreflightReport>;
    online: () => boolean;
  };
  log?: (m: string, d?: unknown) => void;
}
/** A wallet that was away for weeks can hold many spent coins: storage picks again this often, and this long. */
const FIRST_ROUNDS = 12;
const FIRST_MS = 12_000;

type ManagerLike = {
  createAction?: (args: unknown) => Promise<unknown>;
  abortAction?: (args: { reference: string }) => Promise<unknown>;
  __bwxCoinPreflight?: boolean;
};

/**
 * Wrap WalletStorageManager.createAction (see the header). Returns false when there is nothing to wrap. The wrapper
 * never throws for a lookup or storage problem of its own; it throws only SpentElsewhereError (nothing signed), or
 * what storage itself threw.
 */
export function installCoinPreflight(storage: unknown, d: PreflightDeps): boolean {
  const s = storage as ManagerLike | null;
  if (!s || typeof s.createAction !== 'function' || typeof s.abortAction !== 'function') return false;
  if (s.__bwxCoinPreflight) return true;
  const original = s.createAction.bind(s);
  const abort = s.abortAction.bind(s);
  const log = d.log ?? ((m: string, x?: unknown) => console.warn(m, x ?? ''));
  const armed = d.armed ?? (() => scopes.size > 0);
  s.createAction = async (args: unknown) => {
    let plan = (await original(args)) as Planned;
    if (!d.isLocal()) return plan;
    const first = plannedCoins(plan).length > 0 && (await d.first?.needed().catch(() => false)) ? d.first : undefined;
    if (!first && !checkApplies(args as StorageArgs, armed())) return plan;
    const began = Date.now();
    const letGo = async () => {
      const r = (await abort({ reference: String(plan.reference) })) as { aborted?: boolean } | undefined;
      // The toolbox answers {aborted:false} (no throw) for actions it protects: the plan still stands.
      if (r?.aborted !== true) throw new Error(`abortAction answered ${JSON.stringify(r)}`);
    };
    const cleared: string[] = [];
    for (let round = 1; ; round++) {
      const coins = plannedCoins(plan);
      if (!coins.length) return plan;
      const t0 = Date.now();
      const report = await (first ?? d).check(coins).catch((e: unknown) => {
        log('[coinPreflight] check failed; sending as before', e instanceof Error ? e.message : e);
        return null;
      });
      if (first && (!report || report.unknown.length === coins.length)) {
        log('[coinPreflight] coins not checked for a day, and no source answers: nothing signed');
        try {
          await letGo();
        } catch (e) {
          // As below: refused now, the coins would stay locked to a plan nobody can use.
          log('[coinPreflight] could not release the plan; sending as before', e instanceof Error ? e.message : e);
          return plan;
        }
        throw new LocalStoreNeededError(holdText(first.online()));
      }
      if (!report) return plan;
      if (report.unknown.length === coins.length)
        log('[coinPreflight] the chain could not be reached; sending as before (the broadcaster decides)');
      else if (report.suspect.length)
        log('[coinPreflight] one source alone says spent; sending as before (the broadcaster decides)', report.suspect);
      if (!report.spent.length) {
        log(`[coinPreflight] ${coins.length} coin(s) checked in ${Date.now() - t0} ms: none spent elsewhere`);
        return plan;
      }
      log('[coinPreflight] coins spent from another device; releasing this plan before signing', report.spent);
      // Coins the caller named can't be picked again: the broadcaster decides, as before this check.
      if (((args as StorageArgs)?.inputs?.length ?? 0) > 0) return plan;
      try {
        await letGo();
      } catch (e) {
        // The coins stay locked to the plan: go on as before this check rather than leave them stuck.
        log('[coinPreflight] could not release the plan; sending as before', e instanceof Error ? e.message : e);
        return plan;
      }
      const n = await d.markSpent(report.spent).catch((e: unknown) => {
        log('[coinPreflight] could not mark the spent coins', e instanceof Error ? e.message : e);
        return 0;
      });
      cleared.push(...report.spent.map((c) => c.outpoint));
      for (const sc of scopes) sc.cleared += n;
      // Not recorded: picking again would choose the same dead coins, and "try again" would loop (review 17, F6).
      if (n < report.spent.length) throw new SpentElsewhereError('stuck', cleared);
      if (first ? round >= FIRST_ROUNDS || Date.now() - began >= FIRST_MS : round >= 2)
        throw new SpentElsewhereError('retry', cleared);
      try {
        plan = (await original(args)) as Planned;
      } catch (e) {
        if (isInsufficientFunds(e)) throw new SpentElsewhereError('short', cleared, e);
        throw e;
      }
    }
  };
  s.__bwxCoinPreflight = true;
  return true;
}

/**
 * Pure: a coin whose spender is a transaction this wallet holds (any status) is not "spent elsewhere": that payment of
 * ours may have gone out even if storage shows it failed (a refusal taken at face value), so picking other coins here
 * could pay twice (review 17, F1). Such coins go to the broadcaster; its refusal reaches createWithSpentRetry, which
 * never retries for a spender of ours and tells the person that payment went out.
 */
export function withoutOwnSpenders(r: PreflightReport, own: Set<string>): PreflightReport {
  if (!own.size) return r;
  const mine = r.spent.filter((c) => own.has(c.spender));
  if (!mine.length) return r;
  return {
    ...r,
    spent: r.spent.filter((c) => !own.has(c.spender)),
    suspect: [...r.suspect, ...mine.map((c) => c.outpoint)],
  };
}

// ── Wiring for one account (initWallet) ───────────────────────────────────────────────────────────────────────────

type StorageProviderLike = {
  findUsers: (a: { partial: { identityKey: string } }) => Promise<{ userId: number }[]>;
  findOutputs: (a: {
    partial: { userId: number; txid: string; vout: number; spendable: boolean };
    noScript?: boolean;
  }) => Promise<{ outputId: number }[]>;
  findTransactions: (a: {
    partial: { userId: number; txid: string };
    noRawTx: true;
  }) => Promise<{ transactionId: number; status?: string }[]>;
  updateOutput: (id: number, u: { spendable: boolean; spentBy?: number }) => Promise<number>;
};
type ManagerForWiring = ManagerLike & {
  isActiveStorageProvider: () => boolean;
  runAsStorageProvider: <T>(f: (sp: StorageProviderLike) => Promise<T>) => Promise<T>;
};

/**
 * Which of these txids this account's storage holds, in ANY status (shared by this check and the background's retry
 * decision, spentRetry.ts ownTxids). Null when storage can't be read (callers then treat every spender as maybe ours).
 */
export async function heldTxids(storage: unknown, identityKey: string, txids: string[]): Promise<Set<string> | null> {
  const m = storage as ManagerForWiring | null;
  if (!m || typeof m.runAsStorageProvider !== 'function' || !identityKey) return null;
  try {
    return await m.runAsStorageProvider(async (sp) => {
      const user = (await sp.findUsers({ partial: { identityKey } }))[0];
      const held = new Set<string>();
      if (!user) return held;
      for (const txid of new Set(txids.map((t) => t.toLowerCase())))
        if ((await sp.findTransactions({ partial: { userId: user.userId, txid }, noRawTx: true })).length)
          held.add(txid);
      return held;
    });
  } catch {
    return null;
  }
}

/**
 * Does this transaction of ours (storage's signed copy) pay any of these locking scripts? False when storage has no
 * raw transaction for it or can't be read: only a yes lets it be called "your earlier payment to this payee" (17b L1).
 */
export async function ownTxPaysAny(
  storage: unknown,
  identityKey: string,
  txid: string,
  scripts: string[],
): Promise<boolean> {
  const m = storage as {
    runAsStorageProvider?: <T>(f: (sp: RawTxReader) => Promise<T>) => Promise<T>;
  } | null;
  const want = new Set(scripts.map((s) => s.toLowerCase()).filter(Boolean));
  if (!m || typeof m.runAsStorageProvider !== 'function' || !identityKey || !want.size) return false;
  try {
    const raw = await m.runAsStorageProvider(async (sp) => {
      const user = (await sp.findUsers({ partial: { identityKey } }))[0];
      if (!user) return undefined;
      const [t] = await sp.findTransactions({ partial: { userId: user.userId, txid: txid.toLowerCase() } });
      if (!t) return undefined; // not this account's
      // A signed action keeps its bytes in its broadcast request (any status, 'invalid' included) or its proof.
      const [req] = (await sp.findProvenTxReqs?.({ partial: { txid: txid.toLowerCase() } }).catch(() => [])) ?? [];
      const r = req?.rawTx ? undefined : await sp.getProvenOrRawTx?.(txid.toLowerCase()).catch(() => undefined);
      return t.rawTx ?? req?.rawTx ?? r?.rawTx ?? r?.proven?.rawTx;
    });
    if (!raw?.length) return false;
    return Transaction.fromBinary(Array.from(raw)).outputs.some((o) => want.has(o.lockingScript.toHex().toLowerCase()));
  } catch {
    return false;
  }
}
type RawTxReader = {
  findUsers: (a: { partial: { identityKey: string } }) => Promise<{ userId: number }[]>;
  findTransactions: (a: { partial: { userId: number; txid: string } }) => Promise<{ rawTx?: number[] }[]>;
  getProvenOrRawTx?: (txid: string) => Promise<{ rawTx?: number[]; proven?: { rawTx?: number[] } } | undefined>;
  findProvenTxReqs?: (a: { partial: { txid: string } }) => Promise<{ rawTx?: number[] }[]>;
};

/**
 * Install the check on an account's storage manager with the real lookups (the services' 1sat txo client and
 * WhatsOnChain, mainnet only) and the real marking (this store; the automatic check's cleared list in `kv`).
 */
export function installCoinPreflightForWallet(
  storage: unknown,
  services: unknown,
  o: {
    identityKey: string;
    chain?: string;
    kv?: KV;
    fetch?: typeof fetch;
    lookups?: Omit<PreflightLookups, 'index' | 'woc'> & Pick<PickedLookups, 'aloneMs'>;
    log?: (m: string, d?: unknown) => void;
  },
): boolean {
  const m = storage as ManagerForWiring;
  if (!m || typeof m.runAsStorageProvider !== 'function') return false;
  const txo = (services as { txo?: { getSpends?: (o: string[]) => Promise<(string | null | undefined)[]> } } | null)
    ?.txo;
  const mainnet = (o.chain ?? 'main') === 'main';
  const index = txo?.getSpends ? (ops: string[]) => txo.getSpends!(ops) : undefined;
  const woc = mainnet ? (op: string, signal?: AbortSignal) => wocSpentStatus(op, signal, o.fetch) : undefined;
  const many = mainnet ? (ops: string[], signal?: AbortSignal) => wocSpentAtOnce(ops, signal, o.fetch) : undefined;
  const kv = o.kv;
  const notOurs = async (r: PreflightReport) => {
    if (!r.spent.length) return r;
    const spenders = r.spent.map((c) => c.spender);
    // Storage unreadable: every spender may be ours, so nothing is re-picked (the broadcaster decides).
    const held = (await heldTxids(storage, o.identityKey, spenders)) ?? new Set(spenders);
    return withoutOwnSpenders(r, held);
  };
  return installCoinPreflight(storage, {
    check: async (coins) => notOurs(await checkCoins(coins, { ...o.lookups, index, woc })),
    ...(kv && {
      first: {
        needed: () => checkFirst(kv, o.identityKey),
        check: async (coins: PreflightCoin[]) => notOurs(await checkPicked(coins, { ...o.lookups, index, many })),
        online: () => globalThis.navigator?.onLine !== false,
      },
    }),
    isLocal: () => m.isActiveStorageProvider(),
    markSpent: async (spent) => {
      const n = await m.runAsStorageProvider(async (sp) => {
        const user = (await sp.findUsers({ partial: { identityKey: o.identityKey } }))[0];
        if (!user) return 0;
        let changed = 0;
        for (const c of spent) {
          const [txid, vout] = c.outpoint.split('_');
          // spentBy only when storage holds the spender (e.g. pulled from the other device); the txid is kept below.
          const by = (
            await sp.findTransactions({ partial: { userId: user.userId, txid: c.spender }, noRawTx: true })
          )[0];
          for (const row of await sp.findOutputs({
            partial: { userId: user.userId, txid, vout: Number(vout), spendable: true },
            noScript: true,
          }))
            changed += await sp.updateOutput(row.outputId, { spendable: false, spentBy: by?.transactionId });
        }
        return changed;
      });
      if (o.kv)
        await recordAutoCleared(o.kv, o.identityKey, Object.fromEntries(spent.map((c) => [c.outpoint, c.spender])));
      return n;
    },
    log: o.log,
  });
}
