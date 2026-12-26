/**
 * Envelopes (owner, 24 Oct 2026): the one exception to "one sheet per payment".
 *
 * Many tiny payments (per-second listening, per-view, arcade games) cannot each have a sheet. Instead the user puts
 * a fixed amount into ONE site's envelope. That site may spend from it without a sheet; when it is empty the site
 * has to ask again. The worst case is the envelope's balance: no monthly maths, no rolling windows.
 *
 * The money STAYS IN THE USER'S WALLET. An envelope is an earmark, a labelled number in this store, not a payment
 * to the site and not coins moved anywhere. Each payment the site makes is a normal payment from the wallet, and
 * only then does the balance go down. "Coin return" (Close envelope) deletes the earmark at once; nothing the
 * site does can stop it, because there is nothing to give back: the coins never left.
 *
 * Rules, all enforced here and unit tested (envelopes.test.ts):
 * - One envelope per site, keyed by the browser-derived originator (never anything the page says).
 * - A spend is approved only when the whole amount fits in the balance; the balance can never go negative.
 * - Every change goes through one lock per storage key (shared by every store instance and, on the web, every tab),
 *   so two payments racing for the last cents cannot both win.
 * - Another site's payment never reads or touches this envelope.
 * - One payment without a sheet takes at most a tenth of the envelope (envelopePerSpendLimit, set at each fill and
 *   shown on the sheet); a bigger one gets the normal pay sheet (b-Aware rows 83, 370).
 * - A payment is held when it is authorised and settled only when the wallet signs it; an action that fails, is
 *   aborted or is left unsigned past the hold deadline gives the hold back (guardEnvelopes; rows 214, 322, 326). A
 *   payment an asset module finishes is held the same way (pModuleSpendGate). Holds are stored with the envelope, so a
 *   background worker that stopped meanwhile has them given back when it starts again (recoverEnvelopeHolds).
 *   A probe (seekPermission=false) and the BRC-177 prefunding check never take anything.
 * - Each payment records where it went (`to`), and Settings › Envelopes lists it.
 */
import { describeLockingScript } from './spendRecipients';
import { internalRefusal } from './refusalCodes';
import { spendingPausedStrict } from '../mobile/config/killSwitch';
import { sameHost } from './permissionSite';
import { isNotSentProof, provenNotSent, type NotSentProof } from './notSent';

export const ENVELOPES_KEY_PREFIX = 'bwxEnvelopes:';

/** Presets on every "Put $X in <site>'s envelope" sheet (owner, 24 Oct 2026). */
export const ENVELOPE_PRESETS_USD = [0.25, 1, 5] as const;
export const DEFAULT_ENVELOPE_USD = 1;

/** "$0.25", "$1", "$5": envelope amounts read as whole coins, not "$1.00". */
export const envelopeUsdText = (usd: number): string =>
  usd < 1 ? `$${usd.toFixed(2)}` : Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;

/** No single envelope holds more than this (a typo guard, not a budget): 1 BSV. */
export const MAX_ENVELOPE_SATS = 100_000_000;
/** History kept per envelope (newest last). */
export const HISTORY_LIMIT = 100;
/** One payment without a sheet takes at most 1/ENVELOPE_PER_SPEND_DIVISOR of the envelope (rows 83, 370). */
export const ENVELOPE_PER_SPEND_DIVISOR = 10;
/** The most one payment may take without a sheet, for an envelope holding `balanceSats` right after a fill. */
export const envelopePerSpendLimit = (balanceSats: number): number =>
  Math.max(1, Math.floor((Number.isFinite(balanceSats) ? Math.max(0, balanceSats) : 0) / ENVELOPE_PER_SPEND_DIVISOR));
/** The reason the toolbox's BRC-177 'nosend' module gives its prefunding check (pinned by envelopeHolds.test.ts). */
export const BRC177_PREFLIGHT_REASON = 'BRC-177 protected action prefunding';
/** An action a site built and holds unsigned gives its envelope hold back after this (it is aborted first). */
export const ENVELOPE_HOLD_TIMEOUT_MS = 10 * 60_000;

/** 'refund': a held payment whose action failed or was aborted before signing, given back. */
export type EnvelopeEventKind = 'fill' | 'spend' | 'return' | 'refund';
/** `to`: where a payment went (an address, "data (OP_RETURN)" or "a custom script"), when the wallet saw it. */
export type EnvelopeEvent = { at: number; kind: EnvelopeEventKind; sats: number; to?: string[] };
/** A payment taken for an action not yet signed, keyed by the action's reference (given back if it is aborted). */
export type EnvelopeHold = { sats: number; at: number };
/** Held payments kept per envelope; past this the oldest record is dropped (that payment then stays taken). */
export const HOLDS_LIMIT = 500;

export interface Envelope {
  originator: string;
  balanceSats: number;
  /** The most one payment may take without a sheet (envelopePerSpendLimit at the last fill). */
  perSpendSats: number;
  createdAt: number;
  updatedAt: number;
  /** Lifetime totals, for the Settings screen. */
  filledSats: number;
  spentSats: number;
  history: EnvelopeEvent[];
  /** Payments held for actions not yet signed (only present when there are some). */
  holds?: Record<string, EnvelopeHold>;
}

export type EnvelopeState = { envelopes: Record<string, Envelope> };

export const emptyEnvelopeState = (): EnvelopeState => ({ envelopes: {} });

const wholeSats = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;

/** Stored holds, junk dropped; newest HOLDS_LIMIT kept. Undefined when there are none. */
const parseHolds = (raw: unknown): Record<string, EnvelopeHold> | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;
  const ok: [string, EnvelopeHold][] = [];
  for (const [ref, v] of Object.entries(raw as Record<string, unknown>)) {
    const sats = wholeSats((v as EnvelopeHold | null)?.sats);
    const at = wholeSats((v as EnvelopeHold | null)?.at);
    if (ref && sats !== undefined && sats > 0 && at !== undefined) ok.push([ref, { sats, at }]);
  }
  return ok.length ? Object.fromEntries(ok.sort((a, b) => a[1].at - b[1].at).slice(-HOLDS_LIMIT)) : undefined;
};

