/**
 * Keep this device and the owner's other devices in step through the shared backup store.
 *
 * Owner, 2 Nov 2026: the Chrome extension dropped to $0.16 after the iPhone swept 0.698 BSV and three other coins into
 * fresh change outputs. Each device keeps its own wallet database and they only meet in the backup (wallet.1sat.app):
 * the phone pushed its changes there only from the boot Monitor run (at most every 5 minutes, never while the app
 * stayed open), and no device ever pulled the others' changes in by itself. "Sync Now" (push) and Troubleshooting ›
 * Repair Sync (a full reconcile) were the only ways, and the owner found neither name clear.
 *
 * Here, with this device's own store active and a backup connected:
 *   - after any change (a send, sign, receive, abort) the backup is updated ~20 s later (debounced);
 *   - when the wallet opens, and on "Sync with my other devices", the backup's changes are pulled in, then this
 *     device's are pushed;
 *   - a backup that didn't connect at open is reconnected first; failures back off (1, 2, 4 … 30 minutes).
 * A pull is the toolbox's incremental syncFromReader (only what changed since the last pull), the same call Restore from
 * backup uses; a push is updateBackups.
 */

import { PUSH_HOLD_MS, PUSH_LOOK_MS } from './aboutToPay';
import { syncErrorDetail } from './syncErrorDetail';

export type DeviceSyncResult = { ok: true; pulled: boolean; pushed: boolean } | { ok: false; error: string };

export type DeviceSyncDeps = {
  /** This device's store is active and a backup is configured (the only setup this applies to). */
  applies: () => boolean;
  /** Connect the configured backup if it isn't connected; resolves true when one is connected. */
  ensureBackup: () => Promise<boolean>;
  /**
   * Bring the backup's changes into this device's store. 'yielded': it ended after a merged page to let an own payment
   * go first (fullPass afterPage); the run pulls again from that checkpoint once the payment has finished.
   */
  pull: () => Promise<void | 'yielded'>;
  /**
   * Copy this device's changes to the backup. 'yielded': it stopped after a committed page to let an own payment go
   * first (services/pushView.ts); the run pushes again from the backup's checkpoint once the payment has finished.
   */
  push: () => Promise<void | 'yielded'>;
  /** Own payments go first (services/ownPayments.ts): a run starts, and a yielded push carries on, once `idle`. */
  yieldTo?: { idle: () => Promise<void> };
  /**
   * Somebody is about to pay (services/aboutToPay.ts): a push isn't begun now, for PUSH_HOLD_MS at most. Never asked for
   * pushNow, a payment's own save before it is sent.
   */
  aboutToPay?: () => boolean;
  /** Something was left off the last push that may go in this long (services/plansOnPage.ts planGoesIn): push again then. */
  leftFor?: () => number | undefined;
  /** A connected site is part-way through a multi-step action: don't take storage locks now. */
  busy?: () => boolean;
  log?: (...a: unknown[]) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** Tests: the clock a run is timed on (SLOW_SYNC_MS). */
  now?: () => number;
  /**
   * After every pull: it went through (all its pages, yields included), or it failed. For the balance card's "Synced
   * with your backup" line (services/balanceTruth.ts); display only, never awaited.
   */
  onPull?: (r: { ok: true } | { ok: false; error: string }) => void;
  /**
   * How saving to the backup is going, for the same line; display only, never awaited. 'waiting': something changed here
   * that no push has carried yet (told once, until a push goes through). 'ok': a push went through; `waitingSince`: a
   * change made while it ran, still to go. 'failed': a push didn't go through (or its backup couldn't be reached).
   */
  onPush?: (r: PushNews) => void;
};

export type PushNews = { at: 'waiting' } | { at: 'ok'; waitingSince?: number } | { at: 'failed' };

export const PUSH_DELAY_MS = 20_000;
/**
 * A run this long is logged with its pull and push times: it holds the storage locks a payment queues behind (owner's
 * seal, 7 Nov 2026: one createAction took ~25 s just after the app opened, when the open-time sync runs).
 */
