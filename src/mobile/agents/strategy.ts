/**
 * Strategies (docs/SMART-WALLET-SPEC.md §3). A strategy is a JSON file loaded into an agent account:
 *   - goals: plain language the AI reads;
 *   - rules: exact limits the wallet checks before b or a paired computer buys or sends (the AI can never widen them).
 *     stop.downPct isn't enforced yet: nothing supplies the account value it needs (describeRules.ts inactiveRuleNotices).
 *     Minting from a paired computer and keys exported to a computer are outside these checks;
 *   - spec + version/changelog: what gets published when it is sold (§7.2).
 * One strategy per account. It runs "paper" (live prices, pretend money, nothing signed) or "live".
 * Pure helpers + localStorage, like agentAccounts.ts; nothing here signs.
 */
import { canonicalJson, cleanDeep, cleanLine, cleanText, cut } from './strategyText';
import { PNEE_TOKEN_ID } from '../notes/pnee';
import { MNEE_TOKEN_ID } from '../wallet/holdersRoom';
import {
  appendAgentLog,
  getAgentLog,
  getStrategyLedger,
  spendAllowed,
  getAgentAccount,
  allAgentsStopped,
  ledgerSpentToday,
  resetStrategyLedger,
  clearStrategyLedger,
  strategyLedgerSpent,
  type AgentLogEntry,
} from './agentAccounts';

export const STRATEGY_FORMAT = 'bwalletx.strategy/1';

export type StrategyAction = 'buy' | 'sell' | 'send' | 'list';
const ACTIONS: StrategyAction[] = ['buy', 'sell', 'send', 'list'];

export type StrategyRules = {
  /**
   * BSV-21 ids (`<txid>_<vout>`) the agent may touch, or "BSV" for sends. Required: a strategy never means "any token".
   * A file may name a token by ticker only when the wallet pins that ticker itself (pinToken); parseStrategy stores the id.
   */
  tokens: string[];
  /** Which kinds of action are allowed. */
  actions: StrategyAction[];
  /** Buy only when the token's price (USD per token) is at or below this. */
  buyBelowUsd?: number;
  /** Sell or list only at or above this price (USD per token). */
  sellAboveUsd?: number;
  /** Most one action may spend, in USD. Required. */
  maxPerTradeUsd: number;
  /** Most per UTC day, in USD (on top of the account's own daily cap). */
  maxPerDayUsd?: number;
  /** Most in total while this strategy is loaded, in USD. */
  maxTotalUsd?: number;
  /** Sends only to these addresses / paymails. Required when "send" is allowed. */
  sendTo?: string[];
  /** Stop conditions: once met, every action is refused until the strategy is reloaded. downPct is not enforced yet. */
  stop?: { holdTokens?: number; downPct?: number };
};

export type StrategySpec = {
  trades?: string;
  risk?: 'Low' | 'Medium' | 'High' | 'Experimental';
  spends?: string;
  often?: string;
  stops?: string;
  needs?: string;
};

export type Strategy = {
  format: typeof STRATEGY_FORMAT;
  name: string;
  version: string;
  goals: string;
  rules: StrategyRules;
  spec?: StrategySpec;
  changelog?: { version: string; note: string }[];
};

export type Parsed = { ok: true; strategy: Strategy } | { ok: false; errors: string[] };

const TOKEN_ID = /^[0-9a-f]{64}_\d{1,6}$/;
/** A BSV-21 token id, normalised (lowercase, "txid.vout" accepted), or null. */
export const tokenIdOf = (t: string): string | null => {
  const id = t.trim().toLowerCase().replace('.', '_');
  return TOKEN_ID.test(id) ? id : null;
};
/** Native BSV, what a send moves. Not a BSV-21 token, so nobody can deploy another one. */
const NATIVE = 'BSV';
const isNative = (t: string) => t.replace(/^\$/, '').toUpperCase() === NATIVE;
/**
 * Tickers the wallet pins to one id itself (compiled in, never looked up). BSV-21 tickers aren't unique: anyone can
 * deploy another "VEX", so every other token must be named by its id (b-Aware 523).
 */
