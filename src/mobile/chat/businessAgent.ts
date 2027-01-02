/**
 * Business agents in chat (bit-sign PR "Business agents", lib/business-agent-rules.ts): a room host
 * sets up an AI agent from their website; it answers customers and can propose an order.
 *
 * ⚠ MONEY MOVES ONLY HERE, ON THE CUSTOMER'S TAP. The agent's order message is a proposal. Pay
 * fetches the order from the server, `checkPaySpec` re-checks it (it is for me, it is open, the
 * address is a mainnet P2PKH, the sats match the order, the OP_RETURN is this order's reference,
 * the total is within the $100 v1 cap), the wallet's approval card shows it, and only "Allow"
 * sends. The model never sees keys and never chooses where the money goes: the server fixes
 * `pay_to` to the room owner's verified bWalletX address.
 */
import { useEffect, useState } from 'react';
import { paidOnChain } from '../payWait';
import type { BchatClient } from './api';
import type { ChatMessage } from './messages';

export const ORDER_EVENT = 'business_order';
export const ORDER_UPDATE_EVENT = 'business_order_update';
export const REPLY_EVENT = 'business_agent_reply';
export const AI_LABEL = 'AI agent';
export const ORDER_MAX_USD = 100;

const path = (ticker: string) => `/api/bitsign/rooms/${encodeURIComponent(ticker.replace(/^\$/, ''))}`;
const norm = (h: unknown) =>
  String(h ?? '')
    .trim()
    .replace(/^[@$]/, '')
    .toLowerCase();

export interface OrderLine {
  id: string;
  name: string;
  qty: number;
  unitUsd: number;
}
export type OrderStatus = 'proposed' | 'paid' | 'cancelled' | 'refunded';

export interface OrderCardInfo {
  orderId: string;
  customer: string;
  business: string;
  lines: OrderLine[];
  note: string;
  totalUsd: number;
  sats: number;
  expiresAt: string;
  status: OrderStatus;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v));

const linesOf = (v: unknown): OrderLine[] =>
  (Array.isArray(v) ? v : [])
    .map((x) => (x || {}) as Record<string, unknown>)
    .map((x) => ({ id: String(x.id ?? ''), name: String(x.name ?? ''), qty: num(x.qty), unitUsd: num(x.unitUsd) }))
    .filter((l) => l.name && l.qty > 0 && l.unitUsd > 0);

