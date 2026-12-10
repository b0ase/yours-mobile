/**
 * Pre-approval deadlines: a site's connect or createAction gets a sheet, or a clear error, within seconds.
 *
 * Before any approval sheet, the background waits on the wallet (startup, an unlock or account switch in flight)
 * and, for createAction, on funding preparation (deposit sweep, crediting arriving money). None of those had a time
 * limit, so a stuck step left the site's promise hanging with nothing on screen (follow-up to PR #355).
 *
 * Now:
 * - Waiting for the wallet to settle is capped at WALLET_SETTLE_MS (8 s) -> ERR_WALLET_NOT_READY (503), or at
 *   WALLET_INIT_CAP_MS (30 s) while a wallet open is actually running (an unlock just typed, an account switch). The clock starts
 *   only once the background is warm: it is handling the request, and its startup read (the warm-up) has answered.
 *   A cold-waking MV3 service worker is not charged for its own wake; the warm-up itself is capped at WARM_UP_CAP_MS.
 * - A locked wallet shows the unlock UI at once (ensureWallet does that); the person then has PROMPT_EXPIRY_MS-like
 *   UNLOCK_WAIT_MS to unlock -> ERR_WALLET_LOCKED_TIMEOUT (408). Typing a password is not held to 5 s.
 * - Funding preparation is capped at STEP_TIMEOUT_MS -> ERR_FUNDING_TIMEOUT (504).
 *
 * Every deadline here runs strictly before approval, building or signing. A timeout only stops the site's call
 * waiting: it aborts nothing, and the step it stopped waiting for (an unlock, a deposit sweep the wallet already
 * broadcast) is left to finish on its own. noSend / unsent release logic is elsewhere and untouched.
 */
import { APP_NAME } from '../mobile/storeBuild';

export const STEP_TIMEOUT_MS = 5000;
/** Wallet-settle deadline, counted from the moment the background is warm (not from the site's call). */
export const WALLET_SETTLE_MS = 8000;
/** Upper bound on the warm-up itself, so a worker that never finishes starting still answers. */
export const WARM_UP_CAP_MS = 30_000;
export const UNLOCK_WAIT_MS = 60_000;
/**
 * A wallet open that is RUNNING (the person just unlocked, an account switch, a cold web wallet) is progress, not a
 * stall: it may take up to this long, counted from the settle clock, before ERR_WALLET_NOT_READY. Before 10 Dec 2026
 * it was held to the 8 s settle limit, and a slow open right after an unlock failed bit-sign seals with "still starting up".
 */
export const WALLET_INIT_CAP_MS = 30_000;
const INIT_POLL_MS = 1000;

export type CodedError = Error & { code: string; status: number };

export const WALLET_NOT_READY_CODE = 'ERR_WALLET_NOT_READY';
export const WALLET_NOT_READY_MESSAGE = `${APP_NAME} is still starting up and could not take this request yet. Nothing was paid; try again in a moment.`;
export const WALLET_LOCKED_TIMEOUT_CODE = 'ERR_WALLET_LOCKED_TIMEOUT';
export const WALLET_LOCKED_TIMEOUT_MESSAGE = `${APP_NAME} is locked and was not unlocked in time. Nothing was paid; unlock ${APP_NAME}, then try again.`;
export const FUNDING_TIMEOUT_CODE = 'ERR_FUNDING_TIMEOUT';
export const FUNDING_TIMEOUT_MESSAGE = `${APP_NAME} took too long to get your balance ready for this payment. Nothing was paid; try again.`;

const coded = (message: string, code: string, status: number): CodedError =>
  Object.assign(new Error(message), { code, status });

export const walletNotReadyError = () => coded(WALLET_NOT_READY_MESSAGE, WALLET_NOT_READY_CODE, 503);
export const walletLockedTimeoutError = () => coded(WALLET_LOCKED_TIMEOUT_MESSAGE, WALLET_LOCKED_TIMEOUT_CODE, 408);
export const fundingTimeoutError = () => coded(FUNDING_TIMEOUT_MESSAGE, FUNDING_TIMEOUT_CODE, 504);

/** [message, code, status] rows so a `{success:false, error}` reply can carry the code (promptWatchdog.ts). */
export const PRE_APPROVAL_CODED: [string, string, number][] = [
  [WALLET_NOT_READY_MESSAGE, WALLET_NOT_READY_CODE, 503],
  [WALLET_LOCKED_TIMEOUT_MESSAGE, WALLET_LOCKED_TIMEOUT_CODE, 408],
  [FUNDING_TIMEOUT_MESSAGE, FUNDING_TIMEOUT_CODE, 504],
];

