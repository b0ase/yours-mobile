/**
 * Store payments: the wallet broadcasts them itself, and only after their rows are backed up and the Store knows the
 * txid (P0, 3 Nov 2026; review 4 Nov 2026).
 *
 * Before: the Store signed with noSend and our server broadcast the payment. The owner's $1 test on his phone (one coin
 * of about $1.17, tx 5916dd14…) showed what that did: the toolbox held the payment only in memory, a reload dropped
 * it, and the change, whose random BRC-29 derivation lived nowhere else, was lost; the server had marked it paid on
 * ARC's ANNOUNCED_TO_NETWORK. On 25 Oct the 28.67 BSV change of 877d2505… was lost the same way.
 *
 * Now, for every Store payment (theme buys, theme editions):
 *  1. sign: createAction with noSend. With action batches in 'legacy' mode (services/actionBatchMode.ts) the payment
 *     is written to storage at once as an unsent ('nosend') row: inputs locked, change rows with their derivations.
 *     Nothing can broadcast a nosend row behind our back (the Monitor's SendWaiting only posts unsent/sending);
 *  2. remember it in this device's outbox (txid, quote, the signed BEEF). The write is checked: if it can't be saved,
 *     nothing is sent;
 *  3. back up: push the new rows to the wallet's encrypted remote backup (background STORE_BACKUP_BEFORE_SEND →
 *     services/deviceSync.ts backupBeforeSend). If that fails the payment is NOT sent: it stays unsent, the buyer is
 *     told plainly, and it is sent once a backup works (Store open, or Pay again);
 *  4. tell the Store first (claim intent): the server checks the payment against the quote and records its txid,
 *     without posting it anywhere. From then on the claim doesn't depend on this device: the server re-checks it on
 *     its own. If the Store can't be reached the payment is not sent; if it refuses, the payment is released unsent;
 *  5. broadcast through the wallet (services/unsentGuard.ts sendThroughWallet): AtomicBEEF with every unmined ancestor,
 *     the toolbox's retries and proofs. A refusal is believed only after the chain says, over ~30 s of retries, that
 *     it doesn't have the payment, and even then the entry is KEPT ("refused so far") and re-checked on later Store
 *     opens, because a refused re-send can be one the network already has;
 *  6. claim: the server re-posts it and answers paid only once the network has it (else 202 pending).
 * Nothing here ever aborts a payment that may have reached the network.
 */
import { Utils } from '@bsv/sdk';
import {
  chainHasSeen,
  chainLookups,
  chainMayHave,
  chainVerdict,
  releaseLookups,
  sendThroughWallet,
  type ChainLookup,
  type UnsentWallet,
} from '../../services/unsentGuard';

export type StorePayKind = 'buy' | 'order';
export type OutboxState = 'signed' | 'sending' | 'sent' | 'pending' | 'refused';

export type OutboxEntry = {
  kind: StorePayKind;
  quoteId: string;
  txid: string;
  /** The AtomicBEEF hex createAction returned: the claim's rawtx (with its ancestors). */
  beefHex: string;
  /** What a new purchase of the same thing resumes: the pack for a theme buy, the quote for an edition. */
  key: string;
  label?: string;
  state: OutboxState;
  at: number;
  claimedAt?: number;
  /** When the network (as far as the chain could tell) refused it. */
  refusedAt?: number;
  /**
   * When the claim intent was first attempted (the BEEF then left this device for the Store). `null`: never attempted,
   * written by this version, so the payment exists only on this device. Absent: written before 10 Nov 2026, unknown
   * (an intent may have reached the Store even though no answer came back).
   */
  intentAt?: number | null;
};

export type Outbox = {
  all: () => OutboxEntry[];
  /** Throws when the entry could not be saved (callers before a broadcast must not go on). */
  put: (e: OutboxEntry) => void;
  drop: (txid: string) => void;
};

/** Kept at most this long; the server honours a matching payment whenever it is claimed. */
export const OUTBOX_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** A refused entry is re-checked on Store opens for at least this long before it may be cleared. */
export const REFUSED_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20;
const TXID = /^[0-9a-f]{64}$/i;

export const memoryOutbox = (): Outbox => {
  const m = new Map<string, OutboxEntry>();
  return {
    all: () => [...m.values()],
    put: (e) => void m.set(e.txid, { ...e }),
    drop: (txid) => void m.delete(txid),
  };
};