/** The agent's order message, else null. */
export const orderCardInfo = (m: Pick<ChatMessage, 'event_type' | 'event_payload'>): OrderCardInfo | null => {
  if (m.event_type !== ORDER_EVENT) return null;
  const p = (m.event_payload || {}) as Record<string, unknown>;
  const orderId = String(p.order_id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return null;
  return {
    orderId,
    customer: norm(p.customer),
    business: norm(p.business),
    lines: linesOf(p.items),
    note: typeof p.note === 'string' ? p.note : '',
    totalUsd: num(p.total_usd) || 0,
    sats: Math.floor(num(p.sats) || 0),
    expiresAt: String(p.expires_at ?? ''),
    status: 'proposed',
  };
};

/** Latest status per order id from the room's update events (paid / cancelled / refunded). */
export const orderStatuses = (
  messages: Pick<ChatMessage, 'event_type' | 'event_payload'>[],
): Map<string, OrderStatus> => {
  const out = new Map<string, OrderStatus>();
  for (const m of messages) {
    if (m.event_type !== ORDER_UPDATE_EVENT) continue;
    const p = (m.event_payload || {}) as Record<string, unknown>;
    const s = p.status;
    if (typeof p.order_id === 'string' && (s === 'paid' || s === 'cancelled' || s === 'refunded'))
      out.set(p.order_id, s);
  }
  return out;
};

/** An agent's message (reply or order): shows the "AI agent" label. */
export const isBusinessAgentMessage = (m: Pick<ChatMessage, 'event_type'>) =>
  m.event_type === REPLY_EVENT || m.event_type === ORDER_EVENT;

export const fmtUsd = (n: number) => `$${(Number(n) || 0).toFixed(2)}`;
export const isExpired = (iso: string, now = Date.now()) => !!iso && Date.parse(iso) < now;

// ── What the server says to pay, re-checked here ──

/** A second payment for an order that was already paid (bit-sign lib/order-money.ts order_surplus). */
export type SurplusStatus = 'open' | 'refunded' | 'kept';
export interface OrderSurplus {
  txid: string;
  sats: number;
  status: SurplusStatus;
  reason?: string;
  refund_id?: string | null;
  created_at?: string;
  resolved_at?: string | null;
}
/** A refund the server keeps (order_refunds): reserved before the wallet sends, then submitted / confirmed. */
export type RefundStatus = 'reserved' | 'submitted' | 'confirmed' | 'unknown' | 'cancelled';
export interface OrderRefund {
  id: string;
  sats: number;
  status: RefundStatus;
  txid: string | null;
  surplus_txid: string | null;
  refund_to?: string;
  approved_by?: string;
  created_at?: string;
  updated_at?: string;
}
/** A refund that may still send (or has sent) money: one per order at a time, on every device. */
export const OPEN_REFUND: readonly RefundStatus[] = ['reserved', 'submitted', 'unknown'];

export interface OrderRow {
  id: string;
  customer_handle: string;
  business_handle: string;
  items: unknown;
  note?: string | null;
  total_usd: number | string;
  sats: number | string;
  pay_to: string;
  pay_to_paymail?: string | null;
  /** The DISPLAY status: 'refunded' once the order's own payment is refunded in full. */
  status: OrderStatus;
  expires_at: string;
  paid_txid?: string | null;
  paid_sats?: number | string | null;
  refund_to?: string | null;
  refund_txid?: string | null;
  created_at: string;
  // Servers with refund records (bit-sign PR 907). Absent on older servers.
  /** The row's own status (stays 'paid' after a refund). */
  recorded_status?: OrderStatus;
  surplus?: OrderSurplus[];
  refunds?: OrderRefund[];
  refundable_sats?: number;
  refunded_sats?: number;
  open_refund?: OrderRefund | null;
  /** Another tap of Pay (this or another device) holds the order until then: a payment is on its way (bit-sign #908). */
  paying_until?: string | null;
}
export interface PaySpec {
  address: string;
  sats: number;
  data: string[];
  reference: string;
}
export interface OrderDetail {
  order: OrderRow;
  pay: PaySpec | null;
  refund: { address: string; data: string[] } | null;
}

const P2PKH = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/;
const hexOf = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');
export const orderReference = (id: string) => `bchatx-order:${id}`;
export const refundReference = (id: string) => `bchatx-refund:${id}`;

/** The BSV price moves while an order waits: this much over its dollars is still fine. */
const PRICE_SLACK = 1.25;

export type PayCheck = { ok: true; spec: PaySpec } | { ok: false; why: string };

export const PAY_ON_ITS_WAY = 'A payment for this order is already on its way. Check again in a few minutes.';
/** Is a payment for this order on its way (the server's hold, bit-sign #908)? */
export const payingNow = (o: Pick<OrderRow, 'paying_until'>, now = Date.now()) =>
  !!o.paying_until && Date.parse(o.paying_until) > now;

/** Defence in depth: the wallet refuses a spec that is not exactly this open order, for me. */
export const checkPaySpec = (
  d: OrderDetail | null,
  me: string,
  expected?: Pick<OrderCardInfo, 'orderId' | 'sats'> & Partial<Pick<OrderCardInfo, 'business' | 'totalUsd'>>,
  /** Dollars a BSV, from this wallet's own price source: the sats must be about what the dollars say. */
  bsvUsd = 0,
): PayCheck => {
  if (!d?.order) return { ok: false, why: 'Order not found' };
  const o = d.order;
  if (norm(o.customer_handle) !== norm(me)) return { ok: false, why: 'This order is for someone else' };
  if (o.status !== 'proposed') return { ok: false, why: `This order is ${o.status}` };
  if (isExpired(o.expires_at))
    return { ok: false, why: 'This order has expired. Ask the agent again for a fresh price.' };
  if (payingNow(o)) return { ok: false, why: PAY_ON_ITS_WAY };
  const s = d.pay;
  if (!s) return { ok: false, why: 'This order cannot be paid' };
  if (expected && expected.orderId !== o.id) return { ok: false, why: 'Order mismatch' };
  if (expected?.business !== undefined && expected.business !== norm(o.business_handle))
    return { ok: false, why: 'This order is for another business than the one shown; not paying' };
  if (expected?.totalUsd !== undefined && Math.abs(expected.totalUsd - Number(o.total_usd)) >= 0.005)
    return { ok: false, why: 'The total is not the one shown; not paying' };
  if (!P2PKH.test(s.address) || s.address !== o.pay_to)
    return { ok: false, why: 'The payment address looks wrong; not paying' };
  const sats = Number(s.sats);
  if (
    !Number.isInteger(sats) ||
    sats <= 0 ||
    sats !== Number(o.sats) ||
    (expected && expected.sats && expected.sats !== sats)
  ) {
    return { ok: false, why: 'The amount does not match the order; not paying' };
  }
  if (!(Number(o.total_usd) > 0) || Number(o.total_usd) > ORDER_MAX_USD)
    return { ok: false, why: `Orders in chat are limited to $${ORDER_MAX_USD}` };
  if (bsvUsd > 0 && (sats / 1e8) * bsvUsd > Number(o.total_usd) * PRICE_SLACK + 0.01)
    return { ok: false, why: `That is more BSV than $${Number(o.total_usd).toFixed(2)} at today’s price; not paying` };
  if (s.data.length !== 1 || s.data[0] !== hexOf(orderReference(o.id)))
    return { ok: false, why: 'The order reference is wrong; not paying' };
  return { ok: true, spec: { ...s, sats } };
};

/** The two outputs the wallet sends: the business, and the order's reference (so the payment is provably mine). */
export const payRequests = (s: PaySpec) => [
  { address: s.address, satoshis: s.sats },
  { satoshis: 0, data: s.data },
];

/** The OP_RETURN a refund carries: this order's refund reference. */
export const refundData = (orderId: string) => [hexOf(refundReference(orderId))];

/** Does the server keep refund records (bit-sign PR 907)? Its orders carry `refundable_sats`. */
export const keepsRefunds = (o: Pick<OrderRow, 'refundable_sats'>) => typeof o.refundable_sats === 'number';

export const REFUND_MAYBE = 'Refund may have gone out — checking';
export const REFUND_WAITING = 'Refund sent, waiting for the network';

const satsOf = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));

