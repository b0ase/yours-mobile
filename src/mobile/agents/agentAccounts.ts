/**
 * Agent accounts (docs/SMART-WALLET-SPEC.md §1). An agent account is an ordinary wallet account (its own
 * fresh seed, made by Add account) that agents may act on without asking each time. Its balance is
 * the agent's budget. This module keeps, per account (keyed by identity address):
 *   - the agent flag, labels, Stop, and an optional daily cap in dollars;
 *   - the activity log of everything an agent did;
 *   - `checkAgentSpend`, the gate every agent action must pass before signing.
 * Global "Stop all agents" sits beside them. Pure helpers + localStorage; nothing here signs.
 */
import { isNotSentProof, type NotSentProof } from '../../services/notSent';

export type AgentAccount = {
  identityAddress: string;
  labels: string[];
  stopped: boolean;
  /** Most an agent may spend from this account per UTC day, in USD. null = no cap (the balance is the limit). */
  dailyCapUsd: number | null;
  createdAt: number;
  /** This account's ghost colour (PixelGhost): its badge on the wallet card and its avatar. Set once. */
  ghostColor?: string;
  /** 'pot' = a savings pot that pays standing orders (pots/pots.ts). Pots are hidden from the agents list. */
  kind?: 'agent' | 'pot';
  /**
   * A pot whose default cap couldn't be sized when an order was added or moved in (a sats order with no BSV price):
   * payDue sets it once a price is known, before the cap check (pots.ts settleAwaitedCap). Any cap the user sets or
   * clears clears this.
   */
  capAwaitsPrice?: true;
};

/**
 * Ghost colours for agent accounts (owner, 6 Oct 2026): the four arcade ghosts first, then more. Each new
 * agent account takes the first colour no other agent account uses, so the colour tells accounts apart.
 */
export const GHOST_COLORS = ['#FF0000', '#FFB8FF', '#00FFFF', '#FFB852', '#2ECC71', '#A06BFF', '#FFE14D', '#4D7CFF'];

export type AgentLogEntry = {
  at: number;
  /** What the agent did: 'send', 'buy', 'sell', 'list', 'mint', 'sweep', 'fund', 'stop', 'resume', and for pots
   * 'sub-pay', 'sub-pause', 'sub-resume', 'sub-cancel', 'sub-void', 'topup'… */
  action: string;
  detail: string;
  /** Dollars spent by this action (0 for non-spending actions). */
  usd: number;
  txid?: string;
  /** Which strategy rule caused it, once strategies exist (§3). */
  rule?: string;
  /** How many identical refusals in a row this entry stands for (refusals are coalesced, not appended). */
  repeat?: number;
  /**
   * Entries with the same merge key replace each other: the newest is kept (counting the ones it replaced in
   * `repeat`), so a flood of them, like strategy proposals from one pairing, can't push older lines out of the log.
   * Zero-dollar entries only; a spend never merges.
   */
  merge?: string;
  /** A spend booked before signing (bookAgentSpend): settled with its txid, or released when nothing was signed. */
  booking?: string;
};

const KEY = 'bwallet.agentAccounts';
const LOG = (id: string) => `bwallet.agentLog.${id}`;
const STOP_ALL = 'bwallet.agentsStopAll';
const LOG_MAX = 500;
const SPEND = (id: string) => `bwallet.agentSpend.${id}`;
const STRAT_SPEND = (id: string) => `bwallet.strategySpend.${id}`;
/** Daily cap a new agent account starts with (USD). The owner can change it; null caps are no longer the default. */
export const DEFAULT_AGENT_DAILY_CAP_USD = 20;
const EVENT = 'bwallet:agents';

type Store = Record<string, AgentAccount>;