const PINNED_TICKERS = new Map<string, string>([
  ['PNEE', PNEE_TOKEN_ID],
  ['MNEE', MNEE_TOKEN_ID],
]);
/** A rules.tokens entry as stored: its token id, or "BSV". Null for a ticker the wallet can't pin, which is refused. */
export const pinToken = (t: string): string | null =>
  isNative(t) ? NATIVE : (tokenIdOf(t) ?? tokenIdOf(PINNED_TICKERS.get(t.replace(/^\$/, '').toUpperCase()) ?? ''));
/** Entries of stored rules that aren't pinned: tickers saved before b-Aware 523. Such a strategy refuses everything. */
export const unpinnedTokens = (rules: StrategyRules) => rules.tokens.filter((t) => !isNative(t) && !tokenIdOf(t));

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const strs = (v: unknown, max = 50) =>
  Array.isArray(v)
    ? [
        ...new Set(
          v
            .filter((x) => typeof x === 'string')
            .map((x) => cleanLine(x))
            .filter(Boolean),
        ),
      ].slice(0, max)
    : [];

/**
 * Validate a strategy file (text or object). Unknown fields are dropped, so a loaded strategy only holds what the wallet
 * understands. Every string is cleaned (strategyText.ts): no hidden characters reach the sheet or b's prompt.
 */
export const parseStrategy = (input: string | unknown): Parsed => {
  let o: Record<string, unknown>;
  try {
    o = (typeof input === 'string' ? JSON.parse(input) : input) as Record<string, unknown>;
  } catch {
    return { ok: false, errors: ['Not valid JSON'] };
  }
  if (!o || typeof o !== 'object') return { ok: false, errors: ['Not a strategy file'] };
  const errors: string[] = [];
  if (o.format !== STRATEGY_FORMAT) errors.push(`format must be "${STRATEGY_FORMAT}"`);
  const name = typeof o.name === 'string' ? cut(cleanLine(o.name), 60) : '';
  if (!name) errors.push('name is required');
  const version = typeof o.version === 'string' ? cut(cleanLine(o.version), 20) : '';
  if (!version) errors.push('version is required (e.g. "1.0")');
  const goals = typeof o.goals === 'string' ? cut(cleanText(o.goals), 4000) : '';
  if (!goals) errors.push('goals are required');
  const r = (o.rules ?? {}) as Record<string, unknown>;
  const named = strs(r.tokens);
  if (!named.length) errors.push('rules.tokens must list at least one token');
  for (const t of named)
    if (!pinToken(t))
      errors.push(
        `rules.tokens: "${t}" is only a ticker, and anyone can make another token with the same ticker. Use its token id (txid_vout) instead`,
      );
  const tokens = [...new Set(named.map(pinToken).filter((t): t is string => !!t))];
  const actions = strs(r.actions).filter((a): a is StrategyAction => ACTIONS.includes(a as StrategyAction));
  if (!actions.length) errors.push(`rules.actions must include one of: ${ACTIONS.join(', ')}`);
  if (!num(r.maxPerTradeUsd)) errors.push('rules.maxPerTradeUsd must be a positive number');
  for (const k of ['buyBelowUsd', 'sellAboveUsd', 'maxPerDayUsd', 'maxTotalUsd'] as const)
    if (r[k] !== undefined && !num(r[k])) errors.push(`rules.${k} must be a positive number`);
  const sendTo = strs(r.sendTo);
  if (actions.includes('send') && !sendTo.length)
    errors.push('rules.sendTo must list who it may send to when "send" is allowed');
  const s = (r.stop ?? {}) as Record<string, unknown>;
  if (s.holdTokens !== undefined && !num(s.holdTokens)) errors.push('rules.stop.holdTokens must be a positive number');
  if (s.downPct !== undefined && !(num(s.downPct) && (s.downPct as number) < 100))
    errors.push('rules.stop.downPct must be between 0 and 100');
  if (errors.length) return { ok: false, errors };

  const opt = (k: string) => (num(r[k]) ? (r[k] as number) : undefined);
  const stop = {
    holdTokens: num(s.holdTokens) ? (s.holdTokens as number) : undefined,
    downPct: num(s.downPct) ? (s.downPct as number) : undefined,
  };
  const rules: StrategyRules = {
    tokens,
    actions,
    maxPerTradeUsd: r.maxPerTradeUsd as number,
    ...(opt('buyBelowUsd') !== undefined && { buyBelowUsd: opt('buyBelowUsd') }),
    ...(opt('sellAboveUsd') !== undefined && { sellAboveUsd: opt('sellAboveUsd') }),
    ...(opt('maxPerDayUsd') !== undefined && { maxPerDayUsd: opt('maxPerDayUsd') }),
    ...(opt('maxTotalUsd') !== undefined && { maxTotalUsd: opt('maxTotalUsd') }),
    ...(sendTo.length && { sendTo }),
    ...((stop.holdTokens || stop.downPct) && { stop }),
  };
  const sp = (o.spec ?? {}) as Record<string, unknown>;
  const spec: StrategySpec = {};
  for (const k of ['trades', 'spends', 'often', 'stops', 'needs'] as const)
    if (typeof sp[k] === 'string') spec[k] = cut(cleanLine(sp[k] as string), 200);
  if (['Low', 'Medium', 'High', 'Experimental'].includes(sp.risk as string))
    spec.risk = sp.risk as StrategySpec['risk'];
  const changelog = Array.isArray(o.changelog)
    ? (o.changelog as { version?: unknown; note?: unknown }[])
        .filter((c) => typeof c?.version === 'string' && typeof c?.note === 'string')
        .slice(0, 50)
        .map((c) => ({
          version: cut(cleanLine(c.version as string), 20),
          note: cut(cleanLine(c.note as string), 200),
        }))
    : undefined;
  return {
    ok: true,
    strategy: { format: STRATEGY_FORMAT, name, version, goals, rules, spec, ...(changelog?.length && { changelog }) },
  };
};

