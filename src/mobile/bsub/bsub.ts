/**
 * Subscribe to b (RB, 19 Dec 2026): $20 a month buys $b2000 to spend with b. 1 $b = 1 US cent, counted to 8
 * decimals; unused $b rolls over. The server (bit-sign, /api/bitsign/b/*) holds the balance and the Stripe
 * subscription; this module only reads and formats what it says (notes/subscribe-to-b-plan.md).
 *
 * Never in a store build (Apple 3.1.1): everything here is imported lazily behind B_SUBSCRIBE_ENABLED.
 */
import { ChatApiError, type BchatClient } from '../chat/api';
import { isNative } from '../native';
import { isWalletOrigin } from '../passkey/openHere';

export const B_API = '/api/bitsign/b/';
/** The $b card's id in the Wallet's carousel (cardSkins.ts gives it its gold skin). */
export const B_CARD_ID = 'b';

export const B_COPY = {
  title: 'Subscribe to b',
  price: '$20 a month',
  line: '$b2000 each month to spend with b. Unused $b rolls over. Cancel any time.',
  subscribe: 'Subscribe',
  manage: 'Manage',
} as const;

export type BPlanStatus = 'active' | 'past_due' | 'canceled' | 'none';

export type BStatus = {
  /** Balance in units: 1 unit = 0.00000001 $b. */
  units: bigint;
  subscribed: boolean;
  status: BPlanStatus;
  /** ISO date the next $b2000 lands, when subscribed. */
  renewsAt: string | null;
  priceUsd: number;
  perMonth: string;
};

const UNITS_PER_B = 100_000_000n;
const STATUSES: readonly BPlanStatus[] = ['active', 'past_due', 'canceled', 'none'];

/** "2000.00000000" (or "2000", "0.5") → units. Anything malformed → null. */
export const parseBAmount = (s: unknown): bigint | null => {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,15})(?:\.(\d{1,8}))?$/.exec(s.trim());
  if (!m) return null;
  return BigInt(m[1]) * UNITS_PER_B + BigInt((m[2] ?? '').padEnd(8, '0'));
};

/** The /status reply, read defensively: a bad or missing field means "not subscribed, nothing held". */
export const parseStatus = (data: unknown): BStatus => {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const fromUnits = typeof d.units === 'string' && /^\d{1,24}$/.test(d.units) ? BigInt(d.units) : null;
  const units = fromUnits ?? parseBAmount(d.balance) ?? 0n;
  const status = STATUSES.includes(d.status as BPlanStatus) ? (d.status as BPlanStatus) : 'none';
  return {
    units,
    subscribed: d.subscribed === true,
    status,
    renewsAt: typeof d.renewsAt === 'string' && !Number.isNaN(Date.parse(d.renewsAt)) ? d.renewsAt : null,
    priceUsd: typeof d.priceUsd === 'number' && d.priceUsd > 0 ? d.priceUsd : 20,
    perMonth: typeof d.perMonth === 'string' && /^\d{1,9}$/.test(d.perMonth) ? d.perMonth : '2000',
  };
};

/**
 * Units → "$b2,000.00" (2 decimals, rounded down so it never shows more than is held) or "$b2,000.00000000" (8).
 */
export const formatB = (units: bigint, decimals: 2 | 8 = 2): string => {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / UNITS_PER_B;
  const frac = (abs % UNITS_PER_B).toString().padStart(8, '0').slice(0, decimals);
  return `${neg ? '-' : ''}$b${whole.toLocaleString('en-US')}.${frac}`;
};

/**
 * What a paid Ask b turn cost, quietly: "spent $b0.0123". Trailing zeros go but at least 2 decimals stay, so
 * a turn never reads "spent $b0" (anything spent shows up to 8 decimals).
 */
export const formatSpent = (spent: string): string | null => {
  const u = parseBAmount(spent);
  if (u === null || u <= 0n) return null;
  const full = formatB(u, 8);
  const [w, f] = full.split('.');
  const trimmed = f.replace(/0+$/, '').padEnd(2, '0');
  return `spent ${w}.${trimmed}`;
};