export const SLOW_SYNC_MS = 2_000;
export const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000];
/**
 * A pull when the last good one is older than this: on a timer (PULL_TIMER_MS) while the wallet is open, so a phone app,
 * web tab or extension worker that stays open never goes hours without the other devices' changes (review of fix 5,
 * 13 Nov 2026: pulls ran only at open, on a full-pass slice, on a foreign spend, on a restore switch or by hand).
 */
export const PULL_STALE_MS = 60 * 60_000;
/** How often the open wallet asks pullIfStale(PULL_STALE_MS). */
export const PULL_TIMER_MS = 10 * 60_000;
/** A wallet page coming to the front pulls when the last good pull is older than this (the page repeats every 30 s). */
export const FOREGROUND_STALE_MS = 5 * 60_000;
/** pullIfStale starts at most one pull per this long (failures keep their own back-off). */
export const PULL_MIN_GAP_MS = 2 * 60_000;
/** A push that failed on a deadline (services/pushView.ts) is retried within this, whatever the failure count. */
export const TIMEOUT_BACKOFF_CAP_MS = 240_000;
/** The backup didn't answer in time, or is still answering an earlier request (services/pushView.ts, fullPass.ts). */
export const isBackupTimeout = (e: unknown): boolean =>
  /did not answer in time|still answering an earlier request/.test(errText(e));
/**
 * A push that waits for a transaction to move on (services/pushParents.ts: unsigned or unprocessed until it goes out,
 * or the wallet-open abandoned-task sweep fails it) is retried this soon, however many times it waited.
 */
export const WAIT_BACKOFF_MS = 60_000;
export const isPushWait = (e: unknown): boolean => /push waits for /.test(errText(e));

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The answer of a sync on a wallet that has closed. */
const CLOSED: DeviceSyncResult = { ok: false, error: 'the wallet has closed' };