type KV = { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void };

/** This device's outbox for one identity (localStorage). Reads never throw; a write that didn't stick throws. */
export const localOutbox = (identityKey: string, kv?: KV): Outbox => {
  const key = `bwx-store-outbox:${identityKey}`;
  const store = (): KV | null => {
    try {
      return kv ?? (globalThis as { localStorage?: KV }).localStorage ?? null;
    } catch {
      return null;
    }
  };
  const read = (): OutboxEntry[] => {
    try {
      const raw = store()?.getItem(key);
      const list = raw ? (JSON.parse(raw) as OutboxEntry[]) : [];
      return Array.isArray(list) ? list.filter((e) => e && TXID.test(e.txid)) : [];
    } catch {
      return [];
    }
  };
  const write = (list: OutboxEntry[]) => {
    const s = store();
    if (!s) throw new Error('this device has no storage for the Store outbox');
    s.setItem(key, JSON.stringify(list));
  };
  return {
    all: read,
    put: (e) => {
      const all = read();
      const others = all.filter((x) => x.txid !== e.txid);
      const now = Date.now();
      // Never push an unfinished payment out to make room: a new one waits until some are settled.
      const live = others.filter((x) => now - x.at <= OUTBOX_KEEP_MS);
      if (live.length >= MAX_ENTRIES && others.length === all.length)
        throw new Error('too many unfinished Store payments on this device');
      write([...live, { ...e }]);
      const back = read().find((x) => x.txid === e.txid);
      if (!back || back.state !== e.state) throw new Error('the Store outbox did not keep the payment');
    },
    drop: (txid) => {
      try {
        write(read().filter((x) => x.txid !== txid));
      } catch {
        /* nothing to lose: the entry was being removed */
      }
    },
  };
};

/** A write that may fail without harm (after the broadcast: the wallet and the server both hold the payment). */
export const softPut = (outbox: Outbox, e: OutboxEntry, log?: (m: string) => void) => {
  try {
    outbox.put(e);
  } catch (err) {
    log?.(`[bwx-store] ${e.txid}: outbox not updated (${err instanceof Error ? err.message : String(err)})`);
  }
};

export type BackupAnswer = { ok: true } | { ok: false; error: string };
/** The Store's answer to a claim intent: recorded, refused (4xx: never send it), or unreachable. */
export type IntentAnswer = { ok: true } | { ok: false; refused: boolean; error: string; code?: string };

export type StorePayDeps = {
  /** Push the wallet's rows to its encrypted remote backup; ok only when it went through (or there is nothing to do). */
  backup: () => Promise<BackupAnswer>;
  /** Tell the Store the txid before broadcasting (claim with intent). Absent: no intent step (tests of other parts). */
  intent?: (e: OutboxEntry) => Promise<IntentAnswer>;
  /**
   * Record that THIS device made the payment (storeHeard.ts markStoreCreatedHere): only then may the wallet's own
   * unsent-payment pass release it early here (services/unsentExpiry.ts 1b). A failure is logged, never fatal.
   */
  markCreated?: (e: OutboxEntry) => Promise<void>;
  /** Release a payment that never left the device (or only reached our own Store, which refused it). */
  releaseUnsent?: (txid: string) => Promise<void>;
  /** The wallet's status for an action: 'failed', 'nosend', 'unproven'…, or undefined when storage has no such action. */
  actionStatus?: (txid: string) => Promise<string | undefined>;
  /**
   * Has the Store heard of this payment? (api.ts storeHeardOf: a claim with no rawtx, which records nothing.) Asked
   * before releasing an entry written before intentAt existed. Absent: such entries are never released here.
   */
  storeHeardOf?: (e: OutboxEntry) => Promise<'yes' | 'no' | 'unclear'>;
  /** The per-txid lock (withPayLock by default; tests may pass their own). */
  lock?: <T>(txid: string, fn: () => Promise<T>) => Promise<T>;
  /** How long the claim intent may take (INTENT_TIMEOUT_MS); a hung one would hold the payment's lock. */
  intentTimeoutMs?: number;
  /**
   * Tell the wallet's broadcaster wrapper this txid may already be on the network, before re-posting a payment that was
   * 'sending' when the app died (services/refusalRecheck.ts markMayBeOut; 06c M1).
   */
  markMayBeOut?: (txid: string) => Promise<void>;
  outbox: Outbox;
  /** One-snapshot chain lookups for "has the network got it?" (WhatsOnChain + ARC). */
  lookups?: ChainLookup[];
  /** Lookups for the retried "is it really not there?" check before an entry is ever cleared. */
  releaseLookups?: ChainLookup[];
  /** Retry delays for that check (~30 s by default). */
  recheckDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
  now?: () => number;
};

