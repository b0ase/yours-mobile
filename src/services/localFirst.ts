/**
 * Every account's records live on this device; the remote store (wallet.1sat.app) is only the backup
 * (P0, 3 Nov 2026; owner's "build the store fix", CEO-approved scope).
 *
 * New accounts start with the remote store active (utils/constants.ts DEFAULT_ACCOUNT). While it is active,
 * createAction runs on wallet.1sat.app, which builds its own random change: the seed-derived change (feat/seed-change)
 * applies only on this device's store, and the device's copy (the one deviceSync backs up and the Store's
 * backup-before-broadcast pushes) is not the one being written. So:
 *  1. On every wallet open, for every account still on the remote store (whatever its old "localFirst" flag says),
 *     verify or create the device copy and make it active (services/restoreFromRemote.ts switchToLocalVerified: the
 *     remote's records are merged in, counted, pulled again if short, and the remote is made active again on any
 *     failure, so nothing is lost). An already-local account whose device store is empty has the backup's records
 *     pulled INTO the device store, which stays active throughout: once an account is on this device, an open never
 *     makes the remote active again (release click-through, 4 Nov 2026: the old switch here flipped the active store
 *     to wallet.1sat.app for seconds on every open of an empty wallet, and left it there when the backup was slow,
 *     so Recover change refused or hit the toolbox's "does not support StorageProvider" error).
 *  2. HARD RULE: no payment builds change while the remote store is active. A createAction that builds a transaction
 *     first gets the device store made active (waiting for a switch already running); if that can't be done it is
 *     refused with a plain message, and nothing is signed.
 */
import type { SwitchResult } from './restoreFromRemote';
import { normalizeStoreConfig, repairSyncRemote } from './ourServer';

export type StoreConfigLike = { activeRemote?: string; remotes?: string[]; localFirst?: boolean } | undefined;

/**
 * The remote this account backs up to (the active one first). Never our storage server unless it is the active store
 * (review of a95a1ff0, 1): unknown here whether its whole fill ran on this device. The background passes its own pick
 * (EnsureLocalDeps.pickRemote), which knows the flag and the hold-out.
 */
export const remoteUrlOf = (c: StoreConfigLike): string | undefined =>
  repairSyncRemote(normalizeStoreConfig(c), true, false) || undefined;

/** Is this account's active store this device's own? (No storage config at all is a device-only account.) */
export const isOnDeviceStore = (c: StoreConfigLike): boolean => !c?.activeRemote;

/**
 * Where this account's records are, for the honest copy (review 4 Nov 2026, F11):
 *  - 'remote': still on the online backup store (it moves to this device on open);
 *  - 'device-only': on this device, but the backup is not confirmed up to date (no backup set up, a push waiting or
 *    failing): the change of recent payments may exist only in this device's data;
 *  - 'backup-paused': on this device; the backup stopped answering during a merge and is set aside, reconnecting by
 *    itself on a back-off (services/deviceActive.ts, review 19 F4): nothing is backed up until it answers;
 *  - 'up-to-date': on this device and the last push to the backup went through with nothing waiting.
 */
export type DeviceDataState = 'remote' | 'device-only' | 'backup-paused' | 'up-to-date';

export const DEVICE_DATA_COPY: Record<DeviceDataState, string> = {
  remote: "Your wallet is still loading. Payments open when it's done.",
  'device-only': "This account's change may need your device data. Keep this device until it shows Up to date.",
  'backup-paused':
    "Your online backup isn't answering, so it's paused and retrying by itself. This account's change may need your device data. Keep this device until it shows Up to date.",
  'up-to-date': "Up to date. This account's records are on this device and in your backup.",
};
/** The owner's copy, word for word (the 'device-only' state). */
export const DEVICE_DATA_NOTE = DEVICE_DATA_COPY['device-only'];
export const DEVICE_DATA_UP_TO_DATE = DEVICE_DATA_COPY['up-to-date'];

/** The state from the background's answers (STORAGE_MOVE_STATUS onDevice + the backup's last push). */
export function deviceDataState(s: {
  onDevice: boolean;
  backupConfigured: boolean;
  pendingPush: boolean;
  failures: number;
  lastPushOkAt: number;
  paused?: boolean;
}): DeviceDataState {
  if (!s.onDevice) return 'remote';
  if (s.paused) return 'backup-paused';
  if (!s.backupConfigured || s.pendingPush || s.failures > 0 || !s.lastPushOkAt) return 'device-only';
  return 'up-to-date';
}