const read = <T>(k: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
/** Saves, and says whether it is really there now: full or blocked storage can refuse a write, or drop it in silence. */
const write = (k: string, v: unknown): boolean => {
  const text = JSON.stringify(v);
  let saved = false;
  try {
    localStorage.setItem(k, text);
    saved = localStorage.getItem(k) === text;
  } catch {
    /* storage unavailable */
  }
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
  return saved;
};
/** A spend that can't be counted against the limits is refused before anything is sent. */
export const SPEND_NOT_SAVED =
  'This device’s storage is full, so this payment can’t be counted against your limits. Nothing was sent';

export const onAgentsChange = (fn: () => void) => {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
};

export const listAgentAccounts = (): AgentAccount[] => Object.values(read<Store>(KEY, {}));
export const getAgentAccount = (id?: string | null): AgentAccount | null =>
  id ? (read<Store>(KEY, {})[id] ?? null) : null;
export const isAgentAccount = (id?: string | null) => !!getAgentAccount(id);
/** A pot (pots/pots.ts) is an agent account with kind 'pot'. */
export const isPotAccount = (a?: AgentAccount | null) => a?.kind === 'pot';
/** An agent account a paired CLI may trade or send from: never a pot (pots keep no daily cap; b-Aware 25 Oct 2026). */
export const isPairableAgent = (id?: string | null) => {
  const a = getAgentAccount(id);
  return !!a && !isPotAccount(a);
};
/** Agent accounts that are agents, not pots: what the agents list and bApps see. */
export const listAgentsOnly = (): AgentAccount[] => listAgentAccounts().filter((a) => !isPotAccount(a));

/** An agent account's ghost colour, or null for a person's account. Accounts marked before colours existed
 * get a stable one from their address. */
export const ghostColorOf = (id?: string | null): string | null => {
  const a = getAgentAccount(id);
  if (!a) return null;
  if (a.ghostColor) return a.ghostColor;
  let h = 0;
  for (const ch of a.identityAddress) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return GHOST_COLORS[h % GHOST_COLORS.length];
};

const save = (a: AgentAccount) => write(KEY, { ...read<Store>(KEY, {}), [a.identityAddress]: a });

/** Mark an account as an agent account (Add account › Agent account). */
export const markAgentAccount = (
  identityAddress: string,
  labels: string[] = [],
  now = Date.now(),
  opts: { kind?: 'agent' | 'pot' } = {},
) => {
  const used = new Set(listAgentAccounts().map((x) => x.ghostColor));
  const ghostColor =
    GHOST_COLORS.find((c) => !used.has(c)) ?? GHOST_COLORS[listAgentAccounts().length % GHOST_COLORS.length];
  const a: AgentAccount = {
    identityAddress,
    labels: cleanLabels(labels),
    stopped: false,
    // Pots pay standing orders and keep no cap; agents start capped (b-Aware report, 24 Oct 2026).
    dailyCapUsd: opts.kind === 'pot' ? null : DEFAULT_AGENT_DAILY_CAP_USD,
    createdAt: now,
    ghostColor,
  };
  if (opts.kind === 'pot') a.kind = 'pot';
  save(a);
  appendAgentLog(identityAddress, {
    at: now,
    action: 'create',
    detail: opts.kind === 'pot' ? 'Pot created' : 'Agent account created',
    usd: 0,
  });
  return a;
};

/**
 * Account syncing (accountSync/engine.ts): an agent account that came from the user's other device. Always saved
 * stopped, so nothing acts for it on two devices until the user resumes it here. Never touches an existing one.
 */
export const addSyncedAgentAccount = (a: AgentAccount, now = Date.now()): boolean => {
  if (getAgentAccount(a.identityAddress)) return false;
  save({ ...a, labels: cleanLabels(a.labels), stopped: true });
  appendAgentLog(a.identityAddress, {
    at: now,
    action: 'stop',
    detail: 'Added from your other device. Stopped here until you resume it',
    usd: 0,
  });
  return true;
};

/** Turn an agent account back into a normal account. The log is kept. */
export const unmarkAgentAccount = (identityAddress: string) => {
  const s = read<Store>(KEY, {});
  delete s[identityAddress];
  write(KEY, s);
};

/** The account was removed from this device: its agent record, log and spend totals go with it. */
export const forgetAgentAccount = (identityAddress: string) => {
  unmarkAgentAccount(identityAddress);
  for (const k of [LOG(identityAddress), SPEND(identityAddress), STRAT_SPEND(identityAddress)]) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* storage unavailable */
    }
  }
};