export const STORE_PAY_MESSAGES = {
  // Owner, 10 Nov 2026: twice told "nothing was paid" while the unsent payment kept ~$1 of his balance locked. A
  // payment that could not be backed up is now released at once (backup_failed_released). Only when the chain can't be
  // asked (offline) is it kept, and then the next Store open releases it; it is never sent without a new Pay.
  // Kept only when the network can't be checked right now. Said as it is (13 Nov 2026): on the device that made it,
  // the wallet's own unsent-payment pass (services/unsentExpiry.ts 1b, at unlock and every ~10 minutes while open)
  // releases it once the Store says it never heard of it and the network confirms it never arrived; a Store open does
  // the same. Other devices hold it longer (3 days) so they never race this device's "Pay again".
  backup_failed:
    "Your wallet couldn't save its backup, so the payment was not sent. Nothing was paid. Its amount is held until the wallet can confirm the network never got it: on this device that is usually within about 20 minutes while the wallet is open and online. You can also tap Pay to try again.",
  backup_failed_released:
    "Your wallet couldn't save its backup, so the payment was not sent. Nothing was paid and your balance is back. Try again in a moment.",
  outbox_failed: "This device couldn't save the payment, so it was not sent. Nothing was paid. Try again in a moment.",
  store_unreachable:
    "The Store couldn't be reached, so the payment has not been sent. Nothing was paid. Tap Pay to try again once you're online. If you don't, the held amount comes back by itself within about 20 minutes while the wallet is open on this device.",
  intent_refused: 'The Store did not accept this payment, so it was not sent. Nothing was paid.',
  refused_so_far:
    "The network has refused the payment so far. It's kept: if it turns up on the network it is claimed automatically, and nothing more is taken.",
  cleared: 'An earlier payment for this was never sent and has been cleared. Nothing was paid.',
  refused_cleared:
    'An earlier payment for this was refused by the network and never reached it, so it has been cleared. Nothing was paid.',
  not_sent:
    "The payment is saved in your wallet but couldn't be sent just now. It goes out when you're back online. Nothing will be paid twice.",
} as const;

export class StorePayError extends Error {
  constructor(
    message: string,
    readonly code: keyof typeof STORE_PAY_MESSAGES,
    /** True when money may already have left the wallet. */
    readonly sent: boolean,
  ) {
    super(message);
  }
}

const storeError = (code: keyof typeof STORE_PAY_MESSAGES, sent: boolean, message?: string) =>
  new StorePayError(message ?? STORE_PAY_MESSAGES[code], code, sent);

type SignWallet = {
  createAction: (args: {
    description: string;
    outputs: unknown[];
    options: { noSend: true; randomizeOutputs: false };
  }) => Promise<{ txid?: string; tx?: number[] }>;
};

/** Sign a Store payment without sending it. With legacy action batches its rows are in storage when this returns. */
export async function signStorePayment(
  wallet: SignWallet,
  args: { description: string; outputs: unknown[] },
): Promise<{ txid: string; beefHex: string }> {
  const r = await wallet.createAction({
    description: args.description,
    outputs: args.outputs,
    options: { noSend: true, randomizeOutputs: false },
  });
  if (!r.tx || !r.txid) throw new Error('The wallet did not return the payment');
  return { txid: r.txid, beefHex: Utils.toHex(r.tx) };
}

/** Save a fresh payment in the outbox before anything else; if that fails, release it (it never left the device). */
export async function recordNewPayment(entry: OutboxEntry, deps: StorePayDeps): Promise<void> {
  try {
    deps.outbox.put(entry);
  } catch (e) {
    deps.log?.(
      `[bwx-store] ${entry.txid}: outbox write failed (${e instanceof Error ? e.message : String(e)}); not sent`,
    );
    await deps.releaseUnsent?.(entry.txid).catch(() => undefined);
    throw storeError('outbox_failed', false);
  }
  await Promise.resolve(deps.markCreated?.(entry)).catch((e: unknown) =>
    deps.log?.(
      `[bwx-store] ${entry.txid}: not recorded as made here (${e instanceof Error ? e.message : String(e)}); it waits for the longer deadline`,
    ),
  );
}