export const LOCAL_STORE_NEEDED_CODE = 'WERR_LOCAL_STORE_NEEDED';
/**
 * The words every "payments wait" line starts with (owner, 6 Dec 2026: "this ridiculous 'move your wallet to this
 * device' nonsense MAKES NO SENSE"). The user never has to think about where records are kept: the wallet is loading,
 * nothing was sent, and they can try again. One phrase, so the pay sheets' checks (buySheetState) can't drift from it.
 */
export const STILL_LOADING = 'Your wallet is still loading';
export const LOCAL_STORE_NEEDED_MESSAGE = `${STILL_LOADING}. Nothing was sent. Try again in a minute.`;

export class LocalStoreNeededError extends Error {
  readonly code = LOCAL_STORE_NEEDED_CODE;
  readonly isError = true;
  constructor(message = LOCAL_STORE_NEEDED_MESSAGE) {
    super(message);
    this.name = LOCAL_STORE_NEEDED_CODE;
  }
}

export type EnsureLocalDeps = {
  /** The open account: its id and storage config, or null. */
  account: () => { id: string; config: StoreConfigLike } | null;
  /** A recent move for this account failed: wait for its backoff (the user's Retry clears it). */
  failedThisSession: (id: string) => boolean;
  /** A master backup is exporting accounts: never switch under it. */
  backupInFlight: () => boolean;
  /**
   * This device's store is the active one right now. The toolbox THROWS here while its storage manager is closed ("An
   * active WalletStorageProvider must be added ... makeAvailable must be called"): a switch whose reopen failed leaves
   * it so (setActive drops availability, then makeAvailable throws on a slow backup). See `ready`.
   */
  isLocalActive: () => boolean;
  /**
   * Reopen the storage manager if a failed switch left it closed (the toolbox's makeAvailable; a no-op when open).
   * F-533 / F-522 (3 and 9 Dec 2026): without it the next move threw at its first isLocalActive and reported the
   * toolbox's sentence, not the backup that failed.
   */
  ready?: () => Promise<void>;
  switchVerified: (remoteUrl: string) => Promise<SwitchResult>;
  /** The remote to read from (the background's: flag and hold-out known). Default: remoteUrlOf. */
  pickRemote?: (c: StoreConfigLike) => Promise<string | undefined>;
  /** The device's store, while active, holds nothing (the 14 Oct "empty after restore" state). */
  localIsEmpty: () => Promise<boolean>;
  /**
   * Copy the backup's records into this device's store while it stays the active one (the toolbox's syncFromReader).
   * Never changes which store is active.
   */
  pullIntoLocal: (remoteUrl: string) => Promise<void>;
  save: (config: NonNullable<StoreConfigLike>) => Promise<void>;
  /** After a failed switch (the background marks it and rebuilds the wallet on the backup if storage broke). */
  onFailed: (id: string) => Promise<void>;
  /** "Loading your wallet from backup…" status: undefined = done, null = done without the copy. */
  status?: (m: string | undefined | null) => void;
  /**
   * Instant restore (services/spendableFirst.ts), passed only while its flag is on: tried first on a device with
   * nothing from the backup yet. `used`: the device store is active and holds the snapshot, and `remotes` are added to
   * the account's backups. Not used (or a throw): the path below runs exactly as without it.
   */
  spendableFirst?: (remoteUrl: string) => Promise<{ used: true; remotes?: string[] } | { used: false }>;
  log?: (...a: unknown[]) => void;
};

export type EnsureLocalResult =
  | { ok: true; how: 'switched' | 'already-local' | 'no-remote' | 'pulled' | 'snapshot' }
  /** This device stays active; pulling the backup's records into it failed (the next open or sync tries again). */
  | { ok: true; how: 'pull-failed'; reason?: string }
  | { ok: false; how: 'failed' | 'failed-this-session' | 'busy' | 'no-account'; reason?: string };

