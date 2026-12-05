/**
 * `window.CWI.getBalanceSummary()` (vexvoid-1a, 21 Nov 2026): a connected app reads how much the person holds, and
 * nothing else. Before this an app could only list coins at the identity address, so most showed about nothing.
 *
 *   await window.CWI.getBalanceSummary() → { sats, tokens: [{ id, sym, dec, amountRaw }] }
 *
 * The first call per site shows one line, "See your balance (read-only)", on the wallet's connect sheet. It starts
 * unticked, and a site that never makes this call never gets the line. Ticking it and allowing is
 * remembered for that site only (a grant stored under its own originator, expiring like every grant, or for an hour
 * when the sheet's Remember is off), and Disconnect or Forget site removes it with the site's other grants. A blocked
 * site is refused before any sheet; a Not now stands for the browser session; one sheet is shared by calls that arrive
 * while it is open; the grant belongs to the account that was active when the sheet opened. The totals are the ones
 * the wallet card shows. The answer carries totals only: never an outpoint, an address, a key, a script, a label or
 * any history. Pure over deps: unit-tested in balanceSummary.test.ts.
 */
import { BALANCE_READ_BASKET } from './reservedBaskets';
import { SiteReadMemory, runSiteRead, type SiteReadAnswer, type SiteReadDeps, type SiteReadResult } from './siteRead';

export { BALANCE_READ_BASKET };

export const BALANCE_SUMMARY_ACTION = 'bwxBalanceSummary';
export const isBalanceSummaryAction = (type: unknown): boolean => type === BALANCE_SUMMARY_ACTION;

/** The sheet line, in the words the person reads. */
export const BALANCE_READ_LINE = 'See your balance (read-only)';
export const BALANCE_READ_DETAIL =
  'Your total balance and token amounts. Never your addresses, individual coins or history.';
/** What Connections and Settings call the grant (never the basket name it is stored under). */
export const BALANCE_READ_LABEL = 'balance (read-only)';
/** The answer is reused for this long per account and site, so a page that polls does not re-read the wallet. */
export const BALANCE_CACHE_MS = 8_000;
/** Prefix of the synthetic sheet line's request id (it rides the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const BALANCE_REQUEST_PREFIX = 'reconnect-balance-';
export const isBalanceReadRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(BALANCE_REQUEST_PREFIX);
/** Display-only protocol line the sheet request carries (no key is derived from it). */
export const BALANCE_READ_PROTOCOL_NAME = 'balance read';

export interface BalanceToken {
  id: string;
  sym: string;
  dec: number;
  /** Whole units of the token's smallest step, as a base-10 string (it can exceed 2^53). */
  amountRaw: string;
}
export interface BalanceSummary {
  sats: number;
  tokens: BalanceToken[];
}

/** What the wallet knows of one token it holds (getBsv21Balances; quarantined tokens are already left out). */
export interface HeldToken {
  id: string;
  sym?: string;
  dec?: number;
  amt?: string;
}

/**
 * Pure: the wallet card's own numbers. `sats` is the balance the card shows (accountContext.balanceSplit().total:
 * funding basket, deposits waiting, change on its way), `held` the tokens the wallet shows as the person's with the
 * amounts it shows (quarantine removed). Nothing is re-summed from rows here, so the answer cannot drift from the card.
 */
export const summarizeBalance = (sats: number, held: HeldToken[]): BalanceSummary => {
  const tokens: BalanceToken[] = [];
  for (const h of held) {
    if (!h.id) continue;
    if (typeof h.amt !== 'string' || !/^\d+$/.test(h.amt)) continue;
    const raw = BigInt(h.amt);
    if (raw <= 0n) continue;
    const dec = typeof h.dec === 'number' && Number.isInteger(h.dec) && h.dec >= 0 && h.dec <= 18 ? h.dec : 0;
    tokens.push({ id: String(h.id), sym: typeof h.sym === 'string' ? h.sym : '', dec, amountRaw: raw.toString() });
  }
  tokens.sort((a, b) => a.id.localeCompare(b.id));
  return { sats: Number.isSafeInteger(sats) && sats > 0 ? sats : 0, tokens };
};

export type BalanceSources = {
  /** The wallet card's balance (accountContext.balanceSplit().total). */
  total: () => Promise<number>;
  /** The quarantined token ids the UI mirrored into storage, or null when it never has (unknown). */
  quarantined: () => Promise<Set<string> | null>;
  /** The wallet's own token list (getBsv21Balances) minus the given quarantined ids. */
  held: (quarantined: Set<string>) => Promise<HeldToken[]>;
};

/**
 * The read behind the call: the card's sats plus the held tokens. Until the quarantine set is known the answer carries
 * no tokens at all (fail closed): an unsolicited airdrop token id is a tracking handle, so none beats unfiltered.
 */
export const readBalanceSummary = async (src: BalanceSources): Promise<BalanceSummary> => {
  const sats = await src.total();
  const quarantined = await src.quarantined();
  if (!quarantined) return summarizeBalance(sats, []);
  return summarizeBalance(sats, await src.held(quarantined));
};

/** Rebuilds the answer from its four known fields only, so nothing else a reader returns can ride out to a site. */
export const publicSummary = (s: BalanceSummary): BalanceSummary => ({
  sats: s.sats,
  tokens: s.tokens.map((t) => ({ id: t.id, sym: t.sym, dec: t.dec, amountRaw: t.amountRaw })),
});

/** The sheet's answer: false for Not now, close or timeout; else the expiry (unix seconds) the grant should carry. */
export type BalanceAnswer = SiteReadAnswer;

/** The flow's deps (services/siteRead.ts), reading the totals from the wallet's own numbers. */
export type BalanceSummaryDeps = SiteReadDeps<BalanceSummary>;

/** The state that outlives one call: the shared sheet per site and the short cache. One per background. */
export class BalanceSummaryMemory extends SiteReadMemory<BalanceSummary> {
  constructor() {
    super(BALANCE_CACHE_MS);
  }
}

export type BalanceSummaryResult = SiteReadResult<BalanceSummary>;

/** The shared read-only flow (services/siteRead.ts) with the balance's own answer shape. */
export const runBalanceSummary = (
  origin: string | undefined,
  deps: BalanceSummaryDeps,
  walletName = 'your wallet',
  memory: BalanceSummaryMemory = new BalanceSummaryMemory(),
): Promise<BalanceSummaryResult> => runSiteRead(origin, deps, walletName, memory, publicSummary);