/**
 * Is this entry dead: storage has no live action for it (failed or gone) AND the chain, over ~30 s of retries, says it
 * isn't there? Only then may it be cleared (review 4 Nov 2026, F3).
 */
async function deadEntry(entry: OutboxEntry, deps: StorePayDeps): Promise<boolean> {
  if (!deps.actionStatus) return false;
  const status = await deps.actionStatus(entry.txid).catch(() => 'unknown');
  if (status !== undefined && status !== 'failed') return false;
  const v = await chainVerdict(entry.txid, deps.releaseLookups ?? releaseLookups(), {
    delaysMs: deps.recheckDelaysMs,
    sleep: deps.sleep,
  });
  return v === 'missing';
}

/**
 * The claim intent is answered within this, or it counts as "the Store couldn't be reached" (re-review of the lock: a
 * hung request held the payment's withPayLock until the page closed, and every later Pay of it waited). Its intentAt
 * is already written, so the entry is never released as "never told"; the next Pay or Store open sends the intent
 * again (the Store answers a repeat for the same txid as before) and only then broadcasts.
 */
export const INTENT_TIMEOUT_MS = 20_000;
/** sendStorePayment's own backstop runs this long after INTENT_TIMEOUT_MS, so the request's abort comes first. */
export const INTENT_GRACE_MS = 2_000;

/** A Store open leaves a never-sent entry this young alone: a Pay may be backing it up right now (60 s limit). */
export const UNSENT_RELEASE_MIN_AGE_MS = 3 * 60_000;

/** Signed, never told the Store, never posted: its BEEF exists only on this device (intentAt null, this version). */
export const neverLeftDevice = (e: OutboxEntry): boolean => e.state === 'signed' && e.intentAt === null;
/** Signed and never posted, but written before intentAt existed: the Store may have been told. */
const intentUnknown = (e: OutboxEntry): boolean => e.state === 'signed' && e.intentAt === undefined;

export type UnsentRelease =
  /** The wallet released it (abortAction): its coins are spendable again, the entry is gone. */
  | 'released'
  /** The wallet no longer holds it as unsent (released before, or gone): the entry is gone. */
  | 'cleared'
  /** Kept as it was: something could not be shown safe. */
  | 'kept';

/** A Web Locks API, as navigator.locks offers it (shared by every tab, popup and side panel of the extension). */
type Locks = { request: <T>(name: string, options: object, cb: () => Promise<T>) => Promise<T> };
const localLocks = new Map<string, Promise<unknown>>();
/**
 * One lock per Store payment txid around everything that decides "never told the Store" (review of f5c38ec1, MAJOR):
 * a Pay's signed → intent span, and a release's re-check → abort → drop. navigator.locks where there is one, so other
 * tabs and the popup queue too; else an in-process queue. Not re-entrant: never take it twice in one call chain.
 */
export function withPayLock<T>(txid: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks;
  if (locks && typeof locks.request === 'function') return locks.request(`bwx-store-pay:${txid}`, {}, fn);
  const before = localLocks.get(txid) ?? Promise.resolve();
  const run = before.then(fn, fn);
  const tail = run.catch(() => undefined);
  localLocks.set(txid, tail);
  void tail.then(() => {
    if (localLocks.get(txid) === tail) localLocks.delete(txid);
  });
  return run;
}

/**
 * Release a Store payment that never left this device (10 Nov 2026: the owner's two payments whose backup failed kept
 * ~$1 each locked, out of History, with nothing to free them but a 24 h expiry). Released only when ALL hold:
 *  - the outbox entry is 'signed' and the Store was never told (intentAt null), or, for an entry written before
 *    intentAt existed, the Store says it has never heard of this txid (`storeHeard` when the caller already asked);
 *  - the wallet holds it as 'nosend', read by txid ('unknown' = can't tell: kept);
 *  - every chain lookup says it isn't there: one snapshot (`retryWindow: false`, right after signing, when the BEEF
 *    has never left the device), or every lookup on every retry over ~30 s (`retryWindow: true`, Store open);
 *  - INSIDE the payment's lock (withPayLock), just before the release: the entry is still there, still 'signed', has no
 *    intentAt, and the wallet still holds it as 'nosend'. A Pay writes intentAt under that same lock before the BEEF
 *    leaves for the Store, so a Pay and a release can never both win. `locked`: the caller holds the lock already.
 * The release is the toolbox's abortAction ('nosend' → 'failed': inputs spendable again; the change rows are kept,
 * marked unspendable, so recoverByTxid can still restore them if the tx ever appears). The entry is dropped only after
 * the wallet confirms it no longer holds the payment as unsent, and never when it has an intentAt. Nothing is built,
 * signed or broadcast. Never throws.
 */