/** Why a new refund is refused while one is open on the server. */
export const openRefundWhy = (r: Pick<OrderRefund, 'status'>) =>
  r.status === 'unknown'
    ? `${REFUND_MAYBE}. No new refund until it is settled.`
    : r.status === 'submitted'
      ? `${REFUND_WAITING}.`
      : 'A refund for this order is already in progress.';

/** Sats of the order's OWN payment still refundable (its extra payments are refunded one by one). */
export const orderRefundableSats = (o: OrderRow) => {
  if (!keepsRefunds(o)) return o.status === 'paid' && !o.refund_txid ? satsOf(o.sats) : 0;
  if ((o.recorded_status ?? o.status) !== 'paid') return 0;
  const out = (o.refunds || [])
    .filter((r) => !r.surplus_txid && (r.status === 'confirmed' || OPEN_REFUND.includes(r.status)))
    .reduce((a, r) => a + satsOf(r.sats), 0);
  return Math.max(0, Math.min(satsOf(o.paid_sats ?? o.sats) - out, satsOf(o.refundable_sats)));
};

/**
 * What the business may refund now. `legacy` is the old one-step spec (send, then record the txid), used when the
 * server has no refund records, or answers refund_reserve as an older server would.
 */
export type RefundPlan =
  | { ok: true; sats: number; legacy: { address: string; data: string[]; sats: number } | null }
  | { ok: false; why: string };