/** A request from an agent, checked before anything is signed. */
export type ActionRequest = {
  kind: StrategyAction;
  token: string;
  /** The token's ticker, when `token` is an id. Shown in messages only: it never matches a rule (b-Aware 523). */
  ticker?: string;
  /** Dollars this action spends (buy: cost; send: value sent; sell/list: 0). */
  usd: number;
  /** Current price, USD per token (buy / sell / list). */
  priceUsd?: number;
  /** Tokens bought, sold, sent or listed. */
  amount?: number;
  /** Recipient for send. */
  to?: string;
};

/** What the rules need to know about the account right now. */
export type RuleState = {
  spentTodayUsd: number;
  spentTotalUsd: number;
  /** Tokens of the strategy's coins held now (for stop.holdTokens). */
  holding?: number;
  /** Account value now vs when the strategy was loaded, USD (for stop.downPct). */
  valueUsd?: number;
  startValueUsd?: number;
};

export type RuleCheck = { ok: true } | { ok: false; reason: string; rule: string };

/** Is the strategy's stop condition met? */
export const stopMet = (rules: StrategyRules, st: RuleState): string | null => {
  if (rules.stop?.holdTokens && (st.holding ?? 0) >= rules.stop.holdTokens)
    return `holds ${rules.stop.holdTokens} tokens`;
  if (rules.stop?.downPct && st.startValueUsd && st.valueUsd !== undefined && st.startValueUsd > 0) {
    const down = ((st.startValueUsd - st.valueUsd) / st.startValueUsd) * 100;
    if (down >= rules.stop.downPct) return `down ${rules.stop.downPct}%`;
  }
  return null;
};