const withHolds = (e: Envelope, holds: Record<string, EnvelopeHold>): Envelope => {
  const { holds: _old, ...rest } = e;
  return Object.keys(holds).length ? { ...rest, holds } : rest;
};

/** Read whatever is stored, tolerating junk. A record with a bad balance is dropped (it grants nothing). */
export const parseEnvelopeState = (raw: unknown): EnvelopeState => {
  const out = emptyEnvelopeState();
  const envs = (raw as { envelopes?: unknown } | null)?.envelopes;
  if (!envs || typeof envs !== 'object') return out;
  for (const [key, v] of Object.entries(envs as Record<string, unknown>)) {
    const e = v as Partial<Envelope> | null;
    const balance = wholeSats(e?.balanceSats);
    if (!e || typeof e.originator !== 'string' || e.originator !== key || balance === undefined) continue;
    const balanceSats = Math.min(balance, MAX_ENVELOPE_SATS);
    const filledSats = wholeSats(e.filledSats) ?? 0;
    // An envelope stored before the limit existed: a tenth of what is in it now (review 2: not of the total ever put
    // in, which after ten $1 fills and $9 spent let one payment take the whole $1 left).
    const perSpend = wholeSats(e.perSpendSats);
    const holds = parseHolds(e.holds);
    out.envelopes[key] = {
      ...(holds ? { holds } : {}),
      originator: key,
      balanceSats,
      perSpendSats: perSpend && perSpend > 0 ? perSpend : envelopePerSpendLimit(balanceSats),
      createdAt: wholeSats(e.createdAt) ?? 0,
      updatedAt: wholeSats(e.updatedAt) ?? 0,
      filledSats,
      spentSats: wholeSats(e.spentSats) ?? 0,
      history: Array.isArray(e.history)
        ? e.history
            .filter((h) => h && typeof h.at === 'number' && typeof h.sats === 'number' && typeof h.kind === 'string')
            .map((h) =>
              Array.isArray(h.to) ? { ...h, to: h.to.filter((t): t is string => typeof t === 'string') } : h,
            )
            .slice(-HISTORY_LIMIT)
        : [],
    };
  }
  return out;
};

const withEvent = (e: Envelope, ev: EnvelopeEvent): Envelope => ({
  ...e,
  updatedAt: ev.at,
  history: [...e.history, ev].slice(-HISTORY_LIMIT),
});

/** Put sats into a site's envelope (creating it). Returns the new state and the balance actually added. */
export const fillEnvelope = (
  state: EnvelopeState,
  originator: string,
  sats: number,
  now: number,
): { state: EnvelopeState; added: number } => {
  const want = wholeSats(sats) ?? 0;
  if (!originator || want <= 0) return { state, added: 0 };
  const cur = state.envelopes[originator];
  const before = cur?.balanceSats ?? 0;
  const after = Math.min(MAX_ENVELOPE_SATS, before + want);
  const added = after - before;
  if (added <= 0) return { state, added: 0 };
  const base: Envelope = cur ?? {
    originator,
    balanceSats: 0,
    perSpendSats: 1,
    createdAt: now,
    updatedAt: now,
    filledSats: 0,
    spentSats: 0,
    history: [],
  };
  const next = withEvent(
    { ...base, balanceSats: after, perSpendSats: envelopePerSpendLimit(after), filledSats: base.filledSats + added },
    { at: now, kind: 'fill', sats: added },
  );
  return { state: { envelopes: { ...state.envelopes, [originator]: next } }, added };
};

const spendAmount = (sats: number): number =>
  typeof sats === 'number' && Number.isFinite(sats) ? Math.ceil(sats) : NaN;

/** Would this payment come out of the envelope without a sheet: it fits the balance and the per-payment limit. */
export const envelopeFits = (state: EnvelopeState, originator: string, sats: number): boolean => {
  const cur = originator ? state.envelopes[originator] : undefined;
  const amount = spendAmount(sats);
  return !!cur && amount > 0 && amount <= cur.balanceSats && amount <= cur.perSpendSats;
};

/**
 * Take one payment from a site's envelope. All or nothing: approved only when the whole amount fits. A spend of 0
 * or less, or a non-number, is refused (it never needs an envelope and must not be used to probe one).
 * `opts.limit`: also refuse a payment over the envelope's per-payment limit (every payment a site makes; the raw form
 * is kept for the store's own tests). `opts.to`: where it goes, kept in the history.
 */
export const spendFromEnvelope = (
  state: EnvelopeState,
  originator: string,
  sats: number,
  now: number,
  opts: { limit?: boolean; to?: string[]; hold?: string } = {},
): { state: EnvelopeState; ok: boolean; balanceSats: number; createdAt?: number } => {
  const cur = originator ? state.envelopes[originator] : undefined;
  const amount = spendAmount(sats);
  if (!cur || !(amount > 0) || amount > cur.balanceSats || (opts.limit && amount > cur.perSpendSats))
    return { state, ok: false, balanceSats: cur?.balanceSats ?? 0 };
  // `hold`: the action this payment is for, written down in the same write so a restarted worker can give it back.
  const held = opts.hold ? withHolds(cur, { ...cur.holds, [opts.hold]: { sats: amount, at: now } }) : cur;
  const next = withEvent(
    { ...held, balanceSats: cur.balanceSats - amount, spentSats: cur.spentSats + amount },
    { at: now, kind: 'spend', sats: amount, ...(opts.to?.length ? { to: opts.to } : {}) },
  );
  return {
    state: { envelopes: { ...state.envelopes, [originator]: next } },
    ok: true,
    balanceSats: next.balanceSats,
    createdAt: cur.createdAt,
  };
};