export const refundCheck = (d: OrderDetail | null, me: string, surplusTxid?: string): RefundPlan => {
  if (!d?.order) return { ok: false, why: 'This order cannot be refunded here' };
  const o = d.order;
  if (norm(o.business_handle) !== norm(me)) return { ok: false, why: 'Only the business refunds' };
  // The server's open refund is the real guard: it blocks a second refund on every device.
  if (o.open_refund) return { ok: false, why: openRefundWhy(o.open_refund) };
  const legacyOk =
    !!d.refund &&
    o.status === 'paid' &&
    !o.refund_txid &&
    P2PKH.test(d.refund.address) &&
    d.refund.address === o.refund_to &&
    d.refund.data.length === 1 &&
    d.refund.data[0] === hexOf(refundReference(o.id));
  const legacy = legacyOk && d.refund ? { address: d.refund.address, data: d.refund.data, sats: satsOf(o.sats) } : null;

  if (!keepsRefunds(o)) {
    // An older server: today's one-step refund of the whole order.
    if (surplusTxid) return { ok: false, why: 'Extra payments cannot be refunded here yet' };
    if (!d.refund) return { ok: false, why: 'This order cannot be refunded here' };
    if (o.status !== 'paid') return { ok: false, why: `This order is ${o.status}` };
    if (o.refund_txid) return { ok: false, why: 'This order was already refunded' };
    if (!P2PKH.test(d.refund.address) || d.refund.address !== o.refund_to)
      return { ok: false, why: 'Unknown refund address' };
    if (!legacy) return { ok: false, why: 'Refund reference is wrong' };
    return { ok: true, sats: legacy.sats, legacy };
  }

  if (surplusTxid) {
    const s = (o.surplus || []).find((x) => x.txid === surplusTxid);
    if (!s) return { ok: false, why: 'Unknown extra payment' };
    if (s.status !== 'open') return { ok: false, why: `That extra payment is ${s.status}` };
    const sats = Math.min(satsOf(s.sats), satsOf(o.refundable_sats));
    if (sats <= 0) return { ok: false, why: 'Nothing left to refund on this order' };
    return { ok: true, sats, legacy: null };
  }
  if ((o.recorded_status ?? o.status) !== 'paid') return { ok: false, why: `This order is ${o.status}` };
  if (!o.refund_to || !P2PKH.test(o.refund_to)) return { ok: false, why: 'Unknown refund address' };
  const sats = orderRefundableSats(o);
  if (sats <= 0) return { ok: false, why: 'This order was already refunded' };
  return { ok: true, sats, legacy };
};

// ── Profile (the host's editor) ──

export interface BizItem {
  id?: string;
  name: string;
  description: string;
  priceUsd: number | null;
}
export interface BizFaq {
  q: string;
  a: string;
}
export interface BizProfile {
  name: string;
  summary: string;
  items: BizItem[];
  faqs: BizFaq[];
  tone: string;
  hours: string;
  sourceUrl: string;
}
export interface BizConfig {
  handle: string;
  enabled: boolean;
  draft: BizProfile | null;
  profile: BizProfile | null;
  publishedAt: string | null;
  orderMaxUsd: number;
  payments: { ready: boolean; paymail: string | null; address: string | null };
}
export interface BizState {
  canEdit: boolean;
  agent: (BizProfile & { handle: string; label: string }) | null;
  config: BizConfig | null;
}

export const emptyProfile = (): BizProfile => ({
  name: '',
  summary: '',
  items: [],
  faqs: [],
  tone: '',
  hours: '',
  sourceUrl: '',
});