export interface Timers {
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const setT = (t: Timers, fn: () => void, ms: number) => (t.setTimer ?? ((f, m) => setTimeout(f, m)))(fn, ms);
const clearT = (t: Timers, h: unknown) =>
  (t.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(h);

/**
 * Wait for `work` at most `ms`, else reject with `onTimeout()`. The work itself is not cancelled; a late result or
 * rejection is ignored (never unhandled).
 */
export function withStepTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => Error, timers: Timers = {}) {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const h = setT(
      timers,
      () => {
        if (done) return;
        done = true;
        reject(onTimeout());
      },
      ms,
    );
    work.then(
      (v) => {
        if (done) return;
        done = true;
        clearT(timers, h);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        clearT(timers, h);
        reject(e);
      },
    );
  });
}

export interface WalletWaitDeps<W> extends Timers {
  /** The wallet, if it is open right now (no waiting). */
  ready: () => W | undefined;
  /** ensureWallet(): resolves when the wallet is open; shows the unlock UI itself when the wallet is locked. */
  open: () => Promise<W>;
  /** True while the unlock UI is up and waiting for the person (pendingWalletWaiters is non-empty). */
  awaitingUnlock: () => boolean;
  /**
   * True while the wallet setup window (Create / Restore) is up because no wallet exists yet. Setting up takes longer
   * than typing a password, so the unlock deadline does not apply: the setup wait has its own (services/walletSetupWait.ts).
   */
  awaitingSetup?: () => boolean;
  /** True while a wallet open is running (initializeWallet or an account switch): waited on up to initCapMs. */
  initializing?: () => boolean;
  initCapMs?: number;
  /** Cheap warm-up (the background's startup read). The settle clock starts once it settles. */
  warmUp?: () => Promise<unknown>;
  warmUpCapMs?: number;
  stepMs?: number;
  unlockMs?: number;
}

/**
 * The wallet for a site's request, with deadlines: open now -> at once; settling -> up to stepMs; locked -> the
 * unlock UI is already showing, and the person has up to unlockMs in all.
 */
export function walletWithDeadline<W>(deps: WalletWaitDeps<W>): Promise<W> {
  const now = deps.ready();
  if (now) return Promise.resolve(now);
  const stepMs = deps.stepMs ?? WALLET_SETTLE_MS;
  const unlockMs = deps.unlockMs ?? UNLOCK_WAIT_MS;
  const initCapMs = deps.initCapMs ?? WALLET_INIT_CAP_MS;
  const opening = deps.open();
  return new Promise<W>((resolve, reject) => {
    let done = false;
    let h: unknown;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearT(deps, h);
      fn();
    };
    opening.then(
      (w) => finish(() => resolve(w)),
      (e) => finish(() => reject(e)),
    );
    const onSettleTimeout = (waited: number) => {
      if (done) return;
      if (deps.awaitingSetup?.()) return; // the setup wait rejects on its own deadline, close or timeout
      if (deps.awaitingUnlock()) {
        // The unlock UI is up: give the person the rest of the unlock window.
        h = setT(deps, () => finish(() => reject(walletLockedTimeoutError())), Math.max(0, unlockMs - waited));
        return;
      }
      // An open still running is progress: keep waiting (checking each second) up to initCapMs.
      if (deps.initializing?.() && waited < initCapMs) {
        h = setT(deps, () => onSettleTimeout(waited + INIT_POLL_MS), INIT_POLL_MS);
        return;
      }
      finish(() => reject(walletNotReadyError()));
    };
    const startSettleClock = () => {
      if (done) return;
      clearT(deps, h);
      h = setT(deps, () => onSettleTimeout(stepMs), stepMs);
    };
    if (!deps.warmUp) return startSettleClock();
    // Warming up: only the cap runs; the settle clock starts when the warm-up answers (either way).
    h = setT(deps, () => finish(() => reject(walletNotReadyError())), deps.warmUpCapMs ?? WARM_UP_CAP_MS);
    deps.warmUp().then(startSettleClock, startSettleClock);
  });
}

/**
 * One funding preparation at a time per key (the account): a site's Retry after ERR_FUNDING_TIMEOUT waits on the run
 * already going instead of starting a second sweep. A different key (account switched) starts its own run.
 */
export class SingleFlight<T> {
  private running: { key: unknown; p: Promise<T> } | null = null;
  run(key: unknown, fn: () => Promise<T>): Promise<T> {
    if (this.running && this.running.key === key) return this.running.p;
    const p: Promise<T> = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.running?.p === p) this.running = null;
      });
    this.running = { key, p };
    return p;
  }
  get busy(): boolean {
    return this.running !== null;
  }
}