/**
 * Give a held payment back (its action failed or was aborted before signing), by the action's reference. Only what
 * that envelope still holds for it, once: the hold record is removed in the same write, so a second give-back (another
 * tab, a restarted worker) finds nothing. An envelope closed with Coin return meanwhile, or closed and opened again,
 * has no such hold, so a refund never re-earmarks money the user took out.
 */
export const refundHold = (
  state: EnvelopeState,
  originator: string,
  reference: string,
  now: number,
): { state: EnvelopeState; refunded: number } => {
  const cur = originator ? state.envelopes[originator] : undefined;
  const hold = cur?.holds?.[reference];
  if (!cur || !hold) return { state, refunded: 0 };
  const { [reference]: _gone, ...rest } = cur.holds!;
  const after = Math.min(MAX_ENVELOPE_SATS, cur.balanceSats + hold.sats);
  const refunded = after - cur.balanceSats;
  const base = withHolds(cur, rest);
  const next =
    refunded > 0
      ? withEvent(
          { ...base, balanceSats: after, spentSats: Math.max(0, cur.spentSats - refunded) },
          { at: now, kind: 'refund', sats: refunded },
        )
      : base;
  return { state: { envelopes: { ...state.envelopes, [originator]: next } }, refunded };
};

/** A held payment was made (signed), or can't be given back: forget the hold, the payment stays taken. */
export const releaseHold = (state: EnvelopeState, originator: string, reference: string): EnvelopeState => {
  const cur = originator ? state.envelopes[originator] : undefined;
  if (!cur?.holds?.[reference]) return state;
  const { [reference]: _gone, ...rest } = cur.holds;
  return { envelopes: { ...state.envelopes, [originator]: withHolds(cur, rest) } };
};

/** Coin return: the envelope is closed and its balance released. Returns how much was released. */
export const returnCoins = (state: EnvelopeState, originator: string): { state: EnvelopeState; returned: number } => {
  const cur = state.envelopes[originator];
  if (!cur) return { state, returned: 0 };
  const envelopes = { ...state.envelopes };
  delete envelopes[originator];
  return { state: { envelopes }, returned: cur.balanceSats };
};

/** Where the store keeps its state (chrome.storage.local in the wallet, a Map in tests). */
export type EnvelopeBackend = {
  load(): Promise<unknown>;
  save(state: EnvelopeState): Promise<void>;
  /**
   * The storage key this backend reads and writes (`bwxEnvelopes:<account>`). Every store over the same key shares
   * one lock, whichever instance it is. Without a key, stores share a lock only when they share this backend object.
   */
  readonly key?: string;
};

/** A Web Locks API, as navigator.locks offers it (shared by every tab, worker and popup of one origin). */
type Locks = { request: <T>(name: string, options: object, cb: () => Promise<T>) => Promise<T> };
const localLocks = new Map<string, Promise<unknown>>();
let sharedLockRequired = false;
export const ENVELOPE_LOCK_UNAVAILABLE =
  'Envelopes need a browser with Web Locks here, so this payment was not taken from the envelope.';
export const ENVELOPE_TIMED_OUT = 'The envelope did not answer in time, so this payment was not taken from it.';
/** How long an envelope operation may take, lock wait included, before its caller is told "unavailable". */
export const ENVELOPE_TIMEOUT_MS = 15_000;

/**
 * The envelope could not be used safely right now (no shared lock, or it did not answer in time). Nothing was taken
 * from it: a payment falls back to its normal approval sheet (guardEnvelopes), never to an unlocked spend.
 */
export class EnvelopeUnavailableError extends Error {
  readonly envelopeUnavailable = true;
}
export const isEnvelopeUnavailable = (e: unknown): boolean =>
  e instanceof EnvelopeUnavailableError ||
  (e as { envelopeUnavailable?: unknown } | null)?.envelopeUnavailable === true;
/**
 * The web wallet calls this in each tab's background worker: other tabs run their own worker over the same storage,
 * so only navigator.locks serialises them. Without it every envelope operation is refused (fail closed).
 */
export const requireSharedEnvelopeLock = (on = true) => {
  sharedLockRequired = on;
};

/**
 * One lock per envelope storage key, across store instances (13 Nov 2026). Every wallet init (unlock, restore,
 * recovery) builds a new EnvelopeStore over the same `bwxEnvelopes:<account>` key, and a payment already running keeps
 * the old wallet and its old store. With one queue per instance, two stores could both load the same balance before
 * either saved and both approve the last sats. navigator.locks where there is one, so the web wallet's other tabs
 * (each with its own background worker) queue too; else a module-level queue, shared by every instance in this
 * process. Same pattern as storePay.ts withPayLock. Not re-entrant: never take it twice in one call chain. A lock
 * that cannot be taken rejects, so the spend is refused (fail closed), never run unlocked.
 */
export function withEnvelopeLock<T>(
  name: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
  /**
   * Coin return only: run on this tab's queue when there is no shared lock (see EnvelopeStore.close). Never for a
   * fill or a spend.
   */
  removalOnly = false,
): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks;
  // `signal`: a caller that gave up while still waiting leaves the queue without running.
  if (locks && typeof locks.request === 'function')
    return locks.request(`bwx-envelopes:${name}`, signal ? { signal } : {}, fn);
  // Web wallet without Web Locks (Safari before 15.4): a module queue covers this tab only, so refuse.
  if (sharedLockRequired && !removalOnly)
    return Promise.reject(new EnvelopeUnavailableError(ENVELOPE_LOCK_UNAVAILABLE));
  const before = localLocks.get(name) ?? Promise.resolve();
  const start = () => (signal?.aborted ? Promise.reject(new EnvelopeUnavailableError(ENVELOPE_TIMED_OUT)) : fn());
  const run = before.then(start, start);
  const tail = run.catch(() => undefined);
  localLocks.set(name, tail);
  void tail.then(() => {
    if (localLocks.get(name) === tail) localLocks.delete(name);
  });
  return run;
}

