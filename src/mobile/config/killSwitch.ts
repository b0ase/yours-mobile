/**
 * Kill switches (docs/MONEY-GUARD.md): pause one feature in every shipped copy of the wallet without a release.
 *
 * The owner edits `status.json` in bwalletx-site and pushes; Vercel serves it at STATUS_URL within minutes and
 * every wallet picks it up within STATUS_TTL. Shape:
 *
 *   { "paused": ["passkeyCreate", { "feature": "spending", "versions": ["5.2.39"] }] }
 *
 * A switch can only turn a feature OFF, never on, and only from the fixed list below. Recovery (unlock, show the
 * 12 words, backups, restore, including restore with a passkey) is never on the list, so no switch can stop anyone getting at their money. The pause
 * message is built in, never taken from the file, so a tampered file can't put a phishing message in the wallet.
 *
 * isPaused / assertNotPaused / guardSpending fail OPEN: unreadable → not paused. They guard EVERY payment, including
 * the ones a person taps themselves, and a person must always be able to move their money without our server (if
 * bwalletx.com is down or blocked, the wallet still pays). Payments nobody is tapping for (agents, pots, storage
 * top-ups) fail CLOSED instead: they call spendingPausedStrict / isPausedOrUnknown, which refuse while the status is
 * 'unknown' (pauseState).
 */
export const STATUS_URL = 'https://bwalletx.com/status.json';
export const STATUS_TTL = 10 * 60_000;
/**
 * A read that failed is kept this long, not STATUS_TTL: spending refuses while the status is unknown, so one failed
 * read (offline for a moment) must not stop payments for ten minutes. Short enough to retry soon, long enough that
 * every payment while offline doesn't wait out its own fetch.
 */
export const UNREAD_RETRY_MS = 30_000;
const FETCH_TIMEOUT = 3000;

export const KILL_FEATURES = ['spending', 'passkeyCreate'] as const;
export type KillFeature = (typeof KILL_FEATURES)[number];

export const PAUSED_MESSAGE = 'Paused for a fix. Your money is safe. Please try again soon.';
/** The spending status could not be read: nothing was paid. Built in, like PAUSED_MESSAGE. */
export const STATUS_UNKNOWN_MESSAGE =
  "Couldn't check that payments are running, so nothing was paid. Your money is safe. Check your connection and try again.";

/**
 * Features whose plain checks (isPaused / assertNotPaused) refuse while the status is unknown. Empty on purpose:
 * see the header. Unattended payments use spendingPausedStrict / isPausedOrUnknown instead.
 */
const FAIL_CLOSED: readonly KillFeature[] = [];

/** 'unknown': the status file could not be read and there is no fresh copy that was read. */
export type PauseState = 'paused' | 'running' | 'unknown';

export class FeaturePausedError extends Error {
  /** `unknown`: refused because the status could not be read, not because the feature is paused. */
  constructor(
    readonly feature: KillFeature,
    readonly unknown = false,
  ) {
    super(unknown ? STATUS_UNKNOWN_MESSAGE : PAUSED_MESSAGE);
    this.name = 'FeaturePausedError';
  }
}

const isFeature = (v: unknown): v is KillFeature => KILL_FEATURES.includes(v as KillFeature);

/** The running version (extension manifest; the phone builds shim chrome.runtime). Unknown → null. */
export const appVersion = (): string | null => {
  try {
    return typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : null;
  } catch {
    return null;
  }
};

/** Which features the file pauses for this version. An entry with `versions` applies only to those versions. */
export const parseStatus = (raw: unknown, version: string | null): Set<KillFeature> => {
  const out = new Set<KillFeature>();
  const list = (raw as { paused?: unknown } | null)?.paused;
  if (!Array.isArray(list)) return out;
  for (const e of list) {
    if (isFeature(e)) out.add(e);
    else if (e && typeof e === 'object' && isFeature((e as { feature?: unknown }).feature)) {
      const versions = (e as { versions?: unknown }).versions;
      // An unknown version is treated as matching: pausing too much is safer than too little.
      if (!Array.isArray(versions) || !version || versions.includes(version))
        out.add((e as { feature: KillFeature }).feature);
    }
  }
  return out;
};

let cache: { at: number; paused: Set<KillFeature>; read: boolean } | null = null;
/** Bumped by resetKillSwitchCache, so a status read begun before a reset never writes its answer after it. */
let generation = 0;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Status = { paused: Set<KillFeature>; read: boolean };
let inflight: Promise<Status> | null = null;