export function createDeviceSync(deps: DeviceSyncDeps) {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const log = deps.log ?? (() => undefined);
  const now = deps.now ?? Date.now;
  let running: Promise<DeviceSyncResult> | null = null;
  let runningMode: 'full' | 'push' | null = null;
  /** A full sync asked for while a push runs: it starts when that push ends (review 20, L6). */
  let fullAfter: Promise<DeviceSyncResult> | null = null;
  let pushTimer: unknown = null;
  /** The wallet has closed: its stores are gone, so nothing starts, retries or is reported from here on. */
  let stopped = false;
  let failures = 0;
  let pendingPush = false;
  /** When a push last went through (ms), 0 before the first: "Up to date" needs one with nothing waiting. */
  let lastPushOkAt = 0;
  /**
   * A full sync (pull, then push) that failed or was deferred: its retry is a full sync too, never only a push (review of
   * fix 5: every retry went through schedule() as a push, so a failed pull at open was not tried again for hours).
   */
  let pendingFull = false;
  /** When a pull last went through, and when one was last tried (ms; 0 before the first). */
  let lastPullOkAt: number | undefined;
  let lastPullAttemptAt = 0;
  let lastStaleAskAt = -Infinity;
  /** pushNow calls waiting for the running run (a Store payment's backup-before-send): the pull's extras step aside. */
  let pushWaiting = 0;
  const reportPull = (r: { ok: true } | { ok: false; error: string }) => {
    try {
      deps.onPull?.(r);
    } catch {
      /* display only */
    }
  };

  /** The first change no push has carried yet, and whether one came while a push ran (ms). */
  let unsavedSince: number | undefined;
  const reportPush = (r: PushNews) => {
    try {
      deps.onPush?.(r);
    } catch {
      /* display only */
    }
  };
  const unsaved = () => {
    if (stopped || unsavedSince !== undefined || !deps.applies()) return;
    unsavedSince = now();
    reportPush({ at: 'waiting' });
  };

  const retryLater = (capMs = Infinity) => {
    const wait = Math.min(capMs, BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)]);
    schedule(wait);
    return wait;
  };

  /** Not this device's turn to sync (checked at the start and again after every wait for an own payment). */
  const notNow = (mode: 'full' | 'push' = 'push'): DeviceSyncResult | null => {
    if (stopped) return CLOSED;
    if (!deps.applies()) return { ok: true, pulled: false, pushed: false };
    if (deps.busy?.()) {
      if (mode === 'full') pendingFull = true; // deferred: tried again as a pull
      schedule(PUSH_DELAY_MS);
      return { ok: false, error: 'a site action is in progress; sync deferred' };
    }
    return null;
  };

  /** Since when a push has been held back for a payment about to be made; undefined: none has. */
  let heldSince: number | undefined;
  const holdPush = (): boolean => {
    if (!deps.aboutToPay?.()) {
      heldSince = undefined;
      return false;
    }
    heldSince ??= now();
    return Math.abs(now() - heldSince) < PUSH_HOLD_MS;
  };

  const run = async (mode: 'full' | 'push', must = false): Promise<DeviceSyncResult> => {
    const idle = () => deps.yieldTo?.idle() ?? Promise.resolve();
    /** Own payments first (services/ownPayments.ts), then the account, lock and dApp-chain checks again. */
    let pullDone = false;
    const myTurn = async () => {
      await idle();
      return notNow(mode === 'full' && !pullDone ? 'full' : 'push');
    };
    const first = notNow(mode);
    if (first) return first;
    const later = (pulled: boolean): DeviceSyncResult => {
      schedule(PUSH_LOOK_MS);
      return { ok: true, pulled, pushed: false };
    };
    if (mode === 'push' && !must && holdPush()) return later(false);
    let pulled = false;
    let carried: number | undefined;
    try {
      // An own payment running now goes first: this run takes the storage queue after it.
      const before = await myTurn();
      if (before) return before;
      if (!(await deps.ensureBackup())) throw new Error('backup storage is not connected');
      const t0 = now();
      let yields = 0;
      /**
       * A failed pull doesn't stop this run's push (review of 6737dd2c, HIGH): with retries now pulls, a pull that keeps
       * failing (an unfiled page until its 24 h limit, an unchecked page, slow mobile timeouts) would otherwise keep this
       * device's sends and change derivations off the backup for good. The push goes out; the failure is counted after it.
       */
      let pullError: unknown;
      if (mode === 'full') {
        lastPullAttemptAt = now();
        try {
          // A pull that yielded to an own payment (after a merged page) carries on here, after it, from its checkpoint.
          while ((await deps.pull()) === 'yielded') {
            yields++;
            const stop = await myTurn();
            if (stop) return stop;
          }
          pulled = true;
          pendingFull = false;
          lastPullOkAt = now();
        } catch (e) {
          if (stopped) return CLOSED;
          pullError = e;
          pendingFull = true; // the retry pulls again
        }
        pullDone = true; // tried: from here on a deferral is the push's
        reportPull(pullError === undefined ? { ok: true } : { ok: false, error: errText(pullError) });
      }
      if (mode === 'full' && pullError === undefined && holdPush()) return later(pulled);
      const t1 = now();
      pendingPush = false;
      carried = unsavedSince;
      unsavedSince = undefined; // a change from here on is not in this push
      // A push cycle is never paused (services/pushView.ts); a payment goes first before it or between backups.
      for (;;) {
        const stop = await myTurn();
        if (stop) {
          pendingPush = true;
          unsavedSince = carried ?? unsavedSince;
          return stop;
        }
        if ((await deps.push()) !== 'yielded') break;
        yields++;
      }
      const t2 = now();
      if (t2 - t0 >= SLOW_SYNC_MS)
        log(
          `[deviceSync] ${mode} took ${t2 - t0} ms (${pulled ? `pull ${t1 - t0} ms, ` : ''}push ${t2 - t1} ms${yields ? `, let own payments go first ${yields}×` : ''})`,
        );
      if (!pendingPush) lastPushOkAt = Date.now();
      heldSince = undefined;
      reportPush(unsavedSince === undefined ? { at: 'ok' } : { at: 'ok', waitingSince: unsavedSince });
      if (pullError !== undefined) {
        // The push went through; the pull is retried (as a full sync) on the back-off.
        failures++;
        const wait = retryLater(isBackupTimeout(pullError) ? TIMEOUT_BACKOFF_CAP_MS : Infinity);
        pendingPush = false; // schedule() marks one waiting; the retry is a full sync and pushes anyway
        log(
          `[deviceSync] pull failed (pushed anyway; retry in ${Math.round(wait / 60_000)} min):`,
          syncErrorDetail(pullError),
        );
        return { ok: false, error: errText(pullError) };
      }
      failures = 0;
      const wait = deps.leftFor?.();
      if (wait !== undefined && !pushTimer) schedule(wait + 1_000);
      return { ok: true, pulled, pushed: true };
    } catch (e) {
      // Closed under this run: its store went away ("must call makeAvailable"), no fault of the backup's.
      if (stopped) return CLOSED;
      // Failed before its pull was tried (backup not connected): the card's sync line keeps its last good time.
      if (mode === 'full' && !pullDone) reportPull({ ok: false, error: errText(e) });
      unsavedSince = carried ?? unsavedSince;
      reportPush({ at: 'failed' });
      failures++;
      pendingPush = true;
      if (mode === 'full' && !pulled) pendingFull = true; // the retry pulls again
      // A backup that answered too slowly (or is still answering): retry within TIMEOUT_BACKOFF_CAP_MS, never at the
      // 30-minute end of the ladder. A push that waits for a transaction to move on: within WAIT_BACKOFF_MS. A Store
      // payment's pushNow never waits for the back-off either way.
      const wait = retryLater(isPushWait(e) ? WAIT_BACKOFF_MS : isBackupTimeout(e) ? TIMEOUT_BACKOFF_CAP_MS : Infinity);
      log(`[deviceSync] ${mode} failed (retry in ${Math.round(wait / 60_000)} min):`, syncErrorDetail(e));
      return { ok: false, error: errText(e) };
    }
  };

  const start = (mode: 'full' | 'push', must = false) => {
    runningMode = mode;
    const r = run(mode, must).finally(() => {
      if (running === r) {
        running = null;
        runningMode = null;
      }
    });
    running = r;
    return r;
  };
  /**
   * One sync at a time; a request while one runs joins it. A pull asked for while only a push runs is not swallowed by
   * it (review 20, L6: the receive watcher's pull, asked because another device swept a payment, joined the debounced
   * push of the watcher's own take and pulled nothing): it waits for that push, then pulls.
   */
  const once = (mode: 'full' | 'push'): Promise<DeviceSyncResult> => {
    if (!running) return start(mode);
    if (mode === 'push' || runningMode === 'full') return running;
    // Waits until nothing but a full sync runs: a pushNow (a Store payment's backup-before-send) that started while the
    // first push ran is waited for too, never run alongside (review 20 re-check, N4).
    if (!fullAfter)
      fullAfter = (async () => {
        // Read fresh after every await (a pushNow may have started meanwhile).
        const now = () => ({ r: running as Promise<DeviceSyncResult> | null, m: runningMode as typeof runningMode });
        for (let c = now(); c.r && c.m !== 'full'; c = now()) await c.r.catch(() => undefined);
        fullAfter = null;
        return now().r ?? start('full');
      })();
    return fullAfter;
  };

  function schedule(ms: number) {
    if (stopped) return;
    pendingPush = true;
    if (pushTimer) clearTimer(pushTimer);
    pushTimer = setTimer(() => {
      pushTimer = null;
      // A failed or deferred pull is retried as a pull (full stays full); otherwise the waiting push.
      if (pendingFull) void once('full');
      else if (pendingPush) void once('push');
    }, ms);
  }

  /**
   * Push now and say whether it worked (Store payments, P0 3 Nov 2026: back up a payment's rows, which hold its change
   * derivation, BEFORE it is broadcast). The push STARTS after this call, so it carries rows written just before; a run
   * already in flight is waited for, not joined. A site mid-action is waited for a little, then it is a failure.
   */
  const pushNow = async (o: { busyWaitMs?: number[]; sleep?: (ms: number) => Promise<void> } = {}) => {
    const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    if (stopped) return CLOSED;
    if (!deps.applies()) return { ok: true, pulled: false, pushed: false } as DeviceSyncResult;
    for (const wait of o.busyWaitMs ?? [1_000, 2_000, 4_000]) {
      if (!deps.busy?.()) break;
      await sleep(wait);
    }
    if (deps.busy?.()) return { ok: false, error: 'a site action is in progress' } as DeviceSyncResult;
    pushWaiting++;
    try {
      while (running) await running.catch(() => undefined);
    } finally {
      pushWaiting--;
    }
    return start('push', true);
  };

  return {
    /** Pull the other devices' changes, then push this device's ("Sync with my other devices", wallet open). */
    syncNow: () => once('full'),
    /**
     * The rest of a pull that stopped part-way. A run still going stopped there itself (its push comes after its pull), so
     * joining it, as syncNow does, would bring nothing more: this waits for it to end, then pulls.
     */
    pullMore: async (): Promise<DeviceSyncResult> => {
      await running?.catch(() => undefined);
      return stopped ? CLOSED : once('full');
    },
    pushNow,
    /** Something changed here: update the backup shortly (debounced; the latest change resets the wait). */
    changed: () => {
      unsaved();
      if (failures === 0) schedule(PUSH_DELAY_MS);
      else pendingPush = true; // a back-off retry is already scheduled and will carry it
    },
    /** The last push left something behind that will go later: not everything is saved yet. */
    unsaved,
    /**
     * Pull (a full sync) when the last good pull is older than `maxAgeMs`: the open wallet's timer (PULL_STALE_MS every
     * PULL_TIMER_MS) and a wallet page coming to the front (FOREGROUND_STALE_MS). Paced: at most one per PULL_MIN_GAP_MS,
     * never past a failure's back-off (its retry is already a pull), never while a pull runs; a site mid-action defers it
     * (retried as a pull). Resolves null when it didn't start one.
     */
    pullIfStale: (maxAgeMs = PULL_STALE_MS): Promise<DeviceSyncResult> | null => {
      if (stopped || !deps.applies()) return null;
      const t = now();
      if (lastPullOkAt !== undefined && t - lastPullOkAt < maxAgeMs) return null;
      if (running && runningMode === 'full') return null;
      if (failures > 0 && pushTimer) return null; // the back-off's retry is a pull
      if (t - lastStaleAskAt < PULL_MIN_GAP_MS) return null;
      lastStaleAskAt = t;
      return once('full');
    },
    /**
     * A pushNow (a Store payment's backup-before-send) is waiting for the running run: work that can wait (the coin check
     * after a pull, services/pullIntegrity.ts) stops so the push starts sooner.
     */
    pushWaiting: () => pushWaiting > 0,
    /**
     * The wallet is closing: drop the waiting push or retry, and let a run already under way end quietly. The next open
     * starts with a full sync, so nothing waiting is lost.
     */
    stop: () => {
      stopped = true;
      if (pushTimer) clearTimer(pushTimer);
      pushTimer = null;
    },
    /** For tests and diagnostics. */
    state: () => ({
      failures,
      pendingPush,
      pendingFull,
      scheduled: !!pushTimer,
      running: !!running,
      lastPushOkAt,
      lastPullOkAt: lastPullOkAt ?? 0,
      lastPullAttemptAt,
    }),
  };
}