/** The strategy half of the gate: is this action inside the rules? Pure, so it is unit-tested. */
export const checkRules = (rules: StrategyRules, a: ActionRequest, st: RuleState): RuleCheck => {
  const no = (rule: string, reason: string): RuleCheck => ({ ok: false, rule, reason });
  // Fail closed for a strategy stored before tokens were pinned by id: its tickers must never match a namesake.
  const loose = unpinnedTokens(rules);
  if (loose.length)
    return no(
      'tokens',
      `This strategy names ${loose.map((t) => `"${t}"`).join(', ')} by ticker only, and anyone can make a token with the same ticker. It needs re-approving: load it again with each token's id`,
    );
  const stopped = stopMet(rules, st);
  if (stopped) return no('stop', `Strategy finished: ${stopped}`);
  if (!rules.actions.includes(a.kind)) return no('actions', `"${a.kind}" isn't allowed by this strategy`);
  // By id only: a ticker, the request's or the rule's, never decides which token this is.
  const want = isNative(a.token) && a.kind === 'send' ? NATIVE : tokenIdOf(a.token);
  if (!want || !rules.tokens.some((t) => (isNative(t) ? NATIVE : tokenIdOf(t)) === want))
    return no('tokens', `${a.ticker ? `$${a.ticker} (${a.token})` : a.token} isn't one of this strategy's tokens`);
  if (!(a.usd >= 0) || !Number.isFinite(a.usd)) return no('maxPerTradeUsd', 'Invalid amount');
  if (a.usd > rules.maxPerTradeUsd + 1e-9)
    return no('maxPerTradeUsd', `$${a.usd.toFixed(2)} is over the $${rules.maxPerTradeUsd} per-trade limit`);
  if (rules.maxPerDayUsd !== undefined && st.spentTodayUsd + a.usd > rules.maxPerDayUsd + 1e-9)
    return no('maxPerDayUsd', `Over the strategy's $${rules.maxPerDayUsd}/day limit`);
  if (rules.maxTotalUsd !== undefined && st.spentTotalUsd + a.usd > rules.maxTotalUsd + 1e-9)
    return no('maxTotalUsd', `Over the strategy's $${rules.maxTotalUsd} total limit`);
  if (a.kind === 'buy' && rules.buyBelowUsd !== undefined) {
    if (a.priceUsd === undefined) return no('buyBelowUsd', 'No price to check against');
    if (a.priceUsd > rules.buyBelowUsd + 1e-12)
      return no('buyBelowUsd', `Price $${a.priceUsd} is above the $${rules.buyBelowUsd} buy limit`);
  }
  if ((a.kind === 'sell' || a.kind === 'list') && rules.sellAboveUsd !== undefined) {
    if (a.priceUsd === undefined) return no('sellAboveUsd', 'No price to check against');
    if (a.priceUsd + 1e-12 < rules.sellAboveUsd)
      return no('sellAboveUsd', `Price $${a.priceUsd} is below the $${rules.sellAboveUsd} sell limit`);
  }
  if (a.kind === 'send' && !(a.to && (rules.sendTo ?? []).some((t) => t.toLowerCase() === a.to!.toLowerCase())))
    return no('sendTo', `${a.to || 'That recipient'} isn't on this strategy's send list`);
  return { ok: true };
};

// ---- Loaded strategy per account -------------------------------------------------------------

export type Loaded = {
  strategy: Strategy;
  mode: 'paper' | 'live';
  loadedAt: number;
  /** Account value when loaded, for stop.downPct. */
  startValueUsd?: number;
  /** Who put this strategy here. Missing = the owner, on this phone (strategies loaded before provenance existed). */
  source?: Provenance;
};

/**
 * Where a strategy came from: the owner on the phone, or a paired computer. `computer` is the pairing's name (the agent
 * account the owner paired it to), never a host the computer reports: a CLI pairing's origin is always
 * cli.bwalletx.com, which would read as official.
 */
export type Provenance = { by: 'owner' } | { by: 'computer'; computer: string; session: string };

/** "a paired computer ("Trader", session abcdef12)": generic, with the pairing name and session id visible. */
export const pairedComputerLabel = (computer: string, session: string) =>
  `a paired computer ("${computer}", session ${session.slice(0, 8)})`;

export const describeProvenance = (p?: Provenance) =>
  !p || p.by === 'owner' ? 'You, on this phone' : pairedComputerLabel(p.computer, p.session);

/** Pretend money for paper mode: USD cash plus token holdings, filled at live prices. */
export type PaperBook = { cashUsd: number; tokens: Record<string, number>; spentUsd: number };

const KEY = (id: string) => `bwallet.strategy.${id}`;
const PAPER = (id: string) => `bwallet.paper.${id}`;
const SEND_PINS = (id: string) => `bwallet.strategySendPins.${id}`;
export const PAPER_START_USD = 100;

