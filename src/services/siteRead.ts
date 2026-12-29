/**
 * The one flow behind every read-only "See your …" call a connected site can make (getBalanceSummary in
 * balanceSummary.ts, getCollectiblesSummary in collectiblesSummary.ts). Each call has its own sheet line, its own grant
 * record and its own reader; the rules are the same and live here once:
 *
 * - no origin, a locked wallet or a blocked site: refused before any sheet (LOCKED never opens the unlock window);
 * - not granted: one sheet per account and site, shared by calls that arrive while it is open; Not now stands for the
 *   browser session; Allow stores the grant for that site only, for the account that was active when the sheet opened;
 * - the answer is rebuilt from its known fields only (`publicize`), so nothing else a reader returns rides out;
 * - a short cache per account and site, so a page that polls does not re-read the wallet; calls that arrive during a
 *   read share it, and the time counts from its end;
 * - a read takes time, so everything is asked again after it, before anything is kept or answered: the wallet locked, the
 *   account switched (even there and back), or the site blocked or disconnected meanwhile answers nothing.
 *
 * Pure over deps: unit-tested through balanceSummary.test.ts and collectiblesSummary.test.ts.
 */
import { sameHost } from './permissionSite';

/** Allowed while the wallet was not open, so there was nowhere to keep it: answered as LOCKED. */
export class WalletClosedError extends Error {
  constructor() {
    super('Wallet is locked');
  }
}

/** The sheet's answer: false for Not now or close; else the expiry (unix seconds) the grant should carry. */
export type SiteReadAnswer = false | { expiry?: number } | SiteReadFailure;
/** The card was never answered (it expired, or could not be shown): not a No, so nothing is remembered. */
export type SiteReadFailure = { failed: { message: string; code: string } };

export type SiteReadDeps<T> = {
  /** True when no account is open: refused, never an unlock sheet just for this. */
  locked: () => Promise<boolean>;
  /** The account active now (any stable id). A grant is only given to the account that was active when the sheet opened. */
  account: () => string;
  /** Changes whenever the wallet locks or the account is switched, so that away and back again is noticed. */
  session?: () => number;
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
  private readonly reads = new Map<string, Promise<T>>();
  private readonly forgotten = new Map<string, number>();
  private readonly gates = new Map<string, () => Promise<SiteReadFailure | null>>();
  private seq = 0;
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
      p = open()
        .then(async (answer) => (await this.gates.get(key)?.()) ?? answer)
        .finally(() => this.asks.delete(key));
      this.asks.set(key, p);
    }
    return p;
  }
  /**
   * While something else has to be allowed first (connectWith.ts): `check` answers for everybody who waits for this
   * sheet line, whichever call opened it. Returns what takes the gate away again.
   */
  gate(key: string, check: () => Promise<SiteReadFailure | null>): () => void {
    this.gates.set(key, check);
    return () => {
      if (this.gates.get(key) === check) this.gates.delete(key);
    };
  }
  fresh(key: string, now: number): T | undefined {
    const c = this.cache.get(key);
    return c && now - c.at >= 0 && now - c.at < this.cacheMs ? c.value : undefined;
  }
  put(key: string, value: T, now: number) {
    if (this.cache.size > 200) this.cache.clear();
    this.cache.set(key, { at: now, value });
  }
  /** One read per account+site at a time. With no cache every call is its own question (proveCollectible): never shared. */
  read(key: string, start: () => Promise<T>): Promise<T> {
    if (this.cacheMs <= 0) return start();
    let p = this.reads.get(key);
    if (!p) {
      const mine: Promise<T> = start().finally(() => {
        if (this.reads.get(key) === mine) this.reads.delete(key);
      });
      p = mine;
      this.reads.set(key, p);
    }
    return p;
  }
  /** Drops one answer: it was read, or finished, while the call was no longer allowed. */
  drop(key: string) {
    this.cache.delete(key);
    this.reads.delete(key);
  }
  /** Disconnect / Forget site: nothing is served from before it, nor from a read that began before it. */
  forget(origin: string) {
    const site = (k: string) => k.slice(k.lastIndexOf('\n') + 1);
    for (const k of [...this.cache.keys(), ...this.reads.keys()]) if (sameHost(site(k), origin)) this.drop(k);
    this.forgotten.delete(origin);
    this.forgotten.set(origin, ++this.seq);
    if (this.forgotten.size > 500) this.forgotten.delete(this.forgotten.keys().next().value as string);
  }
  /** A moment to compare with: was the site forgotten since? */
  mark(): number {
    return this.seq;
  }
  forgottenSince(mark: number, origin: string): boolean {
    return [...this.forgotten].some(([o, at]) => at > mark && sameHost(o, origin));
  }
}