/** Make this device's store the active one for the open account (see the header). Never throws. */
export async function ensureLocalStore(d: EnsureLocalDeps): Promise<EnsureLocalResult> {
  const log = d.log ?? (() => undefined);
  /** For the early answers only: a closed storage manager reads as "not local" (they then change nothing). */
  const localActive = () => {
    try {
      return d.isLocalActive();
    } catch {
      return false;
    }
  };
  try {
    const a = d.account();
    if (!a) return localActive() ? { ok: true, how: 'already-local' } : { ok: false, how: 'no-account' };
    const config = a.config;
    const remoteUrl = d.pickRemote ? await d.pickRemote(config) : remoteUrlOf(config);
    if (!config || !remoteUrl) return localActive() ? { ok: true, how: 'no-remote' } : { ok: false, how: 'no-account' };
    if (d.failedThisSession(a.id))
      return localActive() ? { ok: true, how: 'already-local' } : { ok: false, how: 'failed-this-session' };
    if (d.backupInFlight()) return localActive() ? { ok: true, how: 'already-local' } : { ok: false, how: 'busy' };
    // A storage manager a failed switch left closed opens again first (F-533); if it can't, that is the failure, with
    // its real reason, and the usual backoff and recovery (onFailed).
    if (d.ready) {
      try {
        await d.ready();
      } catch (e) {
        const reason = `this device's wallet storage did not open: ${e instanceof Error ? e.message : String(e)}`;
        log('[localFirst]', reason);
        d.status?.(null);
        await d.onFailed(a.id);
        return { ok: false, how: 'failed', reason };
      }
    }
    const remotes = config.remotes?.includes(remoteUrl) ? config.remotes : [...(config.remotes ?? []), remoteUrl];

    /** The instant restore, when offered: its outcome, or undefined to carry on as before. */
    const snapshot = async () => {
      if (!d.spendableFirst) return undefined;
      const r = await d.spendableFirst(remoteUrl).catch((e: unknown) => {
        log('[localFirst] instant restore did not run:', e);
        return { used: false as const };
      });
      return r.used ? r : undefined;
    };
    const plus = (list: string[], more: string[] = []) => [...list, ...more.filter((u) => !list.includes(u))];

    if (config.activeRemote || !d.isLocalActive()) {
      const snap = await snapshot();
      if (snap) {
        d.status?.(undefined);
        await d.save({ ...config, activeRemote: undefined, remotes: plus(remotes, snap.remotes), localFirst: true });
        return { ok: true, how: 'snapshot' };
      }
      log('[localFirst] the remote store is active: verifying the device copy, then switching to it');
      const r = await d.switchVerified(remoteUrl);
      d.status?.(r.ok ? undefined : null);
      if (r.ok) {
        await d.save({ ...config, activeRemote: undefined, remotes, localFirst: true });
        return { ok: true, how: 'switched' };
      }
      log('[localFirst] switch not verified; staying on the backup for now:', r.reason);
      await d.onFailed(a.id);
      return { ok: false, how: 'failed', reason: r.reason };
    }

    // Already local-active: an EMPTY device store beside a backup is the incident state ($bug, 14 Oct 2026). Pull the
    // backup's records into this device's store; it stays the active one throughout, and nothing is saved, so a slow
    // or failing backup can never put the account back on the remote (release click-through, 4 Nov 2026).
    if (!(await d.localIsEmpty())) return { ok: true, how: 'already-local' };
    const snap = await snapshot();
    if (snap) {
      d.status?.(undefined);
      const more = plus(config.remotes ?? [], snap.remotes);
      if (more.length !== (config.remotes ?? []).length) await d.save({ ...config, remotes: more });
      return { ok: true, how: 'snapshot' };
    }
    log('[localFirst] this device holds nothing; pulling the backup into it (this device stays the active store)');
    try {
      await d.pullIntoLocal(remoteUrl);
      d.status?.(undefined);
      return { ok: true, how: 'pulled' };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      log('[localFirst] could not pull the backup into this device yet; it stays the active store:', reason);
      d.status?.(null);
      return { ok: true, how: 'pull-failed', reason };
    }
  } catch (e) {
    d.status?.(null);
    log('[localFirst] could not settle the active store:', e);
    return { ok: false, how: 'failed', reason: e instanceof Error ? e.message : String(e) };
  }
}

/** How long a send waits for the copy before it is refused with the progress message. */
export const SEND_WAIT_MS = 2000;

/** Progress of the copy and coin checks, as the background last heard it. */
export type MoveProgress = { done: number; total: number; startedAt: number };