export const cleanLabels = (labels: string[]) =>
  [...new Set(labels.map((l) => l.trim().slice(0, 24)).filter(Boolean))].slice(0, 8);

export const setAgentLabels = (id: string, labels: string[]) => {
  const a = getAgentAccount(id);
  if (a) save({ ...a, labels: cleanLabels(labels) });
};

export const setAgentStopped = (id: string, stopped: boolean, now = Date.now()) => {
  const a = getAgentAccount(id);
  if (!a || a.stopped === stopped) return;
  save({ ...a, stopped });
  appendAgentLog(id, { at: now, action: stopped ? 'stop' : 'resume', detail: stopped ? 'Stopped' : 'Resumed', usd: 0 });
};

export const setAgentDailyCap = (id: string, usd: number | null) => {
  const a = getAgentAccount(id);
  if (!a) return;
  const cap = usd === null || !Number.isFinite(usd) || usd <= 0 ? null : Math.round(usd * 100) / 100;
  const { capAwaitsPrice: _awaits, ...rest } = a;
  save({ ...rest, dailyCapUsd: cap });
};

/** Mark an uncapped pot as waiting for a price to size its default cap (pots.ts applyDefaultCap). */
export const markCapAwaitsPrice = (id: string) => {
  const a = getAgentAccount(id);
  if (a && a.dailyCapUsd === null && !a.capAwaitsPrice) save({ ...a, capAwaitsPrice: true });
};

/** "Stop all agents": every agent account refuses agent actions until turned off. */
export const allAgentsStopped = () => stopAllUnsaved || read<boolean>(STOP_ALL, false);
export const setAllAgentsStopped = (on: boolean) => {
  const saved = write(STOP_ALL, on);
  // A stop that couldn't be saved still holds while this window is open.
  stopAllUnsaved = on && !saved;
};
let stopAllUnsaved = false;

export const getAgentLog = (id: string): AgentLogEntry[] => read<AgentLogEntry[]>(LOG(id), []);
/**
 * Trim a log to `max` entries, dropping the oldest zero-dollar entries first, so a flood of refusals, paper fills
 * or listings can never push real spends out of the log the caps are read from (b-Aware report, 24 Oct 2026).
 */
export const trimLog = (log: AgentLogEntry[], max = LOG_MAX): AgentLogEntry[] => {
  if (log.length <= max) return log;
  let drop = log.length - max;
  const keep = new Array<boolean>(log.length).fill(true);
  for (let i = log.length - 1; i >= 0 && drop > 0; i--)
    if (!(log[i].usd > 0)) {
      keep[i] = false;
      drop--;
    }
  const out = log.filter((_, i) => keep[i]);
  return out.length > max ? out.slice(0, max) : out;
};

const dayStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

type SpendDay = { day: number; usd: number };
/** Dollars spent today per the day ledger (kept apart from the log so the log's size cannot reset it). */
export const ledgerSpentToday = (id: string, now = Date.now()): number => {
  const l = read<SpendDay | null>(SPEND(id), null);
  return l && l.day === dayStart(now) && l.usd > 0 ? l.usd : 0;
};

/**
 * The strategy spend ledger: live dollars spent since the loaded strategy started (`since`), plus per-UTC-day
 * totals. Kept apart from the log (like the day ledger) so the log's size cannot reset a strategy's
 * maxPerDayUsd / maxTotalUsd (b-Aware report, sugiyantono31). Never reset by a load or a mode change: started with the first strategy, cleared on unload.
 */
export type StrategySpendLedger = { since: number; totalUsd: number; days: Record<string, number> };
const STRAT_DAYS_KEPT = 40;

export const resetStrategyLedger = (id: string, since: number) =>
  write(STRAT_SPEND(id), { since, totalUsd: 0, days: {} } satisfies StrategySpendLedger);
export const clearStrategyLedger = (id: string) => {
  try {
    localStorage.removeItem(STRAT_SPEND(id));
  } catch {
    /* storage unavailable */
  }
};
export const getStrategyLedger = (id: string) => read<StrategySpendLedger | null>(STRAT_SPEND(id), null);

