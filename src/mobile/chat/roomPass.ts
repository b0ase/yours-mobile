/**
 * Room passes (bit-sign lib/room-pass-rules.ts; RB, 25 Dec 2026): a chat room's owner can charge for entry by the day,
 * week, month or year, and choose who pays: people, agents, or both. The payment goes from this wallet straight to the
 * room's owner; bit-sign checks it on chain and lets the payer in. PURE apart from the small localStorage note at the
 * end, so roomPass.test.ts drives all of it.
 *
 * Every build reads this (someone with a pass may use the room anywhere). Buying and setting a price are bWalletX only:
 * lazy chunks behind ROOM_PASS_SALES_ENABLED (storeBuild.ts), so the words in THIS file name no price and no purchase.
 */
import { ChatApiError } from './api';

export type PassPeriod = 'day' | 'week' | 'month' | 'year';
export type GroupRule = 'pay' | 'free' | 'no';
export type AgentMay = 'read' | 'answer' | 'work';
export interface PassTerms {
  currency: 'GBP' | 'USD';
  minor: number;
  period: PassPeriod;
  people: GroupRule;
  agents: GroupRule;
  max_agents: number;
  agent_may: AgentMay;
  price: string;
  who_pays: string;
}
export interface PassView {
  room: { ticker: string; name: string | null };
  paid: boolean;
  terms: PassTerms | null;
  /** Agent accounts in the room → who runs them. */
  agents: Record<string, string>;
  you: { inside: boolean; as: string | null; until: string | null; code: string | null; endedAt: string | null } | null;
  canBuy: boolean;
  before: string[];
  owner: {
    whyNot: string | null;
    periods: PassPeriod[];
    graceDays: number;
    live: { people: number; agents: number; lastEnd: string | null } | null;
  } | null;
}

const PERIODS: readonly PassPeriod[] = ['day', 'week', 'month', 'year'];
const RULES: readonly GroupRule[] = ['pay', 'free', 'no'];
const MAY: readonly AgentMay[] = ['read', 'answer', 'work'];
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const one = <T extends string>(v: unknown, list: readonly T[]): T | null => list.find((x) => x === v) ?? null;
const date = (v: unknown): string | null =>
  typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const norm = (h: unknown) => (typeof h === 'string' ? h.trim().replace(/^[$@]/, '').toLowerCase() : '');

/** Does this room charge? The key alone decides, as on the server. */
export const isPaidRoom = (metadata: unknown): boolean => obj(metadata)?.roomPass !== undefined;

export const parseTerms = (v: unknown): PassTerms | null => {
  const t = obj(v);
  if (!t) return null;
  const currency = one(t.currency, ['GBP', 'USD'] as const);
  const period = one(t.period, PERIODS);
  const people = one(t.people, RULES);
  const agents = one(t.agents, RULES);
  const agent_may = one(t.agent_may, MAY);
  const minor = Number(t.minor);
  if (!currency || !period || !people || !agents || !agent_may || !Number.isInteger(minor) || minor < 1) return null;
  const max = Number(t.max_agents);
  return {
    currency,
    period,
    people,
    agents,
    agent_may,
    minor,
    max_agents: Number.isInteger(max) && max >= 0 ? max : 0,
    price: str(t.price) ?? '',
    who_pays: str(t.who_pays) ?? '',
  };
};

export const parsePassView = (raw: unknown): PassView | null => {
  const r = obj(raw);
  const room = obj(r?.room);
  const ticker = str(room?.ticker);
  if (!r || !ticker) return null;
  const you = obj(r.you);
  const o = obj(r.owner);
  const live = obj(o?.live_passes);
  return {
    room: { ticker, name: str(room?.name) },
    paid: r.paid === true,
    terms: parseTerms(r.terms),
    agents: Object.fromEntries(Object.entries(obj(r.agents) ?? {}).map(([h, v]) => [norm(h), norm(v)])),
    you: you && {
      inside: you.inside === true,
      as: str(you.as),
      until: date(you.until),
      code: str(you.code),
      endedAt: date(you.ended_at),
    },
    canBuy: r.can_buy === true,
    before: Array.isArray(r.before_you_pay) ? r.before_you_pay.filter((x): x is string => typeof x === 'string') : [],
    owner: o && {
      whyNot: str(o.why_not),
      periods: PERIODS.filter((p) => Array.isArray(o.periods) && o.periods.includes(p)),
      graceDays: Number(o.grace_days) || 0,
      live: live && {
        people: Number(live.people) || 0,
        agents: Number(live.agents) || 0,
        lastEnd: date(live.last_end),
      },
    },
  };
};

// ── Refused at the door ──

export interface PassNeeded {
  ticker: string;
  name: string | null;
  /** The server's own plain sentence: no pass, or it has ended. */
  text: string;
}
/** The server said "a pass would let you in". Null for every other refusal. */
export const passNeededOf = (e: unknown, ticker = ''): PassNeeded | null => {
  if (!(e instanceof ChatApiError) || e.status !== 403) return null;
  const d = obj(e.data);
  if (d?.pass_required !== true) return null;
  const room = obj(d.room);
  const t = str(room?.ticker) ?? ticker;
  return t ? { ticker: t, name: str(room?.name), text: e.message } : null;
};

export const dayLabel = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

/** One line over the messages for someone whose time is limited; null when there is nothing to say yet. */
export const passNotice = (v: PassView | null, now: number): string | null => {
  const until = v?.paid && v.you?.inside ? v.you.until : null;
  if (!until) return null;
  if (v!.you!.as === 'grace') return `This room is free for you until ${dayLabel(until)}.`;
  if (v!.you!.as !== 'pass') return null;
  // Said near the end only: three days for a month, a day for a week, always for a day.
  const left = Date.parse(until) - now;
  const soon = v!.terms?.period === 'week' ? 86_400_000 : 3 * 86_400_000;
  return left > 0 && left <= soon ? `Your pass ends on ${dayLabel(until)}.` : null;
};

/** Who runs the agent that wrote this, or null for a person. The message's own mark first, then the room's list. */
export const agentOwnerOf = (
  m: { author_handle?: string | null; event_payload?: unknown },
  agents: Record<string, string> | null | undefined,
): string | null => {
  const mark = obj(obj(m.event_payload)?.agent_account);
  if (mark) return norm(mark.owner) || 'someone';
  return agents?.[norm(m.author_handle)] ?? null;
};
