/**
 * Paying for a room pass: the wallet's own checks before it pays, the two outputs it sends, and the note it keeps so a
 * payment is never made twice. bWalletX only: reached only from the lazy RoomPassSheet and RoomPassPicker, never in a
 * store build (a digital sale there; storeBuild.ts ROOM_PASS_SALES_ENABLED).
 */
import type { BchatClient } from './api';
import { ChatApiError } from './api';
import type { GroupRule, PassPeriod, PassTerms } from './roomPass';

export interface PassQuote {
  quoteId: string;
  amount: string;
  currency: 'GBP' | 'USD';
  minor: number;
  period: PassPeriod;
  sats: number;
  address: string;
  payee: string;
  memo: string;
  expiresAt: number;
  endsAt: string;
  kind: 'person' | 'agent';
  may: string | null;
  before: string[];
}

const P2PKH = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/;
const MEMO = /^bitsign-room-pass [0-9a-f]{24}$/;
/** £500 or $500, as on the server. */
export const MAX_MINOR = 50_000;
/** More dollars to the pound than it has been worth for years: a pound price is only checked for being far too much. */
const USD_PER_GBP_CEILING = 1.6;
const TOLERANCE = 1.05;

export type QuoteCheck = { ok: true; quote: PassQuote } | { ok: false; why: string };

/** Pay only what the sheet will show: a sane amount for the price, to a real address, tied to one quote still open. */
export const checkPassQuote = (raw: unknown, usdPerBsv: number, now: number): QuoteCheck => {
  const q = (raw ?? {}) as Record<string, unknown>;
  const no = (why: string): QuoteCheck => ({ ok: false, why });
  const currency = q.currency === 'GBP' || q.currency === 'USD' ? q.currency : null;
  const minor = Number(q.minor);
  const period = (['day', 'week', 'month', 'year'] as const).find((p) => p === q.period);
  if (!currency || !period || !Number.isInteger(minor) || minor < 1 || minor > MAX_MINOR)
    return no('The price looks wrong; not paying');
  if (typeof q.address !== 'string' || !P2PKH.test(q.address)) return no('The payment address looks wrong; not paying');
  if (typeof q.op_return !== 'string' || !MEMO.test(q.op_return) || typeof q.quote_id !== 'string' || !q.quote_id)
    return no('The payment reference looks wrong; not paying');
  const sats = q.sats;
  if (typeof sats !== 'number' || !Number.isSafeInteger(sats) || sats < 1)
    return no('The amount looks wrong; not paying');
  if (!(usdPerBsv > 0)) return no('Couldn’t get the BSV price. Try again in a minute.');
  const usd = (minor / 100) * (currency === 'GBP' ? USD_PER_GBP_CEILING : 1);
  if (sats > Math.ceil((usd / usdPerBsv) * 1e8 * TOLERANCE)) return no('The amount is more than the price; not paying');
  const expiresAt = Date.parse(String(q.expires_at));
  if (!(expiresAt > now)) return no('That price has run out. Try again.');
  const endsAt = String(q.ends_at);
  if (!Number.isFinite(Date.parse(endsAt))) return no('The pass looks wrong; not paying');
  return {
    ok: true,
    quote: {
      quoteId: q.quote_id,
      amount: priceText(currency, minor),
      currency,
      minor,
      period,
      sats,
      address: q.address,
      payee: typeof q.payee === 'string' ? q.payee : '',
      memo: q.op_return,
      expiresAt,
      endsAt,
      kind: q.kind === 'agent' ? 'agent' : 'person',
      may: typeof q.may === 'string' ? q.may : null,
      before: Array.isArray(q.before_you_pay) ? q.before_you_pay.filter((x): x is string => typeof x === 'string') : [],
    },
  };
};

/** Not enough time left to pay and be recorded: get a fresh price rather than pay an old one. */
export const quoteStale = (q: Pick<PassQuote, 'expiresAt'>, now: number) => q.expiresAt - now < 30_000;

const hexOf = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');
/** The room's owner, and the reference that makes the payment mine and for this pass. */
export const passRequests = (q: Pick<PassQuote, 'address' | 'sats' | 'memo'>) => [
  { address: q.address, satoshis: q.sats },
  { satoshis: 0, data: [hexOf(q.memo)] },
];