/** Strategy spend since `since` (total) and today since `since` (day), per the ledger; 0s when it doesn't match. */
export const strategyLedgerSpent = (id: string, since: number, now = Date.now()) => {
  const l = getStrategyLedger(id);
  if (!l || l.since !== since) return { todayUsd: 0, totalUsd: 0 };
  const today = l.days[String(dayStart(now))];
  return { todayUsd: today > 0 ? today : 0, totalUsd: l.totalUsd > 0 ? l.totalUsd : 0 };
};

/** False when the entry, or its dollars on a ledger, couldn't be saved. */
export const appendAgentLog = (id: string, entry: AgentLogEntry): boolean => {
  let saved = true;
  const all = getAgentLog(id);
  // Only zero-dollar entries merge: a spend line is never removed from the log the caps read.
  const prev = entry.merge && !(entry.usd > 0) ? all.find((x) => x.merge === entry.merge && !(x.usd > 0)) : undefined;
  const e = prev ? { ...entry, repeat: (prev.repeat ?? 1) + 1 } : entry;
  if (e.usd > 0) {
    const day = dayStart(e.at);
    const l = read<SpendDay | null>(SPEND(id), null);
    saved = write(SPEND(id), { day, usd: (l && l.day === day ? l.usd : 0) + e.usd });
    const sl = getStrategyLedger(id);
    if (sl && e.at >= sl.since) {
      const days = { ...sl.days, [String(day)]: (sl.days[String(day)] ?? 0) + e.usd };
      const keys = Object.keys(days).sort((a, b) => +b - +a);
      for (const k of keys.slice(STRAT_DAYS_KEPT)) delete days[k];
      const total = { since: sl.since, totalUsd: sl.totalUsd + e.usd, days } satisfies StrategySpendLedger;
      saved = write(STRAT_SPEND(id), total) && saved;
    }
  }
  const log = prev ? all.filter((x) => x !== prev) : all;
  // Coalesce a run of identical refusals into one entry, so refusal floods don't fill the log.
  const top = log[0];
  if (e.action === 'refused' && top && top.action === 'refused' && top.detail === e.detail && top.rule === e.rule) {
    return write(LOG(id), [{ ...top, at: e.at, repeat: (top.repeat ?? 1) + 1 }, ...log.slice(1)]);
  }
  return write(LOG(id), trimLog([e, ...log])) && saved;
};

/** Runs `f`; when it couldn't save everything it wrote for this account, puts the log and both ledgers back. */
const allOrNothing = (id: string, f: () => boolean): boolean => {
  const keys = [LOG(id), SPEND(id), STRAT_SPEND(id)];
  let before: (string | null)[];
  try {
    before = keys.map((k) => localStorage.getItem(k));
  } catch {
    return false;
  }
  if (f()) return true;
  keys.forEach((k, i) => {
    try {
      const was = before[i];
      if (was === null) localStorage.removeItem(k);
      else localStorage.setItem(k, was);
    } catch {
      /* counted twice at worst, never too little */
    }
  });
  return false;
};

/**
 * Book a spend BEFORE it is signed (b-Aware 876): logged as 'pending' with its dollars, so the day ledger, the strategy
 * ledger and the hourly count see it at once. A crash or a throw after broadcast then still counts against the caps.
 * Settle it with settleAgentSpend (it went out) or releaseAgentSpend (nothing was signed). Returns the booking key, or
 * null when it couldn't be saved: then the caps wouldn't count it, and the caller must not sign (SPEND_NOT_SAVED).
 */
export const bookAgentSpend = (
  id: string,
  entry: Omit<AgentLogEntry, 'action' | 'booking' | 'merge'>,
): string | null => {
  const booking = `${entry.at}-${Math.random().toString(36).slice(2, 10)}`;
  return allOrNothing(id, () => appendAgentLog(id, { ...entry, action: 'pending', booking })) ? booking : null;
};