export async function releaseNeverSent(
  wallet: Pick<UnsentWallet, 'abortAction'>,
  entry: OutboxEntry,
  deps: StorePayDeps,
  o: { retryWindow: boolean; locked?: boolean; storeHeard?: 'yes' | 'no' | 'unclear' },
): Promise<UnsentRelease> {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const txid = entry.txid;
  const keep = (why: string): UnsentRelease => {
    log(`[bwx-store] ${txid}: unsent payment kept, not released (${why})`);
    return 'kept';
  };
  const untold = (e: OutboxEntry | undefined) => !!e && (neverLeftDevice(e) || intentUnknown(e));
  const statusOf = (t: string) => (deps.actionStatus ? deps.actionStatus(t).catch(() => 'unknown') : 'unknown');
  try {
    if (!untold(entry)) return keep('it may have reached the Store');
    if (!deps.actionStatus) return keep("the wallet's status for it can't be read");
    const status = await statusOf(txid);
    // undefined: storage holds no live action for it (released before, or gone). 'unknown': can't tell.
    if (status !== 'nosend' && status !== undefined && status !== 'failed')
      return keep(`the wallet holds it as ${status}`);
    const lookups = deps.releaseLookups ?? releaseLookups();
    const missing = o.retryWindow
      ? (await chainVerdict(txid, lookups, { delaysMs: deps.recheckDelaysMs, sleep: deps.sleep })) === 'missing'
      : !(await chainMayHave(txid, lookups));
    if (!missing) return keep('the chain may have it, or could not be asked');
    if (intentUnknown(entry)) {
      const heard =
        o.storeHeard ??
        (deps.storeHeardOf ? await deps.storeHeardOf(entry).catch(() => 'unclear' as const) : 'unclear');
      if (heard !== 'no') return keep(`written before intents were recorded and the Store answered "${heard}"`);
    }
    const decide = async (): Promise<UnsentRelease> => {
      // Re-read everything a Pay could have changed, now that no Pay can change it.
      const cur = () => deps.outbox.all().find((x) => x.txid === txid);
      if (!untold(cur())) return keep('a Pay changed it meanwhile');
      const now = await statusOf(txid);
      if (now === undefined || now === 'failed') {
        if (!untold(cur())) return keep('a Pay changed it meanwhile');
        deps.outbox.drop(txid);
        log(`[bwx-store] ${txid}: never sent and no longer held by the wallet as unsent; cleared`);
        return 'cleared';
      }
      if (now !== 'nosend') return keep(`the wallet holds it as ${now}`);
      const r = (await wallet.abortAction({ reference: txid })) as { aborted?: boolean } | undefined;
      if (r && r.aborted === false) return keep('the wallet would not release it (the network may know it)');
      const after = await statusOf(txid);
      if (after !== undefined && after !== 'failed') return keep(`still ${after} after the release`);
      if (!untold(cur())) return keep('changed during the release; the entry is left as it is');
      deps.outbox.drop(txid);
      log(`[bwx-store] ${txid}: never sent (the Store was never told, the chain has no copy); released, coins back`);
      return 'released';
    };
    return o.locked ? await decide() : await (deps.lock ?? withPayLock)(txid, decide);
  } catch (e) {
    return keep(`release failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Back up, tell the Store, then broadcast an outbox entry; or re-check one the network refused before. Resolves 'sent'
 * (the broadcaster took it, or the chain has it) or 'pending' (no verdict yet, the wallet keeps retrying). Throws
 * StorePayError: backup_failed / store_unreachable / outbox_failed (nothing sent, entry kept), intent_refused (nothing
 * sent, released), refused_so_far (kept, re-checked later), cleared (dead entry removed), not_sent (kept).
 */
export async function sendStorePayment(
  wallet: UnsentWallet,
  entry: OutboxEntry,
  deps: StorePayDeps,
): Promise<'sent' | 'pending'> {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const lookups = deps.lookups ?? chainLookups();
  const now = (deps.now ?? Date.now)();

  if (entry.state === 'refused') {
    // Refused before: never re-sent blindly and never dropped on one look. The chain decides, on every Store open.
    if (await chainHasSeen(entry.txid, lookups)) {
      log(`[bwx-store] ${entry.txid}: refused earlier, but the network has it now`);
      softPut(deps.outbox, { ...entry, state: 'sent' }, log);
      return 'sent';
    }
    if (now - (entry.refusedAt ?? entry.at) > REFUSED_KEEP_MS && (await deadEntry(entry, deps))) {
      log(`[bwx-store] ${entry.txid}: refused, failed in the wallet and still not on chain after a day; cleared`);
      deps.outbox.drop(entry.txid);
      throw storeError('refused_cleared', false);
    }
    throw storeError('refused_so_far', true);
  }

  if (entry.state === 'signed') {
    const inOutbox = () => deps.outbox.all().find((x) => x.txid === entry.txid);
    const keptBefore = !!inOutbox();
    // The signed → intent span holds the payment's lock: a Store open's release waits for it, and it waits for a
    // release already deciding (review of f5c38ec1, MAJOR). Inside, everything is read again.
    entry = await (deps.lock ?? withPayLock)(entry.txid, async () => {
      const cur = inOutbox();
      if (keptBefore && !cur) {
        log(`[bwx-store] ${entry.txid}: released by a Store open meanwhile; not sent`);
        throw storeError('cleared', false);
      }
      let e: OutboxEntry = cur ? { ...entry, ...cur } : entry;
      // Another Pay moved it on meanwhile: carry on from where that left it, outside this span.
      if (e.state !== 'signed') return e;
      // Released meanwhile (unsentExpiry's deadline, Repair Sync): never back it up, tell the Store about it or send
      // it. A Store told about a released payment would refuse the next one for this item for an hour.
      if (await deadEntry(e, deps)) {
        log(`[bwx-store] ${e.txid}: never sent and the wallet no longer holds it; cleared`);
        deps.outbox.drop(e.txid);
        throw storeError('cleared', false);
      }
      const b = await deps.backup().catch((x: unknown): BackupAnswer => ({ ok: false, error: String(x) }));
      if (!b.ok) {
        log(`[bwx-store] ${e.txid}: backup failed (${b.error}); not sent`);
        // Nothing has left this device: give the coins back now instead of holding them for a later send.
        const r = await releaseNeverSent(wallet, e, deps, { retryWindow: false, locked: true });
        if (r !== 'kept') throw storeError('backup_failed_released', false);
        throw storeError('backup_failed', false);
      }
      if (deps.intent) {
        // Recorded BEFORE the BEEF leaves for the Store: from here this payment is never released as "never sent".
        if (!e.intentAt) {
          e = { ...e, intentAt: now };
          try {
            deps.outbox.put(e);
          } catch (x) {
            log(`[bwx-store] ${e.txid}: outbox write failed (${x instanceof Error ? x.message : String(x)}); not sent`);
            throw storeError('outbox_failed', false);
          }
        }
        // The default intent aborts its request at intentTimeoutMs (api.ts post); this is the backstop for one that
        // doesn't, a moment later.
        const intentMs = (deps.intentTimeoutMs ?? INTENT_TIMEOUT_MS) + INTENT_GRACE_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const i = await Promise.race([
          deps.intent(e).catch((x: unknown): IntentAnswer => ({ ok: false, refused: false, error: String(x) })),
          new Promise<IntentAnswer>((ok) => {
            timer = setTimeout(
              () => ok({ ok: false, refused: false, error: `the Store did not answer within ${intentMs / 1000} s` }),
              intentMs,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        if (!i.ok && i.refused) {
          log(`[bwx-store] ${e.txid}: the Store refused it before any broadcast (${i.code ?? i.error}); released`);
          deps.outbox.drop(e.txid);
          await deps.releaseUnsent?.(e.txid).catch(() => undefined);
          throw storeError('intent_refused', false, i.error || STORE_PAY_MESSAGES.intent_refused);
        }
        if (!i.ok) {
          log(`[bwx-store] ${e.txid}: the Store couldn't be reached (${i.error}); not sent, kept unsent`);
          throw storeError('store_unreachable', false);
        }
      }
      return e;
    });
    // Another Pay moved it on while this one waited for the lock.
    if (entry.state === 'refused') return sendStorePayment(wallet, entry, deps);
    if (entry.state === 'sent') return 'sent';
    if (entry.state === 'pending') return 'pending';
  }
  // A payment that was already 'sending' when the app died may be out (06c M1): its refusal must not free the coin.
  if (entry.state === 'sending')
    await Promise.resolve(deps.markMayBeOut?.(entry.txid)).catch((e: unknown) =>
      log(`[bwx-store] ${entry.txid}: could not mark it as maybe out (${e instanceof Error ? e.message : String(e)})`),
    );
  // Recorded before the broadcast: from here a restart re-sends and re-claims this txid, never a new payment.
  try {
    deps.outbox.put({ ...entry, state: 'sending' });
  } catch (e) {
    log(`[bwx-store] ${entry.txid}: outbox write failed (${e instanceof Error ? e.message : String(e)}); not sent`);
    throw storeError('outbox_failed', false);
  }
  const h = await sendThroughWallet(wallet, entry.txid, { log });
  if (h === 'sent' || h === 'pending') {
    // No verdict yet: it may already be out, and SendWaiting will re-post it later (final check, LOW).
    if (h === 'pending' && entry.state !== 'sending')
      await Promise.resolve(deps.markMayBeOut?.(entry.txid)).catch(() => undefined);
    softPut(deps.outbox, { ...entry, state: 'sent' }, log);
    return h;
  }
  // Refused, or no answer: the chain decides. If it has the payment, it went out.
  if (await chainHasSeen(entry.txid, lookups)) {
    log(`[bwx-store] ${entry.txid}: wallet said ${h}, but the network has it`);
    softPut(deps.outbox, { ...entry, state: 'sent' }, log);
    return 'sent';
  }
  if (h === 'refused') {
    // Kept, never dropped here: a re-send the network already has can be answered "refused" (review F1).
    log(`[bwx-store] ${entry.txid}: refused and not seen yet; kept, re-checked on later Store opens`);
    softPut(deps.outbox, { ...entry, state: 'refused', refusedAt: now }, log);
    throw storeError('refused_so_far', true);
  }
  // Nothing was posted. If the wallet has no live action for it and the chain doesn't have it, it is dead: clear it.
  if (await deadEntry(entry, deps)) {
    log(`[bwx-store] ${entry.txid}: no live action in the wallet and not on chain; cleared`);
    deps.outbox.drop(entry.txid);
    throw storeError('cleared', false);
  }
  log(`[bwx-store] ${entry.txid}: could not be sent now; kept to send again`);
  throw storeError('not_sent', true);
}