export type DeviceSync = ReturnType<typeof createDeviceSync>;

/**
 * The device-sync pull: merge the backup's changes, then only SCHEDULE the chain checks for what the merge held back.
 * Awaiting them here made a Store payment's backup-before-send (60 s) wait behind a whole admission run on the first
 * open after the release, and fail with "the backup took too long" (final review 18, F-A). Admission runs outside every
 * storage lock and retries on its own timer, the alarm and app focus, so nothing depends on it finishing in the pull.
 */
export function pullThenAdmitSoon<R>(merge: () => Promise<R>, admitSoon: () => void): () => Promise<R> {
  return async () => {
    const r = await merge();
    admitSoon();
    return r;
  };
}

type Mutating = 'createAction' | 'signAction' | 'internalizeAction' | 'abortAction' | 'relinquishOutput';
const MUTATING: Mutating[] = ['createAction', 'signAction', 'internalizeAction', 'abortAction', 'relinquishOutput'];

/** Call `changed` after every wallet call that writes to storage (whether or not it succeeded: a failure can write too). */
export function notifyOnWalletChanges(wallet: unknown, changed: () => void): boolean {
  const w = wallet as Record<Mutating, ((...a: unknown[]) => Promise<unknown>) | undefined>;
  if (!w || typeof w.createAction !== 'function') return false;
  for (const name of MUTATING) {
    const fn = w[name];
    if (typeof fn !== 'function') continue;
    const call = fn.bind(w);
    w[name] = async (...a: unknown[]) => {
      try {
        return await call(...a);
      } finally {
        changed();
      }
    };
  }
  return true;
}