export type SiteReadResult<T> = { success: true; data: T } | { success: false; error: string; code: string };

/**
 * The leave itself, without a read: refused before any sheet, given already, or asked for. Also behind one card that asks
 * for several things at once (connectWith.ts). Answers the account it was given for, or the refusal.
 */
export async function allowSiteRead<T>(
  origin: string,
  deps: Omit<SiteReadDeps<T>, 'read'>,
  walletName: string,
  memory: SiteReadMemory<T>,
): Promise<{ account: string; key: string } | { success: false; error: string; code: string }> {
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
  return { account, key };
}

/**
 * `finish`: what this one call answers, made from the shared value (getMail's page of letters). It may take time too, so
 * everything is asked again after it.
 */
export async function runSiteRead<T, A = T>(
  origin: string | undefined,
  deps: SiteReadDeps<T>,
  walletName: string,
  memory: SiteReadMemory<T>,
  publicize: (value: T) => T,
  finish?: (value: T) => Promise<A>,
): Promise<SiteReadResult<A>> {
  if (!origin) return { success: false, error: 'This call needs a connected app', code: 'ORIGIN' };
  try {
    const allowed = await allowSiteRead(origin, deps, walletName, memory);
    if ('success' in allowed) return allowed;
    const { account, key } = allowed;
    const mark = memory.mark();
    const session = deps.session?.();
    // What was read before a lock or a switch is not served after it.
    const kept = `${session ?? ''} ${key}`;
    const switched = { success: false as const, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' };
    /** Everything that could have changed while the wallet was being read; null when the call is still allowed. */
    const refusal = async (): Promise<{ success: false; error: string; code: string } | null> => {
      if (deps.account() !== account) return switched;
      if (await deps.locked()) return { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' };
      if (await deps.blocked(origin))
        return { success: false, error: 'This site is blocked', code: 'ERR_PERMISSION_DENIED' };
      const granted = await deps.granted(origin);
      // ...and what can be told without waiting, after the last wait.
      if (deps.account() !== account) return switched;
      if (deps.session?.() !== session)
        return (await deps.locked())
          ? { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' }
          : { success: false, error: 'The wallet was locked or changed. Ask again.', code: 'ACCOUNT_CHANGED' };
      return granted && !memory.forgottenSince(mark, origin)
        ? null
        : { success: false, error: 'The site was disconnected', code: 'ERR_PERMISSION_DENIED' };
    };
    const refused = async () => {
      const no = await refusal();
      // A read begun since a disconnect belongs to a newer call: only this call's own is dropped.
      if (no && !memory.forgottenSince(mark, origin)) memory.drop(kept);
      return no;
    };
    const clock = deps.now ?? Date.now;
    let value = memory.fresh(kept, clock());
    if (value === undefined) {
      value = await memory.read(kept, async () => publicize(await deps.read()));
      const no = await refused();
      if (no) return no;
      memory.put(kept, value, clock());
    }
    if (!finish) return { success: true, data: publicize(value) as unknown as A };
    const answer = await finish(value);
    return (await refused()) ?? { success: true, data: answer };
  } catch (e) {
    if (e instanceof WalletClosedError || (await deps.locked().catch(() => false)))
      return { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' };
    return { success: false, error: e instanceof Error ? e.message : String(e), code: 'ERROR' };
  }
}