const read = <T>(k: string): T | null => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
};
const write = (k: string, v: unknown) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
  try {
    window.dispatchEvent(new Event('bwallet:agents'));
  } catch {
    /* no window (tests) */
  }
};

/** The loaded strategy, its text cleaned like parseStrategy's (a record saved before cleaning existed reads clean too). */
export const getLoadedStrategy = (id: string): Loaded | null => {
  const l = read<Loaded>(KEY(id));
  return l?.strategy ? { ...l, strategy: cleanDeep(l.strategy) } : l;
};

/** What a "Run live" confirmation was armed for: the exact strategy loaded (and when), never carried to another. */
export const liveConfirmKey = (l: Loaded | null | undefined) =>
  l ? canonicalJson({ strategy: l.strategy, loadedAt: l.loadedAt, source: l.source ?? null }) : '';

/** Is the second "Run live" tap confirmed? Only for the very strategy the first tap was for. */
export const liveTapConfirmed = (armedFor: string, l: Loaded | null | undefined) =>
  !!armedFor && armedFor === liveConfirmKey(l);
export const getPaperBook = (id: string): PaperBook =>
  read<PaperBook>(PAPER(id)) ?? { cashUsd: PAPER_START_USD, tokens: {}, spentUsd: 0 };

/**
 * Account › Load strategy. Replaces any strategy already loaded; paper mode starts a fresh $100 book.
 * The spend ledger is never reset by a load: the new strategy keeps the earlier one's start time, so what was already
 * spent still counts against its maxPerDayUsd / maxTotalUsd (b-Aware 315). A fresh ledger starts only when nothing
 * was loaded before and there is no ledger yet.
 */
export const loadStrategy = (
  id: string,
  strategy: Strategy,
  mode: Loaded['mode'],
  startValueUsd?: number,
  now = Date.now(),
  source: Provenance = { by: 'owner' },
) => {
  const prev = getLoadedStrategy(id);
  // A lost strategy record must not start a new window while the ledger survives: the caps would read a ledger whose
  // `since` doesn't match (strategyLedgerSpent → 0) and fall back to the truncatable log.
  const since = prev?.loadedAt ?? getStrategyLedger(id)?.since ?? now;
  write(KEY(id), { strategy: cleanDeep(strategy), mode, loadedAt: since, startValueUsd, source } satisfies Loaded);
  // Loading a strategy is the owner's approval of its send list as it resolves now: earlier pins go (b-Aware 880).
  write(SEND_PINS(id), null);
  if (!getStrategyLedger(id)) resetStrategyLedger(id, since);
  if (mode === 'paper') write(PAPER(id), null);
  appendAgentLog(id, {
    at: now,
    action: 'strategy',
    detail: `Loaded ${strategy.name} v${strategy.version} (${mode}) from ${describeProvenance(source)}`,
    usd: 0,
  });
};

/**
 * Paper ↔ Live. Never touches the spend ledger. Going live needs `armedFor`, the liveConfirmKey the owner's first
 * "Run live" tap was armed for: refused (false) unless that is still exactly the loaded strategy, so a tap armed in one
 * window can't make a strategy loaded meanwhile (another window, an approval) live. Back to paper needs nothing.
 */
export const setStrategyMode = (id: string, mode: Loaded['mode'], now = Date.now(), armedFor = ''): boolean => {
  const l = getLoadedStrategy(id);
  if (!l || l.mode === mode) return false;
  if (mode === 'live' && !liveTapConfirmed(armedFor, l)) return false;
  write(KEY(id), { ...l, mode });
  if (!getStrategyLedger(id)) resetStrategyLedger(id, l.loadedAt);
  if (mode === 'paper') write(PAPER(id), null);
  appendAgentLog(id, { at: now, action: 'strategy', detail: `${l.strategy.name}: switched to ${mode}`, usd: 0 });
  return true;
};