export type BackupBeforeSend =
  | { ok: true; how: 'pushed' | 'remote-active' | 'no-backup' }
  | { ok: false; error: string };

/**
 * Before a Store payment is broadcast, its new rows (inputs spent, change with its BRC-29 derivation) must be in the
 * encrypted remote backup (P0, 3 Nov 2026: the 28.67 BSV change of 877d2505… existed only on one device and was lost).
 *  - this device's store active, a backup configured: push now; ok only if the push went through;
 *  - the remote store active: the rows were written there (createAction runs on it): ok;
 *  - no backup configured at all: nothing to push to: ok, logged (the same as every other payment).
 * A push that fails or takes longer than `timeoutMs` is { ok: false }: the caller must not broadcast.
 * Every other payment (and the Store payment's own broadcast after this) goes through services/changeWriteAhead.ts: a
 * push inside the broadcast step, at most 8 s, that never holds the payment back (flagged and retried instead).
 */
export async function backupBeforeSend(d: {
  deviceActive: () => boolean;
  backupConfigured: () => boolean;
  /**
   * The configured backup can't take the push in this session yet (our server held out for its one-time repair, and
   * no other backup in the session): the line to refuse with. Undefined: go on.
   */
  heldOut?: () => string | undefined;
  pushNow: () => Promise<DeviceSyncResult>;
  timeoutMs?: number;
  log?: (m: string) => void;
}): Promise<BackupBeforeSend> {
  const log = d.log ?? ((m: string) => console.warn(m));
  if (!d.deviceActive()) return { ok: true, how: 'remote-active' };
  if (!d.backupConfigured()) {
    log('[deviceSync] no backup configured: a Store payment goes out with its rows on this device only');
    return { ok: true, how: 'no-backup' };
  }
  const held = d.heldOut?.();
  if (held) {
    log('[deviceSync] Store payment waits: the backup is being rebuilt and no other backup is connected');
    return { ok: false, error: held };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DeviceSyncResult>((ok) => {
    timer = setTimeout(() => ok({ ok: false, error: 'the backup took too long' }), d.timeoutMs ?? 60_000);
  });
  try {
    const r = await Promise.race([
      d.pushNow().catch((e: unknown) => ({ ok: false as const, error: errText(e) })),
      timeout,
    ]);
    if (r.ok && r.pushed) return { ok: true, how: 'pushed' };
    const error = r.ok ? 'the backup was not updated' : r.error;
    // The one line in the background console that says why a Store payment was not sent (incident 10 Nov 2026).
    log(`[deviceSync] Store payment backup failed: ${error}`);
    return { ok: false, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