/**
 * Keys whose write outlived its caller's deadline and has not settled (review N3). Their lock is still held (so no op
 * can read around the write), and ops on them in this process are refused at once instead of each waiting out the
 * deadline. Other web tabs still wait out theirs: releasing the lock before the write settles could let that late
 * write land over a newer one, so there is no safe earlier bound for them.
 */
const stuckWrites = new Set<string>();

/** Lock names for backends without a key: one per backend object. */
const anonLockNames = new WeakMap<EnvelopeBackend, string>();
let anonSeq = 0;
const lockNameFor = (backend: EnvelopeBackend): string => {
  if (backend.key) return backend.key;
  let name = anonLockNames.get(backend);
  if (!name) anonLockNames.set(backend, (name = `anon:${++anonSeq}`));
  return name;
};

/**
 * The envelope store. Every read-modify-write runs under the storage key's lock (withEnvelopeLock), shared by every
 * store over that key, and the stored state is re-read inside the lock, so concurrent payments are applied one after
 * another: two payments cannot both spend the same last balance, even from two stores (an old wallet's and the
 * re-initialised one's) or, in the web wallet, two tabs. Only the background owns a store; pages ask the background
 * (ENVELOPES_* messages) and never write it.
 */
export class EnvelopeStore {
  private readonly lockName: string;
  private readonly timeoutMs: number;
  constructor(
    private readonly backend: EnvelopeBackend,
    private readonly now: () => number = Date.now,
    opts: { timeoutMs?: number } = {},
  ) {
    this.lockName = lockNameFor(backend);
    this.timeoutMs = opts.timeoutMs ?? ENVELOPE_TIMEOUT_MS;
  }

  /**
   * One read-check-write under the key's lock, with a deadline (review of fix/envelope-queue, F1: a storage call that
   * never answered held the lock, and every envelope op in every tab hung). The caller is told EnvelopeUnavailableError
   * at the deadline, whether it was still waiting for the lock (it then leaves the queue) or running. Inside the lock:
   * - a read that does not answer in time gives the lock up: nothing was written, so the next op reads fresh state;
   * - once the deadline has passed nothing is written (the caller was already told no);
   * - a write already sent keeps the lock until it settles, so no other op can read around it (no unlocked spend).
   */
  private run<T>(fn: (s: EnvelopeState) => { state?: EnvelopeState; result: T }, removalOnly = false): Promise<T> {
    if (stuckWrites.has(this.lockName)) return Promise.reject(new EnvelopeUnavailableError(ENVELOPE_TIMED_OUT));
    const ac = typeof AbortController === 'function' ? new AbortController() : undefined;
    let late = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => {
        late = true;
        ac?.abort();
        reject(new EnvelopeUnavailableError(ENVELOPE_TIMED_OUT));
      }, this.timeoutMs);
    });
    const job = withEnvelopeLock(
      this.lockName,
      async () => {
        let readTimer: ReturnType<typeof setTimeout> | undefined;
        const raw = await Promise.race([
          this.backend.load(),
          new Promise<never>((_, reject) => {
            readTimer = setTimeout(() => reject(new EnvelopeUnavailableError(ENVELOPE_TIMED_OUT)), this.timeoutMs);
          }),
        ]).finally(() => clearTimeout(readTimer));
        const state = parseEnvelopeState(raw);
        const out = fn(state);
        if (out.state && out.state !== state) {
          if (late) throw new EnvelopeUnavailableError(ENVELOPE_TIMED_OUT);
          const saving = this.backend.save(out.state);
          // Past the deadline with this write still out: refuse this key's ops here at once until it settles.
          const mark = setTimeout(() => stuckWrites.add(this.lockName), Math.max(0, this.timeoutMs));
          try {
            await saving;
          } finally {
            clearTimeout(mark);
            stuckWrites.delete(this.lockName);
          }
        }
        return out.result;
      },
      ac?.signal,
      removalOnly,
    ).catch((e: unknown) => {
      // A lock request the deadline aborted rejects with AbortError: that is the timeout, said as such.
      throw late && !isEnvelopeUnavailable(e) && (e as { name?: string } | null)?.name === 'AbortError'
        ? new EnvelopeUnavailableError(ENVELOPE_TIMED_OUT)
        : e;
    });
    job.catch(() => undefined); // the deadline may have answered the caller already
    return Promise.race([job, timedOut]).finally(() => clearTimeout(deadline));
  }

  get(originator: string): Promise<Envelope | undefined> {
    return this.run((s) => ({ result: s.envelopes[originator] }));
  }

  list(): Promise<Envelope[]> {
    return this.run((s) => ({ result: Object.values(s.envelopes).sort((a, b) => b.updatedAt - a.updatedAt) }));
  }

  /** Fill or top up. Resolves to the new balance. */
  fill(originator: string, sats: number): Promise<number> {
    return this.run((s) => {
      const r = fillEnvelope(s, originator, sats, this.now());
      return { state: r.state, result: r.state.envelopes[originator]?.balanceSats ?? 0 };
    });
  }

  /** Atomically take an amount from the balance; false (and nothing changed) when it does not fit. No limit check. */
  trySpend(originator: string, sats: number): Promise<boolean> {
    return this.run((s) => {
      const r = spendFromEnvelope(s, originator, sats, this.now());
      return { state: r.ok ? r.state : undefined, result: r.ok };
    });
  }

  /**
   * A site's payment: atomically take it when it fits the balance and the per-payment limit, recording where it goes.
   * `hold`: the action it is for, stored with it (refundHold / releaseHold / recoverEnvelopeHolds). Resolves to the
   * envelope's createdAt when taken, undefined (nothing changed) when not.
   */
  reserve(originator: string, sats: number, to?: string[], hold?: string): Promise<number | undefined> {
    return this.run((s) => {
      const r = spendFromEnvelope(s, originator, sats, this.now(), { limit: true, to, hold });
      return { state: r.ok ? r.state : undefined, result: r.ok ? r.createdAt : undefined };
    });
  }

  /** Would this payment come out of the envelope? Reads only: a probe never takes anything. */
  fits(originator: string, sats: number): Promise<boolean> {
    return this.run((s) => ({ result: envelopeFits(s, originator, sats) }));
  }

  /** Give the payment held for this action back, with proof. Resolves to what was given back (0: nothing held). */
  refundHold(originator: string, reference: string, proof: NotSentProof | null): Promise<number> {
    if (!isNotSentProof(proof)) return Promise.resolve(0);
    return this.run((s) => {
      const r = refundHold(s, originator, reference, this.now());
      return { state: r.state !== s ? r.state : undefined, result: r.refunded };
    });
  }

  /** The held payment was made: forget its hold (releaseHold). */
  releaseHold(originator: string, reference: string): Promise<void> {
    return this.run((s) => {
      const next = releaseHold(s, originator, reference);
      return { state: next !== s ? next : undefined, result: undefined };
    });
  }

  /** Every held payment, oldest first (for recoverEnvelopeHolds). */
  holds(): Promise<{ originator: string; reference: string; sats: number; at: number }[]> {
    return this.run((s) => ({
      result: Object.values(s.envelopes)
        .flatMap((e) =>
          Object.entries(e.holds ?? {}).map(([reference, h]) => ({ originator: e.originator, reference, ...h })),
        )
        .sort((a, b) => a.at - b.at),
    }));
  }

  /**
   * Coin return. Resolves to what was released (0 when there was no envelope).
   *
   * Without a shared lock (web wallet on a browser with no Web Locks) it still runs, on this tab's queue (review of
   * fix/envelope-queue: Forget site and the pairing revoke queue must not fail for ever there). That is safe because
   * on such a browser no fill or spend runs at all (they are refused), so nothing of this build writes envelopes
   * concurrently; and a close only removes an earmark, so at worst it is lost and retried, never more spending.
   */
  close(originator: string): Promise<number> {
    return this.run((s) => {
      const r = returnCoins(s, originator);
      return { state: r.returned || s.envelopes[originator] ? r.state : undefined, result: r.returned };
    }, true);
  }

  /** Coin return for the whole site: its envelope on every port (Revoke all, Block, Forget site). */
  closeSite(site: string): Promise<number> {
    return this.run((s) => {
      let state = s;
      let returned = 0;
      const mine = Object.keys(s.envelopes).filter((o) => sameHost(o, site));
      for (const o of mine) {
        const r = returnCoins(state, o);
        state = r.state;
        returned += r.returned;
      }
      return { state: mine.length ? state : undefined, result: returned };
    }, true);
  }
}