/** The plan's state in one short line (renewal date, a failed payment, or a cancelled plan); null when none. */
export const renewLine = (s: BStatus, locale?: string): string | null => {
  if (s.status === 'past_due') return 'Your last payment didn’t go through. Update your card in Manage.';
  if (s.status === 'canceled') return 'Your plan is cancelled. Your $b stays yours to spend.';
  if (!s.subscribed || !s.renewsAt) return null;
  const d = new Date(s.renewsAt).toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  return `Next $b${s.perMonth} on ${d}.`;
};

/** The $b card shows when there is something to show: a balance, or a live subscription. */
export const showBCard = (s: BStatus | null): boolean => !!s && (s.units > 0n || s.subscribed);

/**
 * Where Stripe sends the user back: Ask b on this wallet's own web origin, else on the hosted wallet (the phone's
 * WebView origin is https://localhost on Android, which a browser cannot come back to).
 */
export const bReturnUrl = (origin: string | undefined = globalThis.location?.origin): string =>
  origin && isWalletOrigin(origin) ? `${origin}/m/ask-b` : 'https://web.bwalletx.com/m/ask-b';

/** Only Stripe's own pages (checkout.stripe.com, billing.stripe.com) are opened from these replies. */
export const isStripeUrl = (url: unknown): url is string => {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'stripe.com' || u.hostname.endsWith('.stripe.com'));
  } catch {
    return false;
  }
};

const urlFrom = (data: unknown): string => {
  const url = (data as { url?: unknown } | null)?.url;
  if (!isStripeUrl(url)) throw new Error('No payment link came back. Try again.');
  return url;
};

export const fetchBStatus = async (c: BchatClient): Promise<BStatus> =>
  parseStatus(await c.scopedCall(B_API, 'GET', '/api/bitsign/b/status'));

/** Stripe Checkout for the $20/month plan. */
export const startBSubscribe = async (c: BchatClient): Promise<string> =>
  urlFrom(await c.scopedCall(B_API, 'POST', '/api/bitsign/b/subscribe', { returnUrl: bReturnUrl() }));

/** Stripe's customer portal: card, invoices, cancel. */
export const openBManage = async (c: BchatClient): Promise<string> =>
  urlFrom(await c.scopedCall(B_API, 'POST', '/api/bitsign/b/manage', { returnUrl: bReturnUrl() }));

/**
 * Open a Checkout or portal link. Phone: the system browser (Capacitor's `_system`); Stripe never runs inside our
 * WebView. Web wallet: the same tab, since the link arrives after a network wait and Safari blocks a late pop-up;
 * Stripe brings the user back to /m/ask-b. Anywhere else (the extension): a new tab.
 */
export const openOutside = (
  url: string,
  native = isNative,
  sameTab = isWalletOrigin(globalThis.location?.origin ?? ''),
  open: (u: string, t: string, f?: string) => unknown = (u, t, f) => window.open(u, t, f),
  go: (u: string) => void = (u) => window.location.assign(u),
) => {
  try {
    if (native) open(url, '_system');
    else if (sameTab) go(url);
    else open(url, '_blank', 'noopener,noreferrer');
  } catch {
    /* no window (tests) */
  }
};

export const B_CLOSED_TEXT = 'Subscribing isn’t open yet.';

/** What a failed Subscribe or Manage means for the card (bit-sign #911's codes). */
export type BFailure =
  | { kind: 'closed' } // 503 not_configured: quietly say it isn't open yet, no button
  | { kind: 'manage' } // 409 already_subscribed (past_due counts): offer Manage
  | { kind: 'subscribe' } // 404 no_subscription: offer Subscribe
  | { kind: 'error'; text: string };

export const bFailure = (e: unknown): BFailure => {
  const code = e instanceof ChatApiError ? (e.data as { code?: unknown } | null)?.code : null;
  const status = e instanceof ChatApiError ? e.status : 0;
  if (code === 'not_configured' || (status === 503 && !code)) return { kind: 'closed' };
  if (code === 'already_subscribed' || status === 409) return { kind: 'manage' };
  if (code === 'no_subscription') return { kind: 'subscribe' };
  return { kind: 'error', text: e instanceof Error && e.message ? e.message : 'Something went wrong. Try again.' };
};

/** Stripe's return (`?b=subscribed` / `?b=cancelled` on returnUrl), or null. */
export const bReturnParam = (search: string): 'subscribed' | 'cancelled' | null => {
  const v = new URLSearchParams(search).get('b');
  return v === 'subscribed' || v === 'cancelled' ? v : null;
};