/** Turn a booked spend into its final line (action, detail, txid). Its dollars were booked already and don't change. */
export const settleAgentSpend = (
  id: string,
  booking: string,
  patch: Pick<AgentLogEntry, 'action' | 'detail' | 'txid'>,
) => {
  const log = getAgentLog(id);
  const i = log.findIndex((e) => e.booking === booking);
  if (i < 0) return;
  write(
    LOG(id),
    log.map((e, n) => (n === i ? { ...e, ...patch } : e)),
  );
};

/** Undo a booked spend, with the proof it never went out: its line goes and its dollars come off both ledgers. */
export const releaseAgentSpend = (id: string, booking: string, proof: NotSentProof | null) => {
  if (isNotSentProof(proof)) unbook(id, booking);
};

/**
 * Swap a booked spend for the line that takes its place: its real cost, or the same payment on a later day. False when
 * that couldn't be saved: everything is as it was.
 */
export const replaceAgentSpend = (id: string, booking: string, entry: AgentLogEntry): boolean =>
  allOrNothing(id, () => {
    unbook(id, booking);
    return appendAgentLog(id, entry);
  });

const unbook = (id: string, booking: string) => {
  const log = getAgentLog(id);
  const e = log.find((x) => x.booking === booking);
  if (!e) return;
  write(
    LOG(id),
    log.filter((x) => x !== e),
  );
  if (!(e.usd > 0)) return;
  const day = dayStart(e.at);
  const l = read<SpendDay | null>(SPEND(id), null);
  if (l && l.day === day) write(SPEND(id), { day, usd: Math.max(0, l.usd - e.usd) });
  const sl = getStrategyLedger(id);
  if (sl && e.at >= sl.since) {
    const k = String(day);
    const days = { ...sl.days };
    if (k in days) days[k] = Math.max(0, days[k] - e.usd);
    write(STRAT_SPEND(id), {
      since: sl.since,
      totalUsd: Math.max(0, sl.totalUsd - e.usd),
      days,
    } satisfies StrategySpendLedger);
  }
};

/** Dollars agents have spent from this account today (UTC). */
export const spentToday = (log: AgentLogEntry[], now = Date.now()) =>
  log.filter((e) => e.at >= dayStart(now)).reduce((sum, e) => sum + (e.usd > 0 ? e.usd : 0), 0);

export const MAX_SPENDS_PER_HOUR = 30;

export type SpendCheck = { ok: true } | { ok: false; reason: string };

/**
 * The gate for every agent action that spends: not an agent account, stopped, or over the daily cap → refused.
 * Pure over its inputs so it is unit-tested; `checkAgentSpend` reads the stored state.
 */
export const spendAllowed = (
  account: AgentAccount | null,
  stopAll: boolean,
  log: AgentLogEntry[],
  usd: number,
  now = Date.now(),
  ledgerUsd = 0,
): SpendCheck => {
  if (!account) return { ok: false, reason: 'Not an agent account' };
  if (stopAll) return { ok: false, reason: 'All agents are stopped' };
  if (account.stopped) return { ok: false, reason: 'This agent account is stopped' };
  // At most MAX_SPENDS_PER_HOUR spends an hour for agents, as bwalletx.com/agents says (b-Aware 25 Oct 2026).
  // Pots pay standing orders on their own schedule and are never paired for spending (isPairableAgent).
  if (!isPotAccount(account) && usd > 0) {
    const recent = log.filter((e) => e.usd > 0 && e.at > now - 3_600_000 && e.at <= now).length;
    if (recent >= MAX_SPENDS_PER_HOUR)
      return { ok: false, reason: `At most ${MAX_SPENDS_PER_HOUR} spends an hour. Try again later.` };
  }
  if (account.dailyCapUsd !== null) {
    const left = account.dailyCapUsd - Math.max(spentToday(log, now), ledgerUsd);
    if (usd > left + 1e-9)
      return {
        ok: false,
        reason: `Over today's cap ($${Math.max(0, left).toFixed(2)} left of $${account.dailyCapUsd})`,
      };
  }
  return { ok: true };
};

export const checkAgentSpend = (id: string, usd: number, now = Date.now()) =>
  spendAllowed(getAgentAccount(id), allAgentsStopped(), getAgentLog(id), usd, now, ledgerSpentToday(id, now));