export const unloadStrategy = (id: string, now = Date.now()) => {
  const l = getLoadedStrategy(id);
  if (!l) return;
  write(KEY(id), null);
  write(SEND_PINS(id), null);
  clearStrategyLedger(id);
  appendAgentLog(id, { at: now, action: 'strategy', detail: `Unloaded ${l.strategy.name}`, usd: 0 });
};

/** The account was removed from this device: its strategy, paper book and saved payees go with it. */
export const forgetStrategy = (id: string) => {
  write(KEY(id), null);
  write(PAPER(id), null);
  write(SEND_PINS(id), null);
};

/**
 * The wallet key each `sendTo` paymail of the loaded strategy was first paid at (b-Aware 880). A paymail host can
 * change the key its name serves; without a pin, later agent sends would follow it to the new wallet. Pinned on the
 * first live send, cleared when a strategy is loaded or unloaded (loading again is how the owner approves a new key).
 */
const sendPins = (id: string) => read<Record<string, string>>(SEND_PINS(id)) ?? {};
export const sendToPin = (id: string, paymail: string): string | undefined =>
  sendPins(id)[paymail.trim().toLowerCase()];
export const pinSendTo = (id: string, paymail: string, key: string) =>
  write(SEND_PINS(id), { ...sendPins(id), [paymail.trim().toLowerCase()]: key });
export const SEND_TO_KEY_CHANGED = (paymail: string) =>
  `${paymail} now points to a different wallet than when this strategy first paid it. Not sending: load the strategy again to approve the new wallet`;
export const SEND_TO_NO_KEY = (paymail: string) =>
  `${paymail} doesn't show a wallet key the agent can pin, so it can't send there. Use a Bitcoin address instead`;

/** Live dollars spent since the strategy was loaded (paper entries carry usd 0, so they never count). */
export const spentSince = (log: AgentLogEntry[], since: number) =>
  log.filter((e) => e.at >= since).reduce((s, e) => s + (e.usd > 0 ? e.usd : 0), 0);

const dayStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

/** A token's key in a paper book: its id, or the upper-case name for anything else. */
const bookKey = (t: string) => tokenIdOf(t) ?? t.replace(/^\$/, '').toUpperCase();

/** Apply a paper fill to a book. Pure. Buys need cash; sells/sends/lists need tokens. */
export const paperFill = (
  book: PaperBook,
  a: ActionRequest,
): { ok: true; book: PaperBook } | { ok: false; reason: string } => {
  const key = bookKey(a.token);
  const held = book.tokens[key] ?? 0;
  const tokens = { ...book.tokens };
  if (a.kind === 'buy') {
    if (a.usd > book.cashUsd + 1e-9)
      return { ok: false, reason: `Paper cash $${book.cashUsd.toFixed(2)} is too little` };
    const amt = a.amount ?? (a.priceUsd ? a.usd / a.priceUsd : 0);
    tokens[key] = held + amt;
    return { ok: true, book: { cashUsd: book.cashUsd - a.usd, tokens, spentUsd: book.spentUsd + a.usd } };
  }
  const amt = a.amount ?? 0;
  if (amt > held + 1e-9) return { ok: false, reason: `Paper book holds only ${held} ${key}` };
  tokens[key] = held - amt;
  const proceeds = a.kind === 'sell' ? amt * (a.priceUsd ?? 0) : 0;
  return {
    ok: true,
    book: { cashUsd: book.cashUsd + proceeds, tokens, spentUsd: book.spentUsd + (a.kind === 'send' ? a.usd : 0) },
  };
};

export type AgentGate = { ok: true; paper: boolean } | { ok: false; reason: string; rule?: string };

/**
 * The full gate every agent action passes before signing: the account's own checks (agent account,
 * Stop, daily cap), then the loaded strategy's rules. Refusals are logged with the rule that refused.
 * In paper mode an allowed action is filled on the paper book and logged, and the caller must not sign
 * (paper: true). With no strategy loaded, only the account checks apply (the user is driving).
 */