/** The status and whether it was read, from a fresh in-memory copy or the network. Never throws. */
const readStatus = async (f: Fetch = (u, i) => fetch(u, i), now = Date.now()): Promise<Status> => {
  // A good copy is fresh for STATUS_TTL; a failed read only for UNREAD_RETRY_MS, then the file is asked again.
  if (cache && now - cache.at < (cache.read ? STATUS_TTL : UNREAD_RETRY_MS))
    return { paused: cache.paused, read: cache.read };
  if (inflight) return inflight;
  const gen = generation;
  inflight = (async () => {
    let paused = new Set<KillFeature>();
    let read = false;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT);
      const r = await f(STATUS_URL, { cache: 'no-store', signal: ctl.signal }).finally(() => clearTimeout(t));
      if (r.ok) {
        paused = parseStatus(await r.json(), appVersion());
        read = true;
      }
    } catch {
      /* not read: pauseState says 'unknown' */
    }
    // A read begun before resetKillSwitchCache never writes its answer afterwards (see `generation`).
    if (gen === generation) {
      cache = { at: now, paused, read };
      inflight = null;
    }
    return { paused, read };
  })();
  return inflight;
};

/** Paused features, from a fresh in-memory copy or the network. Never throws. Unreadable → empty (fails open). */
export const getPaused = async (f?: Fetch, now?: number): Promise<Set<KillFeature>> =>
  (await readStatus(f, now)).paused;

/** Paused, running, or 'unknown' when the status could not be read (and no fresh copy that was read). Never throws. */
export const pauseState = async (feature: KillFeature, f?: Fetch, now?: number): Promise<PauseState> => {
  const { paused, read } = await readStatus(f, now);
  return paused.has(feature) ? 'paused' : read ? 'running' : 'unknown';
};

/**
 * Fail CLOSED: paused, or the status file could not be read. For payments nobody is tapping for: agents
 * (spendingPausedStrict), pots, automatic storage top-ups (services/storagePaymentGuard.ts).
 */
export const isPausedOrUnknown = async (feature: KillFeature, f?: Fetch, now?: number): Promise<boolean> =>
  (await pauseState(feature, f, now)) !== 'running';

/** The `spending` switch, failing closed: true when spending is paused OR its status could not be read. */
export const spendingPausedStrict = (f?: Fetch, now?: number): Promise<boolean> =>
  isPausedOrUnknown('spending', f, now);

/** Paused? Fails open (unknown → false) for every feature in FAIL_CLOSED's absence: see the header. */
export const isPaused = async (feature: KillFeature, f?: Fetch, now?: number): Promise<boolean> => {
  const state = await pauseState(feature, f, now);
  return state === 'paused' || (state === 'unknown' && FAIL_CLOSED.includes(feature));
};

/**
 * Throws FeaturePausedError when `feature` is paused (and, for a feature in FAIL_CLOSED, when its status could not
 * be read: the error then says so, with `unknown` set). Fails open today: a person's own payment never waits on us.
 */
export const assertNotPaused = async (feature: KillFeature, f?: Fetch, now?: number): Promise<void> => {
  const state = await pauseState(feature, f, now);
  if (state === 'paused') throw new FeaturePausedError(feature);
  if (state === 'unknown' && FAIL_CLOSED.includes(feature)) throw new FeaturePausedError(feature, true);
};

/**
 * Wrap the wallet so createAction and signAction refuse while `spending` is paused. This is the one door every
 * payment goes through (our screens, dApps and background jobs alike). Reads, receiving and unlock are untouched.
 */
export function guardSpending<T extends object>(
  wallet: T,
  check: () => Promise<void> = () => assertNotPaused('spending'),
): T {
  const w = wallet as Record<string, unknown>;
  for (const method of ['createAction', 'signAction'] as const) {
    const original = w[method];
    if (typeof original !== 'function') continue;
    w[method] = async (...args: unknown[]) => {
      await check();
      return (original as (...a: unknown[]) => Promise<unknown>).apply(wallet, args);
    };
  }
  // A signature over a tx digest (hashToDirectlySign) is how escrow, memepool, launchpad and bTrust sign their own
  // transactions outside createAction: while spending is paused those signatures are refused too (b-Aware 25 Oct).
  const sign = w.createSignature;
  if (typeof sign === 'function')
    w.createSignature = async (...args: unknown[]) => {
      if ((args[0] as { hashToDirectlySign?: unknown } | undefined)?.hashToDirectlySign !== undefined) await check();
      return (sign as (...a: unknown[]) => Promise<unknown>).apply(wallet, args);
    };
  return wallet;
}

/** Test hook. */
export const resetKillSwitchCache = () => {
  generation++;
  cache = null;
  inflight = null;
};