/** Entries older than OUTBOX_KEEP_MS are dropped (the wallet still holds their rows; the server holds the txid). */
export function pruneOutbox(outbox: Outbox, now = Date.now()): OutboxEntry[] {
  const live: OutboxEntry[] = [];
  for (const e of outbox.all()) {
    if (now - e.at > OUTBOX_KEEP_MS) outbox.drop(e.txid);
    else live.push(e);
  }
  return live;
}

/** Store memos: OP_FALSE OP_RETURN "bwx-theme-buy" | "bwx-theme-order" <quote id> (site/lib/themeBuys.js, themeOrders.js). */
export function storeMemo(scriptHex: string): { kind: StorePayKind; quoteId: string } | null {
  const tag = (t: string) => Utils.toHex(Utils.toArray(t, 'utf8'));
  const buy = `006a0d${tag('bwx-theme-buy')}20`;
  const order = `006a0f${tag('bwx-theme-order')}20`;
  const h = scriptHex.toLowerCase();
  const rest = h.startsWith(buy) ? h.slice(buy.length) : h.startsWith(order) ? h.slice(order.length) : null;
  if (rest === null || rest.length !== 64) return null;
  const quoteId = Utils.toUTF8(Utils.toArray(rest, 'hex'));
  if (!/^[0-9a-f]{32}$/.test(quoteId)) return null;
  return { kind: h.startsWith(buy) ? 'buy' : 'order', quoteId };
}