/** The wallet's store for one account: chrome.storage.local, one key per account (envelopes never cross accounts). */
export const chromeEnvelopeBackend = (accountId: string): EnvelopeBackend => {
  const key = ENVELOPES_KEY_PREFIX + (accountId || 'no-account');
  return {
    key,
    // A failed read rejects (the spend is refused) instead of reading as "no envelopes": a fill or close must never
    // save over envelopes it could not see.
    load: () =>
      new Promise((resolve, reject) =>
        chrome.storage.local.get(key, (v) => {
          const err = chrome.runtime?.lastError;
          if (err) reject(new Error(err.message));
          else resolve((v ?? {})[key]);
        }),
      ),
    save: (state) =>
      new Promise<void>((resolve, reject) =>
        chrome.storage.local.set({ [key]: state }, () => {
          const err = chrome.runtime?.lastError;
          if (err) reject(new Error(err.message));
          else resolve();
        }),
      ),
  };
};

/**
 * Coin return for one site in other accounts' envelopes (a device-wide unpair / Revoke all). The live account uses
 * its own store; this is for the accounts that are not open. Each store takes its key's shared lock, so a close here
 * still queues behind a live store's payment on the same key.
 */
export const closeEnvelopeInAccounts = async (
  accountIds: string[],
  originator: string,
  backendFor: (accountId: string) => EnvelopeBackend = chromeEnvelopeBackend,
): Promise<number> => {
  let released = 0;
  const failed: string[] = [];
  // One account that can't be closed never stops the others (review F2); the failure is reported at the end.
  for (const id of new Set(accountIds.filter(Boolean)))
    try {
      released += await new EnvelopeStore(backendFor(id)).closeSite(originator);
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e));
    }
  if (failed.length) throw new Error(`Envelope not closed in ${failed.length} account(s): ${failed.join('; ')}`);
  return released;
};

/** Sites whose payments are many and tiny (arcade games, per-second streams): their pay sheet offers an envelope. */
// None in a store build (no envelopes there: mobile/storeBuild.ts ENVELOPES_ENABLED), so the name is not in its bundle.
export const MICROPAYMENT_SITES: readonly string[] =
  import.meta.env?.VITE_STORE_BUILD === '1' ||
  import.meta.env?.VITE_CHANNEL === 'ios-store' ||
  import.meta.env?.VITE_CHANNEL === 'android-play'
    ? []
    : ['tokenblaster.lol'];

const micropayCalls = new Map<string, number>();