/** "Your wallet is still loading (N of M). Nothing was sent. Try again in about T minutes." (no counts: a plain line). */
export function movingMessage(p: MoveProgress | null | undefined, now = Date.now()): string {
  if (!p || p.total <= 0 || p.done <= 0) return LOCAL_STORE_NEEDED_MESSAGE;
  const left = Math.max(0, p.total - p.done);
  const perItem = (now - p.startedAt) / p.done;
  const mins = Math.max(1, Math.ceil((left * perItem) / 60_000));
  return `${STILL_LOADING} (${p.done} of ${p.total}). Nothing was sent. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
}

/**
 * How long "Retry moving this account to this device" waits before it answers (owner's phone, 5.2.61: it waited up to
 * 90 s showing "Moving…", then fell back to the Retry button with no word of why). The move carries on in the
 * background either way; the notice polls and shows "Still moving: N of M" until it ends.
 */
export const RETRY_ANSWER_MS = 2000;

/** The notice's line while a move runs: "Loading: N of M" once there are counts, else "Loading". */
export function stillMovingText(p: Pick<MoveProgress, 'done' | 'total'> | null | undefined): string {
  return p && p.total > 0 ? `Loading: ${Math.min(p.done, p.total)} of ${p.total}` : 'Loading';
}

/** What "Retry moving this account to this device" answers (STORAGE_MOVE_TO_DEVICE). */
export type RetryMoveAnswer<S> = { success: boolean; data: S; error?: string };

/**
 * The Retry answer: wait RETRY_ANSWER_MS for the move (`moveNow` joins one running or starts one, never a second),
 * then answer whatever it says. Still running: "Still moving: N of M" (the move carries on); ended without the
 * device store: its reason.
 */
export async function retryMoveAnswer<
  S extends { moving: boolean; reason: string | null; progress?: MoveProgress | null },
>(d: { moveNow: (waitMs: number) => Promise<boolean>; status: () => S }): Promise<RetryMoveAnswer<S>> {
  const ok = await d.moveNow(RETRY_ANSWER_MS);
  const status = d.status();
  // "Done" only once the move has ENDED with this device active. Mid-move the device store is active while the copy is
  // checked, and a short copy puts the backup back at the end (RB, 12 Dec 2026: "Done. You can pay now." then every
  // payment refused with "still loading"). Still running: "Still loading" (retryNote reads data.moving).
  if (ok && !status.moving) return { success: true, data: status };
  return {
    success: false,
    data: status,
    error: status.moving ? stillMovingText(status.progress) : (status.reason ?? 'not moved yet'),
  };
}

/** What one admission run settled and left (inboundSync.AdmitReport): the restore's own coin-check progress. */
export type AdmissionCounts = { admitted: number; applied: number; refused: number; retired: number; left: number };

/**
 * The counts a refused send shows (task 70 review, B2), from the move's own progress: each admission run while a move
 * runs adds what it settled (N) to what is still listed (M). Kept only while a move runs, and cleared when it ends,
 * however it ends, so a failed move never leaves old counts behind.
 */
export function moveProgressTracker(clock: () => number = Date.now) {
  let p: MoveProgress | null = null;
  let running = 0;
  return {
    async track<T>(run: () => Promise<T>): Promise<T> {
      if (running++ === 0) p = { done: 0, total: 0, startedAt: clock() };
      try {
        return await run();
      } finally {
        if (--running === 0) p = null;
      }
    },
    admission(r: AdmissionCounts | undefined | void) {
      if (!running || !p || !r) return;
      const done = p.done + r.admitted + r.applied + r.refused + r.retired;
      p = { done, total: done + r.left, startedAt: p.startedAt };
    },
    current: (): MoveProgress | null => (p ? { ...p } : null),
    message: (now = clock()) => movingMessage(p, now),
  };
}

/**
 * Get this device's store active for a payment without ever starting a second copy: join the one running, or start
 * one if none is. Waits at most `waitMs`; the copy carries on in the background either way. True once local is active.
 */
export async function joinOrStartMove(d: {
  isLocal: () => boolean;
  running: () => Promise<unknown> | null;
  start: () => Promise<unknown>;
  waitMs: number;
}): Promise<boolean> {
  if (d.isLocal()) return true;
  const p = d.running() ?? d.start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    p.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((r) => {
      timer = setTimeout(r, d.waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return d.isLocal();
}

type CreateArgs = { inputs?: unknown[]; outputs?: unknown[] } | undefined;

/** Does this createAction build a transaction (and so change)? A sendWith-only call builds nothing. */
export const buildsTransaction = (args: CreateArgs): boolean =>
  (args?.inputs?.length ?? 0) > 0 || (args?.outputs?.length ?? 0) > 0;

/**
 * How long a payment waits for the storage queue before it is refused (RB, 6 Dec 2026, web 5.2.67: "I sent the money
 * to index my token. It is still 'sending'"). The toolbox's storage locks are plain first-come-first-served queues with
 * no time limit, and the move to this device holds all of them for whole copies; a payment queued behind one waited
 * for ever. Well inside the pay sheet's own 20 s limit (mobile/payWait.ts PAY_WAIT_MS), counting the SEND_WAIT_MS hold
 * and the 5 s funding read before it.
 */
export const STORAGE_WAIT_MS = 10_000;

/**
 * Can this payment get the storage within `ms`? Looks at the storage manager's first queue (WalletStorageManager
 * `readerLocks`, wallet-toolbox-client 2.14.5: every reader, writer, sync and copy queues there first, and the front
 * entry is the one holding it) WITHOUT joining it: true once every entry queued now has left it (the payment would
 * have been reached), false if one is still there at the limit (a stalled copy). Read only: it never adds, removes or
 * wakes an entry, so it can never let go of a lock someone else holds. A manager without the queue: true.
 */
export async function waitForStorage(storage: unknown, ms: number, pollMs = 50): Promise<boolean> {
  const queue = (storage as { readerLocks?: unknown } | null)?.readerLocks;
  if (!Array.isArray(queue) || queue.length === 0) return true;
  // The last one in line now: entries leave in order (shift from the front), so once it is gone, all ahead of us are.
  const last: unknown = queue[queue.length - 1];
  const until = Date.now() + ms;
  for (;;) {
    if (!queue.includes(last)) return true;
    const left = until - Date.now();
    if (left <= 0) return false;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, left)));
  }
}

/** What the one payment hold needs (requireLocalStoreForChange, and the background's check before funding reads). */
export type PaymentHoldDeps = {
  isLocal: () => boolean;
  ensureLocal?: () => Promise<boolean>;
  /**
   * A move or restore copy is running and holds (or is about to hold) every storage lock for a whole copy, whichever
   * store is active (fullPass.ts restoreRunning). A payment never queues behind one: it waits SEND_WAIT_MS at most.
   */
  busy?: () => boolean;
  /** Can the payment get the storage queue in time (waitForStorage)? Absent: not checked. */
  storageFree?: (ms: number) => Promise<boolean>;
  /** The progress message to refuse with (default: the general one). */
  refusal?: () => string;
  log?: (m: string) => void;
  /** Test hooks: the waits (default SEND_WAIT_MS, STORAGE_WAIT_MS) and the poll step while busy. */
  busyWaitMs?: number;
  storageWaitMs?: number;
  pollMs?: number;
};

/**
 * The one check before any payment builds a transaction (RB, 6 Dec 2026: "certainly not 'forever'"). Resolves when the
 * wallet can pay now; otherwise throws LocalStoreNeededError ("Your wallet is still loading. Nothing was sent. Try
 * again in a minute.") within a few seconds, before anything is built or signed:
 *  1. the remote store is active: the device store is made active first (joining a move already running, at most
 *     SEND_WAIT_MS), else refused;
 *  2. a move or restore copy holds the storage (even with this device active: its second pull, or putting the backup
 *     back after a short copy): waited for at most SEND_WAIT_MS, else refused;
 *  3. the storage queue is still taken (by anything) after STORAGE_WAIT_MS: refused.
 */
export async function paymentHold(d: PaymentHoldDeps): Promise<void> {
  const log = d.log ?? ((m: string) => console.warn(m));
  const refuse = (why: string): never => {
    log(`[localFirst] payment refused, nothing built: ${why}`);
    throw new LocalStoreNeededError(d.refusal?.());
  };
  if (!d.isLocal()) {
    log('[localFirst] a payment would build change on the remote store: making this device active first');
    const ok = d.ensureLocal ? await d.ensureLocal().catch(() => false) : false;
    if (!ok || !d.isLocal()) refuse('the device store is not active');
  }
  if (d.busy?.()) {
    const until = Date.now() + (d.busyWaitMs ?? SEND_WAIT_MS);
    const step = d.pollMs ?? 100;
    while (d.busy() && Date.now() < until) await new Promise((r) => setTimeout(r, step));
    if (d.busy()) refuse('a move or restore copy holds the storage');
    if (!d.isLocal()) refuse('the copy ended with the remote store active');
  }
  if (d.storageFree && !(await d.storageFree(d.storageWaitMs ?? STORAGE_WAIT_MS).catch(() => true)))
    refuse('the storage queue stayed taken');
}

/**
 * Wrap wallet.createAction: a call that builds a transaction runs only once paymentHold says the wallet can pay now
 * (this device's store active, no move or restore copy holding the storage, the storage queue free in time). Every
 * payment goes through this one wrapper: the wallet's own pages, sites, tips, room and indexing payments, background
 * jobs. Returns false when there is no createAction to wrap.
 */
export function requireLocalStoreForChange(wallet: unknown, d: PaymentHoldDeps): boolean {
  const w = wallet as { createAction?: (args: CreateArgs, originator?: string) => Promise<unknown> } | null;
  if (!w || typeof w.createAction !== 'function') return false;
  const original = w.createAction.bind(w);
  w.createAction = async (args: CreateArgs, originator?: string) => {
    if (buildsTransaction(args)) await paymentHold(d);
    return original(args, originator);
  };
  return true;
}