export const priceText = (currency: 'GBP' | 'USD', minor: number): string => {
  if (minor < 100) return currency === 'GBP' ? `${minor}p` : `${minor}¢`;
  const n = minor % 100 ? (minor / 100).toFixed(2) : String(minor / 100);
  return `${currency === 'GBP' ? '£' : '$'}${n}`;
};
/** "2", "2.5", "£2.50" → pence or cents; null when it isn't a price we take. */
export const parsePrice = (s: string): number | null => {
  const m = /^\s*[£$]?\s*(\d{1,3})(?:\.(\d{1,2}))?\s*$/.exec(s);
  if (!m) return null;
  const minor = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
  return minor >= 1 && minor <= MAX_MINOR ? minor : null;
};
const doing = (who: string, r: GroupRule, price: string) =>
  r === 'pay' ? `${who} pay ${price}` : r === 'free' ? `${who} come in free` : `${who} can’t come in`;
/** What the owner is about to set, in one line. */
export const settingLine = (t: Pick<PassTerms, 'currency' | 'minor' | 'period' | 'people' | 'agents'>): string => {
  const price = `${priceText(t.currency, t.minor)} a ${t.period}`;
  return `${doing('People', t.people, price)}. ${doing('Agents', t.agents, price)}.`;
};

// ── Never pay twice ──
// Written before the payment leaves, completed with its txid, cleared once bit-sign has recorded it. If the app closes
// in between, the next visit finishes this payment instead of offering to make another.

export interface PendingPass {
  quoteId: string;
  /** null: the wallet was asked to pay and never answered. */
  txid: string | null;
  at: number;
}
const KEY = (account: string, ticker: string) => `bwallet.roomPass.${account}.${ticker.toUpperCase()}`;
/** bit-sign records a payment up to a day after its quote. */
export const PENDING_MS = 24 * 3_600_000;

export const readPending = (account: string, ticker: string, now: number): PendingPass | null => {
  try {
    const p = JSON.parse(localStorage.getItem(KEY(account, ticker)) ?? 'null') as PendingPass | null;
    return p && typeof p.quoteId === 'string' && now - p.at < PENDING_MS ? p : null;
  } catch {
    return null;
  }
};
export const writePending = (account: string, ticker: string, p: PendingPass | null) => {
  try {
    if (p) localStorage.setItem(KEY(account, ticker), JSON.stringify(p));
    else localStorage.removeItem(KEY(account, ticker));
  } catch {
    /* no storage: the payment itself still carries its reference */
  }
};

const NEVER = new Set(['txid_used', 'quote_invalid', 'quote_used', 'quote_expired', 'underpaid', 'no_memo']);

export type ClaimResult =
  | { ok: true; inside: boolean; endsAt: string; note: string | null }
  | { ok: false; why: string; final: boolean };

/** Tell bit-sign about the payment. It can take a moment to be seen on chain, so "not yet" is asked again. */
export const claimPass = async (
  client: Pick<BchatClient, 'roomPassAction'>,
  ticker: string,
  p: { quoteId: string; txid: string; code?: string },
  tries = 6,
  waitMs = 2500,
): Promise<ClaimResult> => {
  for (let i = 0; ; i++) {
    try {
      const r = (await client.roomPassAction(ticker, {
        action: 'claim',
        quote_id: p.quoteId,
        txid: p.txid,
        ...(p.code ? { code: p.code } : {}),
      })) as {
        inside?: unknown;
        ends_at?: unknown;
        note?: unknown;
      };
      return {
        ok: true,
        inside: r.inside === true,
        endsAt: String(r.ends_at ?? ''),
        note: typeof r.note === 'string' ? r.note : null,
      };
    } catch (e) {
      const status = e instanceof ChatApiError ? e.status : 0;
      const again =
        status === 0 || status === 429 || status >= 500 || (e as { data?: { retry?: unknown } }).data?.retry === true;
      if (again && i < tries - 1) {
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      // Forget the payment only when bit-sign has said it can never count for this pass.
      const code = (e as { data?: { code?: unknown } }).data?.code;
      return {
        ok: false,
        why: e instanceof Error ? e.message : String(e),
        final: typeof code === 'string' && NEVER.has(code),
      };
    }
  }
};