/** Mark a site's in-flight call as micropayments (it named a streaming protocol); call the returned fn when done. */
export const markMicropayments = (originator: string): (() => void) => {
  micropayCalls.set(originator, (micropayCalls.get(originator) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (micropayCalls.get(originator) ?? 1) - 1;
    if (n > 0) micropayCalls.set(originator, n);
    else micropayCalls.delete(originator);
  };
};

/** Should this site's pay sheet offer "Put $X in its envelope"? */
export const isMicropaymentSite = (originator: string): boolean =>
  MICROPAYMENT_SITES.includes(originator) || micropayCalls.has(originator);

type SpendArgs = {
  originator?: string;
  satoshis: number;
  lineItems?: unknown[];
  reason?: string;
  seekPermission?: boolean;
};

/** Signing a payment taken from an envelope that was closed (Coin return, Revoke all, Block) after it was built. */
export const ENVELOPE_GONE_REASON =
  "this payment came from the site's envelope, which was closed before it was signed, so nothing was paid. Ask the site to start again.";
/** The envelope could not be read when the payment was about to be signed. */
export const ENVELOPE_UNREAD_REASON =
  "the site's envelope could not be checked, so nothing was signed or paid. Try again.";

type GuardDeps = {
  envelopes: Pick<EnvelopeStore, 'reserve' | 'fits' | 'refundHold' | 'releaseHold' | 'get'>;
  adminOriginator: string;
  normalize: (o: string) => string;
  /** How long a site may hold a built, unsigned action before its hold is given back (ENVELOPE_HOLD_TIMEOUT_MS). */
  holdTimeoutMs?: number;
  log?: (msg: string) => void;
  /**
   * Is spending paused, or its status unreadable (fails closed)? Default: the pause switch's strict check
   * (spendingPausedStrict). While true, nothing is taken from an envelope without a sheet: the payment goes to the
   * normal pay sheet, which the person decides on (and which a real pause still refuses).
   */
  unattendedPaused?: () => Promise<boolean>;
};

type Hold = { originator: string; timer?: ReturnType<typeof setTimeout> };
type Bound = { reference: string; originator: string; outputs?: unknown };

/**
 * Holds a guard in this worker is looking after (any guard instance: a re-initialised wallet keeps the old one's
 * payments running). recoverEnvelopeHolds leaves these alone.
 */
const liveHolds = new Set<string>();

/**
 * The hold hooks guardEnvelopes puts on the manager, for a payment the toolbox does not finish itself: an asset
 * module's (pModuleSpendGate). `bind` ties the spend check called next, in the same synchronous step, to `reference`;
 * `has` says whether that check took the payment from the envelope; `settle` (it was signed, or may have been) keeps
 * it taken; `giveBack` (the action was confirmed aborted) returns it.
 */
export const ENVELOPE_HOLDS = Symbol.for('bwx.envelopeHolds');
export type EnvelopeHoldHooks = {
  bind(reference: string, originator: string, outputs?: unknown): void;
  has(reference: string): boolean;
  settle(reference: string): void;
  giveBack(reference: string): Promise<void>;
};
type AnyFn = (...a: unknown[]) => unknown;

/** Where a site's requested outputs pay: one entry per distinct payee (describeLockingScript). */
const payeesOf = (outputs: unknown): string[] | undefined => {
  if (!Array.isArray(outputs)) return undefined;
  const to = [
    ...new Set(outputs.map((o) => describeLockingScript((o as { lockingScript?: unknown } | null)?.lockingScript))),
  ];
  return to.length ? to : undefined;
};

/**
 * Install envelopes on the permissions manager instance (replaces guardAllowance while ALLOWANCES_ENABLED is off).
 *
 * The manager calls `this.ensureSpendingAuthorization` for every createAction/signAction spend, with the exact net
 * amount. For a site:
 * - it fits the site's envelope (balance and per-payment limit) → taken from the balance, approved without a sheet;
 * - anything else → the normal pay sheet (`requestPermissionFlow`), covering this payment only.
 * Stored spending grants (old monthly allowances) are never consulted: the original method, which honours them, is
 * only used for the wallet itself and for spends of 0.
 *
 * Held, then settled or given back (b-Aware rows 214, 322, 326). The toolbox binds each action's reference
 * (bindPendingAction) and asks for the spend with no await in between (pinned by envelopeHolds.test.ts), so the
 * envelope payment is tied to that reference. It is settled when the wallet's signature over the authorised template
 * is accepted (assertAuthorizedSignResult), and given back when the action is aborted before that: a failed build or
 * sign (blockAndAbortAction, only when the abort is confirmed), the site's own abortAction, or a built action the site
 * leaves unsigned past `holdTimeoutMs` (blocked and aborted here first, so it can never be signed after). If an abort
 * is refused the payment may already be on the network, so it stays taken. A payment the wallet cannot tie to an
 * action (a site signing its own transaction over a coin of ours, crossSiteSignGuard) is taken at once, as before.
 * A probe (seekPermission=false) and the BRC-177 prefunding check only look; neither takes anything.
 */
export function guardEnvelopes<T extends object>(manager: T, deps: GuardDeps): T {
  const m = manager as Record<string, unknown>;
  const original = m.ensureSpendingAuthorization;
  const flow = m.requestPermissionFlow;
  if (typeof original !== 'function' || typeof flow !== 'function') {
    throw new Error('guardEnvelopes: permissions manager is missing ensureSpendingAuthorization/requestPermissionFlow');
  }
  const log = deps.log ?? console.warn;
  const holdTimeoutMs = deps.holdTimeoutMs ?? ENVELOPE_HOLD_TIMEOUT_MS;
  const holds = new Map<string, Hold>();
  const signing = new Map<string, number>();
  const aborting = new Set<string>();
  const aborted = new Set<string>();
  let bound: Bound | undefined;

  const forget = (reference: string): Hold | undefined => {
    const h = holds.get(reference);
    if (!h) return undefined;
    holds.delete(reference);
    liveHolds.delete(reference);
    if (h.timer) clearTimeout(h.timer);
    return h;
  };
  const settle = (reference: string) => {
    const h = forget(reference);
    // The stored hold goes too. If that write fails, a later recovery finds it, its abort is refused (signed), and
    // it is dropped then: the payment stays taken either way.
    if (h)
      void deps.envelopes
        .releaseHold(h.originator, reference)
        .catch((e: unknown) => log(`[envelopes] could not clear the hold for ${h.originator}: ${String(e)}`));
  };
  const giveBack = async (reference: string) => {
    const h = forget(reference);
    if (!h) return;
    // A refund that fails is retried by recoverEnvelopeHolds at the next start (the hold is still stored); until then
    // the payment stays taken: never more spending than the user allowed.
    await deps.envelopes
      .refundHold(h.originator, reference, provenNotSent({ by: 'abort', aborted: true }))
      .catch((e: unknown) => log(`[envelopes] could not return a payment to ${h.originator}: ${String(e)}`));
  };
  const armTimer = (reference: string) => {
    const h = holds.get(reference);
    if (!h || h.timer) return;
    const fire = () => {
      const cur = holds.get(reference);
      if (!cur) return;
      cur.timer = undefined;
      // The site is signing it right now: let that finish, look again later.
      if (signing.has(reference)) return void (cur.timer = schedule());
      const block = m.blockAndAbortAction as ((r: string) => Promise<void>) | undefined;
      void Promise.resolve(block?.call(manager, reference)).catch(() => undefined);
    };
    const schedule = () => {
      const t = setTimeout(fire, holdTimeoutMs);
      (t as { unref?: () => void }).unref?.();
      return t;
    };
    h.timer = schedule();
  };

  // Hooks on the toolbox's own action lifecycle. A manager without them (a test stand-in) takes payments at once.
  const wrap = (name: string, make: (orig: AnyFn) => AnyFn) => {
    const orig = m[name];
    if (typeof orig === 'function') m[name] = make(orig as AnyFn);
  };
  wrap(
    'bindPendingAction',
    (orig) =>
      function (this: unknown, ...a: unknown[]) {
        const r = orig.apply(manager, a);
        const mine: Bound = { reference: String(a[0]), originator: String(a[1] ?? '') };
        bound = mine;
        // Only the spend check that runs in this same synchronous step belongs to this action.
        queueMicrotask(() => {
          if (bound === mine) bound = undefined;
        });
        return r;
      },
  );
  wrap(
    'verifyRequestedOutputsPresent',
    (orig) =>
      function (this: unknown, ...a: unknown[]) {
        const r = orig.apply(manager, a);
        if (bound && bound.outputs === undefined) bound.outputs = (a[1] as { outputs?: unknown } | null)?.outputs ?? [];
        return r;
      },
  );
  wrap(
    'assertAuthorizedSignResult',
    (orig) =>
      function (this: unknown, ...a: unknown[]) {
        const r = orig.apply(manager, a);
        settle(String(a[0])); // signed over the authorised template: the payment is made
        return r;
      },
  );
  wrap(
    'clearPendingAction',
    (orig) =>
      function (this: unknown, ...a: unknown[]) {
        if (aborting.has(String(a[0]))) aborted.add(String(a[0]));
        return orig.apply(manager, a);
      },
  );
  wrap('blockAndAbortAction', (orig) => async (...a: unknown[]) => {
    const reference = String(a[0]);
    aborting.add(reference);
    try {
      await orig.apply(manager, a);
    } catch (e) {
      settle(reference); // the abort was refused: it may be on the network, so it stays taken
      throw e;
    } finally {
      aborting.delete(reference);
    }
    // The toolbox clears the action only when the wallet confirms it was aborted.
    if (aborted.delete(reference)) await giveBack(reference);
    else settle(reference);
  });
  wrap('abortAction', (orig) => async (...a: unknown[]) => {
    const r = await orig.apply(manager, a);
    const reference = (a[0] as { reference?: unknown } | null)?.reference;
    if ((r as { aborted?: unknown } | null)?.aborted === true && typeof reference === 'string')
      await giveBack(reference);
    return r;
  });
  wrap('signAction', (orig) => async (...a: unknown[]) => {
    const reference = String((a[0] as { reference?: unknown } | null)?.reference ?? '');
    // A payment taken from an envelope is signed only while that envelope still holds it (CTO audit, 16 Dec 2026):
    // Coin return, Revoke all or Block in between closed it, so the action is ended and nothing is signed. An envelope
    // that can't be read refuses too; the hold's own deadline ends the action later if the site does not.
    const held = holds.get(reference);
    if (held) {
      let still: boolean;
      try {
        still = !!(await deps.envelopes.get(held.originator))?.holds?.[reference];
      } catch (e) {
        log(`[envelopes] could not read the envelope for ${held.originator} before signing: ${String(e)}`);
        throw internalRefusal(ENVELOPE_UNREAD_REASON);
      }
      if (!still) {
        const block = m.blockAndAbortAction as ((r: string) => Promise<void>) | undefined;
        await Promise.resolve(block?.call(manager, reference)).catch(() => undefined);
        throw internalRefusal(ENVELOPE_GONE_REASON);
      }
    }
    signing.set(reference, (signing.get(reference) ?? 0) + 1);
    try {
      return await orig.apply(manager, a);
    } finally {
      const n = (signing.get(reference) ?? 1) - 1;
      if (n > 0) signing.set(reference, n);
      else signing.delete(reference);
    }
  });
  wrap('createAction', (orig) => async (...a: unknown[]) => {
    const r = await orig.apply(manager, a);
    // Handed back unsigned (the site signs it later): its hold waits for the site, up to the deadline.
    const reference = (r as { signableTransaction?: { reference?: unknown } } | null)?.signableTransaction?.reference;
    if (typeof reference === 'string') armTimer(reference);
    return r;
  });

  const hooks: EnvelopeHoldHooks = {
    bind: (reference, originator, outputs) => {
      const mine: Bound = { reference, originator, outputs };
      bound = mine;
      queueMicrotask(() => {
        if (bound === mine) bound = undefined;
      });
    },
    has: (reference) => holds.has(reference),
    settle,
    giveBack,
  };
  (m as Record<symbol, unknown>)[ENVELOPE_HOLDS] = hooks;

  m.ensureSpendingAuthorization = async (args: SpendArgs) => {
    // Read before any await: the action the toolbox bound just now, if this check is its spend check.
    const mine =
      bound && args?.originator !== undefined && bound.originator === String(args.originator) ? bound : undefined;
    if (mine) bound = undefined;
    if (!args?.originator || args.originator === deps.adminOriginator || !(args.satoshis > 0))
      return (original as (a: SpendArgs) => Promise<boolean>).call(manager, args);
    const originator = deps.normalize(args.originator);
    // A probe, or the BRC-177 check before the action is built, only looks (rows 322, 326). The action's own spend
    // check, after it is built, takes the payment. The prefunding check is the toolbox's: its literal reason and no
    // line items. A site's own description can be any text (pModuleSpendGate passes it), but always with line items.
    const preflight = !mine && args.reason === BRC177_PREFLIGHT_REASON && args.lineItems === undefined;
    const lookOnly = args.seekPermission === false || preflight;
    // An envelope that can't be used safely (no shared lock, no answer in time) is treated as "doesn't fit": the
    // normal sheet for this payment, never an unlocked spend (review F4).
    let fits = false;
    // A silent payment is an unattended one: while spending is paused, or the pause status can't be read, it is not
    // taken from the envelope. The person sees the normal sheet instead (unattended payments fail closed).
    const unattendedPaused = deps.unattendedPaused ?? (() => spendingPausedStrict());
    const silentAllowed = !(await unattendedPaused().catch(() => true));
    if (silentAllowed)
      try {
        if (lookOnly) fits = await deps.envelopes.fits(originator, args.satoshis);
        else {
          if (mine) liveHolds.add(mine.reference); // stored by reserve: not for a recovery running meanwhile
          const createdAt = await deps.envelopes.reserve(
            originator,
            args.satoshis,
            payeesOf(mine?.outputs),
            mine?.reference,
          );
          fits = createdAt !== undefined;
          if (fits && mine) holds.set(mine.reference, { originator });
          else if (mine) liveHolds.delete(mine.reference);
        }
      } catch (e) {
        if (!isEnvelopeUnavailable(e)) throw e;
      }
    if (fits) return true;
    if (args.seekPermission === false)
      throw new Error(`Spending authorization needs your approval for ${args.satoshis} (seekPermission=false).`);
    return (flow as (r: unknown) => Promise<boolean>).call(manager, {
      type: 'spending',
      originator,
      spending: { satoshis: args.satoshis, lineItems: args.lineItems },
      reason: args.reason,
      renewal: false,
    });
  };
  return manager;
}

/** Storage refused the abort because the action was signed and shared (or already ended): it can't be given back. */
const abortRefused = (e: unknown): boolean => {
  const err = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  return (
    err?.code === 'WERR_INVALID_PARAMETER' ||
    err?.name === 'WERR_INVALID_PARAMETER' ||
    (typeof err?.message === 'string' && /not been signed and shared/.test(err.message))
  );
};

/**
 * Give back what a stopped worker held (review 3). The extension's background worker can stop at any time (Chrome
 * ends an idle one after 30 s), and with it the timers and memory of guardEnvelopes: a payment held for an action the
 * site never signed would stay taken for ever. Holds are stored with the envelope, so at start each one older than
 * `olderThanMs` (default twice the hold deadline: a worker still running, here or in another web tab, has dealt with
 * its own by then) and not looked after in this worker is aborted on the base wallet first, so it can never be signed:
 * - abort confirmed → given back (once: refundHold removes the record in the same write);
 * - abort refused (it was signed and shared, or already ended) → the record is dropped, the payment stays taken;
 * - anything else (storage not answering) → kept, tried again at the next start.
 */
export const recoverEnvelopeHolds = async (
  store: Pick<EnvelopeStore, 'holds' | 'refundHold' | 'releaseHold'>,
  abort: (reference: string) => Promise<{ aborted?: unknown } | undefined>,
  opts: { now?: number; olderThanMs?: number; isLive?: (reference: string) => boolean; log?: (m: string) => void } = {},
): Promise<{ refunded: number; dropped: number; kept: number }> => {
  const now = opts.now ?? Date.now();
  const cutoff = now - (opts.olderThanMs ?? 2 * ENVELOPE_HOLD_TIMEOUT_MS);
  const isLive = opts.isLive ?? ((r: string) => liveHolds.has(r));
  const log = opts.log ?? console.warn;
  const out = { refunded: 0, dropped: 0, kept: 0 };
  for (const h of await store.holds()) {
    if (h.at > cutoff || isLive(h.reference)) continue;
    let aborted = false;
    try {
      aborted = (await abort(h.reference))?.aborted === true;
    } catch (e) {
      if (!abortRefused(e)) {
        out.kept++;
        log(`[envelopes] could not check a held payment for ${h.originator}; trying again next time: ${String(e)}`);
        continue;
      }
    }
    if (aborted)
      out.refunded += await store.refundHold(h.originator, h.reference, provenNotSent({ by: 'abort', aborted }));
    else {
      await store.releaseHold(h.originator, h.reference);
      out.dropped++;
    }
  }
  return out;
};

/**
 * At wallet start: recover now, and once more after the hold deadline has passed for holds that were too young now
 * (a worker that stops before then does it at its next start). Failures are logged, never thrown.
 */
export const scheduleEnvelopeHoldRecovery = (
  store: Pick<EnvelopeStore, 'holds' | 'refundHold' | 'releaseHold'>,
  abort: (reference: string) => Promise<{ aborted?: unknown } | undefined>,
  log: (m: string) => void = console.warn,
): void => {
  const run = () =>
    void recoverEnvelopeHolds(store, abort, { log }).catch((e: unknown) =>
      log(`[envelopes] hold recovery failed: ${String(e)}`),
    );
  run();
  const t = setTimeout(run, 2 * ENVELOPE_HOLD_TIMEOUT_MS + 60_000);
  (t as { unref?: () => void }).unref?.();
};
