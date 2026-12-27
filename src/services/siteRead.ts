/**
 * The one flow behind every read-only "See your …" call a connected site can make (getBalanceSummary in
 * balanceSummary.ts, getCollectiblesSummary in collectiblesSummary.ts). Each call has its own sheet line, its own grant
 * record and its own reader; the rules are the same and live here once:
 *
 * - no origin, a locked wallet or a blocked site: refused before any sheet (LOCKED never opens the unlock window);
 * - not granted: one sheet per account and site, shared by calls that arrive while it is open; Not now stands for the
 *   browser session; Allow stores the grant for that site only, for the account that was active when the sheet opened;
 * - the answer is rebuilt from its known fields only (`publicize`), so nothing else a reader returns rides out;
 * - a short cache per account and site, so a page that polls does not re-read the wallet.
 *
 * Pure over deps: unit-tested through balanceSummary.test.ts and collectiblesSummary.test.ts.
 */
import { sameHost } from './permissionSite';

/** The sheet's answer: false for Not now or close; else the expiry (unix seconds) the grant should carry. */
export type SiteReadAnswer = false | { expiry?: number } | SiteReadFailure;
/** The card was never answered (it expired, or could not be shown): not a No, so nothing is remembered. */
export type SiteReadFailure = { failed: { message: string; code: string } };

export type SiteReadDeps<T> = {
  /** True when no account is open: refused, never an unlock sheet just for this. */
  locked: () => Promise<boolean>;
  /** The account active now (any stable id). A grant is only given to the account that was active when the sheet opened. */
  account: () => string;
  /** The site is blocked: refused before any sheet, like every other request from it. */
  blocked: (origin: string) => Promise<boolean>;
  /** Has this origin's grant (unexpired, not disconnected, stored under its own originator)? */
  granted: (origin: string) => Promise<boolean>;
  /**
   * Stores this origin's grant, expiring at `expiry` (unix seconds; absent: the usual grant length), for `account`
   * only: it must refuse (throw) when `account` is no longer the open one at the moment it writes, checked with no
   * await between the check and the store it writes to (b-Aware 922: an account switch during the last await
   * stored account A's Allow in account B).
   */
  grant: (origin: string, expiry: number | undefined, account: string) => Promise<void>;
  /** This origin was told Not now earlier in the browser session; or, with a sentence and code, left unticked. */
  denied: (origin: string) => Promise<boolean | { message: string; code: string }>;
  /** Remembers Not now for the session. */
  noteDenied: (origin: string) => Promise<void>;
  /** Shows the sheet line and resolves with the person's answer. */
  ask: (origin: string) => Promise<SiteReadAnswer>;
  /** Reads the answer from the wallet's own numbers. */
  read: () => Promise<T>;
  /** Milliseconds clock, for the cache (tests pass their own). */
  now?: () => number;
};

/** The state that outlives one call: the shared sheet per site and the short cache. One per call kind per background. */
export class SiteReadMemory<T> {
  private readonly asks: Map<string, Promise<SiteReadAnswer>>;
  private cache = new Map<string, { at: number; value: T }>();
  /** `sheets`: another memory's open sheets, for two calls behind one grant (one sheet answers both). */
  constructor(
    private readonly cacheMs: number,
    sheets?: Map<string, Promise<SiteReadAnswer>>,
  ) {
    this.asks = sheets ?? new Map();
  }
  /** The open sheets, to share with a call behind the same grant. */
  get sheets(): Map<string, Promise<SiteReadAnswer>> {
    return this.asks;
  }
  /** One sheet per account+site: calls that arrive while it is open share its answer. */
  ask(key: string, open: () => Promise<SiteReadAnswer>): Promise<SiteReadAnswer> {
    let p = this.asks.get(key);
    if (!p) {
      p = open().finally(() => this.asks.delete(key));
      this.asks.set(key, p);
    }
    return p;
  }
  fresh(key: string, now: number): T | undefined {
    const c = this.cache.get(key);
    return c && now - c.at >= 0 && now - c.at < this.cacheMs ? c.value : undefined;
  }
  put(key: string, value: T, now: number) {
    if (this.cache.size > 200) this.cache.clear();
    this.cache.set(key, { at: now, value });
  }
  /** Disconnect / Forget site: nothing is served from before it. */
  forget(origin: string) {
    for (const k of [...this.cache.keys()])
      if (sameHost(k.slice(k.lastIndexOf('\n') + 1), origin)) this.cache.delete(k);
  }
}

export type SiteReadResult<T> = { success: true; data: T } | { success: false; error: string; code: string };

export async function runSiteRead<T>(
  origin: string | undefined,
  deps: SiteReadDeps<T>,
  walletName: string,
  memory: SiteReadMemory<T>,
  publicize: (value: T) => T,
): Promise<SiteReadResult<T>> {
  if (!origin) return { success: false, error: 'This call needs a connected app', code: 'ORIGIN' };
  try {
    if (await deps.locked()) return { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' };
    if (await deps.blocked(origin))
      return { success: false, error: 'This site is blocked', code: 'ERR_PERMISSION_DENIED' };
    const account = deps.account();
    const key = `${account}\n${origin}`;
    if (!(await deps.granted(origin))) {
      const denied = await deps.denied(origin);
      if (denied)
        return denied === true
          ? { success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' }
          : { success: false, error: denied.message, code: denied.code };
      const answer = await memory.ask(key, () => deps.ask(origin));
      if (!answer) {
        await deps.noteDenied(origin);
        return { success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' };
      }
      if ('failed' in answer) return { success: false, error: answer.failed.message, code: answer.failed.code };
      // Switched account while the sheet was open: it was about the other one, so it grants nothing here.
      if (deps.account() !== account)
        return { success: false, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' };
      if (await deps.locked()) return { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' };
      // ...and again after that await: the grant is written for the account the sheet was about, or not at all.
      if (deps.account() !== account)
        return { success: false, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' };
      await deps.grant(origin, answer.expiry, account);
    }
    const now = (deps.now ?? Date.now)();
    const cached = memory.fresh(key, now);
    if (cached) return { success: true, data: publicize(cached) };
    const value = publicize(await deps.read());
    if (deps.account() !== account)
      return { success: false, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' };
    memory.put(key, value, now);
    return { success: true, data: value };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e), code: 'ERROR' };
  }
}