/** Price text the host typed → dollars, or null ("not stated"). */
export const parsePriceInput = (s: string): number | null => {
  const t = String(s || '').replace(/[$,\s]/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 && n <= 100_000 ? Math.round(n * 100) / 100 : null;
};

export const looksLikeUrl = (s: string) => {
  try {
    const u = new URL(/^https?:\/\//i.test(s.trim()) ? s.trim() : `https://${s.trim()}`);
    return (u.protocol === 'https:' || u.protocol === 'http:') && /\./.test(u.hostname);
  } catch {
    return false;
  }
};
export const normaliseUrl = (s: string) => (/^https?:\/\//i.test(s.trim()) ? s.trim() : `https://${s.trim()}`);

// ── Calls ──

export const getBusiness = async (c: BchatClient, ticker: string) =>
  (await c.request('GET', `${path(ticker)}/business-agent`)) as BizState;
export const draftBusiness = async (c: BchatClient, ticker: string, url: string) =>
  (
    (await c.request('POST', `${path(ticker)}/business-agent`, { action: 'draft', url: normaliseUrl(url) })) as {
      draft: BizProfile;
    }
  ).draft;
export const saveBusiness = async (c: BchatClient, ticker: string, profile: BizProfile, publish: boolean) =>
  c.request('POST', `${path(ticker)}/business-agent`, { action: publish ? 'publish' : 'save', profile });
export const disableBusiness = async (c: BchatClient, ticker: string) =>
  c.request('POST', `${path(ticker)}/business-agent`, { action: 'disable' });
export const listOrders = async (c: BchatClient, ticker: string) =>
  (await c.request('GET', `${path(ticker)}/orders`)) as { orders: OrderRow[]; isOwner: boolean };
export const getOrder = async (c: BchatClient, ticker: string, id: string) =>
  (await c.request('GET', `${path(ticker)}/orders/${encodeURIComponent(id)}`)) as OrderDetail;
export const recordOrderPayment = async (c: BchatClient, ticker: string, id: string, txid: string) =>
  c.request('POST', `${path(ticker)}/orders/${encodeURIComponent(id)}`, { txid });
export const cancelOrder = async (c: BchatClient, ticker: string, id: string) =>
  c.request('POST', `${path(ticker)}/orders/${encodeURIComponent(id)}`, { action: 'cancel' });
/** The OLD one-step refund record (servers before refund records; still accepted by newer ones). */
export const recordRefund = async (c: BchatClient, ticker: string, id: string, txid: string) =>
  c.request('POST', `${path(ticker)}/orders/${encodeURIComponent(id)}`, { action: 'refunded', txid });

// Refunds with server records (bit-sign PR 907): reserve → send exactly `pay` → submitted → confirmed.

/** What to send for a reserved refund: the customer's address, the reserved sats, this order's refund reference. */
export interface RefundPay {
  address: string;
  sats: number;
  data: string[];
  reference?: string;
}
export interface ReserveReply {
  refund: OrderRefund;
  pay: RefundPay;
  order?: OrderRow;
}
const orderPost = (c: BchatClient, ticker: string, id: string, body: Record<string, unknown>) =>
  c.request('POST', `${path(ticker)}/orders/${encodeURIComponent(id)}`, body);
export const reserveRefund = async (c: BchatClient, ticker: string, id: string, sats: number, surplusTxid?: string) =>
  (await orderPost(c, ticker, id, {
    action: 'refund_reserve',
    refund_sats: sats,
    ...(surplusTxid ? { surplus_txid: surplusTxid } : {}),
  })) as ReserveReply;
export const refundSubmitted = (c: BchatClient, ticker: string, id: string, refundId: string, txid: string) =>
  orderPost(c, ticker, id, { action: 'refund_submitted', refund_id: refundId, txid });
export const refundUnknown = (c: BchatClient, ticker: string, id: string, refundId: string) =>
  orderPost(c, ticker, id, { action: 'refund_unknown', refund_id: refundId });
export const refundConfirmed = (c: BchatClient, ticker: string, id: string, refundId: string, txid?: string) =>
  orderPost(c, ticker, id, { action: 'refund_confirmed', refund_id: refundId, ...(txid ? { txid } : {}) });
/** The refund to this address, if the network has one of exactly this amount since it was set aside. */
export const refundOnChain = async (
  to: string | null | undefined,
  r: Pick<OrderRefund, 'sats' | 'created_at'>,
  look: ReturnType<typeof paidOnChain> = paidOnChain(),
): Promise<string | null> =>
  to && P2PKH.test(to) ? look(to, Number(r.sats), Date.parse(r.created_at ?? '') || 0) : null;
export const REFUND_IS_OUT = (txid: string) =>
  `A payment of this amount to them is already on the network (${txid.slice(0, 8)}…), so this refund was not cancelled.`;

export const refundCancel = (c: BchatClient, ticker: string, id: string, refundId: string) =>
  orderPost(c, ticker, id, { action: 'refund_cancel', refund_id: refundId });
export const keepSurplus = (c: BchatClient, ticker: string, id: string, surplusTxid: string) =>
  orderPost(c, ticker, id, { action: 'surplus_keep', surplus_txid: surplusTxid });

type Refusal = { status?: unknown; message?: unknown; data?: unknown } | null;
const refusalText = (e: Refusal) =>
  `${typeof e?.message === 'string' ? e.message : ''} ${String((e?.data as { error?: unknown } | null)?.error ?? '')}`;

/**
 * An older server's answer to refund_reserve: it took the owner's POST for a customer's payment ("Only the customer
 * records a payment", 403), or a 400 that names the action. Nothing was reserved, so the old flow runs instead.
 */
export const isOldServerRefusal = (e: unknown) => {
  const x = e as Refusal;
  const text = refusalText(x);
  if (x?.status === 403) return /only the customer records a payment/i.test(text);
  if (x?.status === 400) return /refund_reserve|unknown action/i.test(text);
  return false;
};

/** A 409 that says the payment WAS recorded: an extra payment on an order already paid (code 'surplus'). */
export const isSurplusRecorded = (e: unknown) => {
  const x = e as Refusal;
  return x?.status === 409 && (x.data as { code?: unknown } | null)?.code === 'surplus';
};

/** Record a broadcast payment, retrying a few times: the money has gone, the record must follow. */
export const recordWithRetry = async (fn: () => Promise<unknown>, tries = 4, waitMs = 1500): Promise<boolean> => {
  for (let i = 0; i < tries; i++) {
    try {
      await fn();
      return true;
    } catch {
      if (i < tries - 1) await new Promise((r) => setTimeout(r, waitMs * (i + 1)));
    }
  }
  return false;
};

/**
 * "Payment on its way" (bit-sign #908): just before sending, the wallet holds the order on the server for one tap of
 * Pay, so the customer's other device sees "on its way" instead of paying again. A 409 (another attempt holds it, or the
 * order was paid or cancelled meanwhile) stops the send. Anything else (a server before #908, no network) lets the
 * payment go on as before: the hold guards against a mistake, and a payment that lands twice is still recorded and
 * refundable (bit-sign #907).
 */
export const newPayAttempt = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export const holdForPay = async (
  c: BchatClient,
  ticker: string,
  id: string,
  attempt: string,
): Promise<{ ok: true } | { ok: false; why: string }> => {
  try {
    await orderPost(c, ticker, id, { action: 'pay_start', attempt });
    return { ok: true };
  } catch (e) {
    const x = e as Refusal;
    if (x?.status !== 409) return { ok: true };
    const d = x.data as { code?: unknown; error?: unknown } | null;
    if (d?.code === 'payment_pending') return { ok: false, why: PAY_ON_ITS_WAY };
    const said = typeof d?.error === 'string' ? d.error : typeof x.message === 'string' ? x.message : '';
    return { ok: false, why: said || 'This order cannot be paid now' };
  }
};

/** Nothing went out: let the order go at once (else the hold simply runs out). Never throws. */
export const releasePayHold = async (c: BchatClient, ticker: string, id: string, attempt: string) => {
  try {
    await orderPost(c, ticker, id, { action: 'pay_abort', attempt });
  } catch {
    /* the hold runs out by itself */
  }
};

export const SURPLUS_RECORDED = 'Extra payment recorded. The business can refund it.';

/**
 * The customer's payment, recorded with retries. 'surplus' = the server stored it as an extra payment (409 code
 * 'surplus'): recorded all the same, so it is never offered for "retry saving". null = not recorded.
 */
export const recordPaymentWithRetry = async (
  c: BchatClient,
  ticker: string,
  id: string,
  txid: string,
  tries = 4,
  waitMs = 1500,
): Promise<'recorded' | 'surplus' | null> => {
  let out: 'recorded' | 'surplus' = 'recorded';
  const ok = await recordWithRetry(
    async () => {
      try {
        await recordOrderPayment(c, ticker, id, txid);
        out = 'recorded';
      } catch (e) {
        if (!isSurplusRecorded(e)) throw e;
        out = 'surplus';
      }
    },
    tries,
    waitMs,
  );
  return ok ? out : null;
};

/** Does the room have a business agent (or could this person set one up)? One GET per room open. */
export const useBusinessPresence = (client: BchatClient, ticker: string, isOwner: boolean) => {
  const [present, setPresent] = useState(false);
  useEffect(() => {
    let live = true;
    getBusiness(client, ticker)
      .then((s) => live && setPresent(!!s.agent || s.canEdit))
      .catch(() => live && setPresent(false));
    return () => {
      live = false;
    };
  }, [client, ticker, isOwner]);
  return present;
};