export const checkAgentAction = (
  id: string,
  a: ActionRequest,
  extra: Omit<RuleState, 'spentTodayUsd' | 'spentTotalUsd'> = {},
  now = Date.now(),
): AgentGate => {
  const log = getAgentLog(id);
  const loaded = getLoadedStrategy(id);
  const paper = loaded?.mode === 'paper';
  const refuse = (reason: string, rule?: string): AgentGate => {
    appendAgentLog(id, { at: now, action: 'refused', detail: `Refused ${a.kind} ${a.token}: ${reason}`, usd: 0, rule });
    return { ok: false, reason, rule };
  };
  const acct = spendAllowed(
    getAgentAccount(id),
    allAgentsStopped(),
    log,
    paper ? 0 : a.usd,
    now,
    ledgerSpentToday(id, now),
  );
  if (!acct.ok) return refuse(acct.reason);
  if (!loaded) return { ok: true, paper: false };

  const book = paper ? getPaperBook(id) : null;
  const st: RuleState = paper
    ? {
        spentTodayUsd: 0, // paper spending is tracked on the book, not per day
        spentTotalUsd: book!.spentUsd,
        holding: loaded.strategy.rules.tokens.reduce((s, t) => s + (book!.tokens[bookKey(t)] ?? 0), 0),
        ...extra,
      }
    : {
        // The ledger survives log truncation; the log is read too (max) for strategies loaded before the ledger.
        spentTodayUsd: Math.max(
          spentSince(log, Math.max(dayStart(now), loaded.loadedAt)),
          strategyLedgerSpent(id, loaded.loadedAt, now).todayUsd,
        ),
        spentTotalUsd: Math.max(
          spentSince(log, loaded.loadedAt),
          strategyLedgerSpent(id, loaded.loadedAt, now).totalUsd,
        ),
        startValueUsd: loaded.startValueUsd,
        ...extra,
      };
  // Live mode must know what it holds before a holdTokens stop can be honoured: never treat "unknown" as 0
  // (b-Aware report, 24 Oct 2026). The caller passes holding (agentTrade.ts reads the account's balances).
  if (!paper && loaded.strategy.rules.stop?.holdTokens && !(typeof st.holding === 'number' && st.holding >= 0))
    return refuse("Couldn't read this account's token holdings, so the stop rule can't be checked", 'stop');
  const r = checkRules(loaded.strategy.rules, a, st);
  if (!r.ok) return refuse(r.reason, r.rule);
  if (!paper) return { ok: true, paper: false };

  const f = paperFill(book!, a);
  if (!f.ok) return refuse(f.reason, 'paper');
  write(PAPER(id), f.book);
  const what = a.amount ? `${+a.amount.toFixed(6)} ${a.token}` : a.token;
  appendAgentLog(id, {
    at: now,
    action: `paper-${a.kind}`,
    detail: `Paper ${a.kind} ${what}${a.usd ? ` for $${a.usd.toFixed(2)}` : ''}${a.priceUsd ? ` @ $${a.priceUsd}` : ''}`,
    usd: 0,
    rule: loaded.strategy.name,
  });
  return { ok: true, paper: true };
};

/** Stands in for a real token id in examples: no token has it, so a strategy left with it buys nothing. */
export const PLACEHOLDER_TOKEN_ID = `${'0'.repeat(64)}_0`;

/** A starting file for "New strategy": buys a token slowly while it's cheap. Put the real token id in place of `token`. */
export const exampleStrategy = (token = PLACEHOLDER_TOKEN_ID): Strategy => ({
  format: STRATEGY_FORMAT,
  name: 'Slow accumulator',
  version: '1.0',
  goals: `Build a position in the token ${token} slowly. Buy small amounts a few times a day, only while the price is low. Never chase the price.`,
  rules: {
    tokens: [token],
    actions: ['buy'],
    buyBelowUsd: 0.001,
    maxPerTradeUsd: 2,
    maxPerDayUsd: 10,
    maxTotalUsd: 200,
    stop: { holdTokens: 100000 },
  },
  spec: {
    trades: 'One BSV-21 token, named by its id',
    risk: 'Medium',
    spends: '$10/day, $200 total',
    often: 'A few times a day',
    stops: 'Holds 100k tokens',
    needs: 'Agent account with at least $20, and your token’s id in place of the placeholder',
  },
  changelog: [{ version: '1.0', note: 'First version' }],
});
