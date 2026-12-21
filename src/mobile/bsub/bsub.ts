/**
 * Subscribe to b (RB, 19 Dec 2026): $20 a month buys 2,000 b credits to spend on b's AI: Ask b replies, bPicturesX
 * pictures and bVoucherX card art. Plain b credits (RB, 19 Dec 2026: "yes, switch it to plain b credits"): whole
 * numbers, no $ sign, no decimals. Unused credits roll over.
 *
 * b credits are NOT transferable, have no cash value, can't be cashed out and are not a token: they are a balance in
 * bit-sign's database and nothing goes on chain. The server (bit-sign, /api/bitsign/b/*) holds the balance and the
 * Stripe subscription; this module only reads and formats what it says (notes/subscribe-to-b-plan.md).
 *
 * Units: the server counts in ledger units, 100,000,000 to one credit (one credit = one US cent of the $20). Screens
 * only ever show whole credits: a balance rounded down (never more than is held), a charge rounded up.
 *
 * Never in a store build (Apple 3.1.1): everything here is imported lazily behind B_SUBSCRIBE_ENABLED.
 */
import { ChatApiError, type BchatClient } from '../chat/api';
import { isNative } from '../native';
import { isWalletOrigin } from '../passkey/openHere';

export const B_API = '/api/bitsign/b/';
/** The b credits card's id in the Wallet's carousel (cardSkins.ts gives it its gold skin). */
export const B_CARD_ID = 'b';

export const B_COPY = {
  title: 'Subscribe to b',
  price: '$20 a month',
  line: '2,000 b credits each month for b’s AI: Ask b, bPicturesX and bVoucherX art. Unused credits roll over. Cancel any time.',
  fine: 'b credits have no cash value. They can’t be transferred or cashed out.',
  subscribe: 'Subscribe',
  manage: 'Manage',
} as const;

export type BPlanStatus = 'active' | 'past_due' | 'canceled' | 'none';

export type BStatus = {
  /** Balance in ledger units: 100,000,000 units = 1 b credit. */
  units: bigint;
  subscribed: boolean;
  status: BPlanStatus;
  /** ISO date the next month's credits land, when subscribed. */
  renewsAt: string | null;
  priceUsd: number;
  perMonth: string;
  /**
   * The server says this account can subscribe now. Missing (an older server, or payments not switched on): false, so
   * the wallet never offers a Subscribe button that can only answer "isn't open yet".
   */
  open: boolean;
};

/** Ledger units per b credit (bit-sign's ledger keeps 8 decimal places underneath; screens never show them). */
export const UNITS_PER_CREDIT = 100_000_000n;
const STATUSES: readonly BPlanStatus[] = ['active', 'past_due', 'canceled', 'none'];

/**
 * A credit amount from the server → units. "2000" is how bit-sign writes it now; "2000.00000000" is how the first
 * server (#911) wrote it, still read. Anything malformed → null.
 */
export const parseCredits = (s: unknown): bigint | null => {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,15})(?:\.(\d{1,8}))?$/.exec(s.trim());
  if (!m) return null;
  return BigInt(m[1]) * UNITS_PER_CREDIT + BigInt((m[2] ?? '').padEnd(8, '0'));
};

/** The /status reply, read defensively: a bad or missing field means "not subscribed, nothing held". */
export const parseStatus = (data: unknown): BStatus => {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const fromUnits = typeof d.units === 'string' && /^\d{1,24}$/.test(d.units) ? BigInt(d.units) : null;
  const units = fromUnits ?? parseCredits(d.credits) ?? parseCredits(d.balance) ?? 0n;
  const status = STATUSES.includes(d.status as BPlanStatus) ? (d.status as BPlanStatus) : 'none';
  return {
    units,
    subscribed: d.subscribed === true,
    status,
    renewsAt: typeof d.renewsAt === 'string' && !Number.isNaN(Date.parse(d.renewsAt)) ? d.renewsAt : null,
    priceUsd: typeof d.priceUsd === 'number' && d.priceUsd > 0 ? d.priceUsd : 20,
    perMonth: typeof d.perMonth === 'string' && /^\d{1,9}$/.test(d.perMonth) ? d.perMonth : '2000',
    open: d.open === true,
  };
};

/** Units → whole credits, rounded down (a balance never shows more than is held). Never negative. */
export const wholeCredits = (units: bigint): bigint => (units > 0n ? units / UNITS_PER_CREDIT : 0n);

/** "2,000" — a number only, no $ sign, no decimals. */
export const formatCredits = (units: bigint): string => wholeCredits(units).toLocaleString('en-US');

/** "2,000 b credits", "1 b credit". */
export const creditsText = (units: bigint): string =>
  `${formatCredits(units)} b credit${wholeCredits(units) === 1n ? '' : 's'}`;

/**
 * What a paid Ask b turn used, quietly: "used 2 b credits". Rounded UP to a whole credit (the server charges whole
 * credits; an older server's fraction still reads as at least 1), so a paid turn never reads "used 0".
 */
export const formatSpent = (spent: string): string | null => {
  const u = parseCredits(spent);
  if (u === null || u <= 0n) return null;
  const n = (u + UNITS_PER_CREDIT - 1n) / UNITS_PER_CREDIT;
  return `used ${creditsText(n * UNITS_PER_CREDIT)}`;
};

/** The plan's state in one short line (renewal date, a failed payment, or a cancelled plan); null when none. */
export const renewLine = (s: BStatus, locale?: string): string | null => {
  if (s.status === 'past_due') return 'Your last payment didn’t go through. Update your card in Manage.';
  if (s.status === 'canceled') return 'Your plan is cancelled. Your b credits stay yours to spend.';
  if (!s.subscribed || !s.renewsAt) return null;
  const d = new Date(s.renewsAt).toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  return `Next ${creditsText(BigInt(s.perMonth) * UNITS_PER_CREDIT)} on ${d}.`;
};

/** Offer the plan: only while the server says it is open and there is no plan yet. */
export const canSubscribe = (s: BStatus | null): boolean => !!s && s.open && !s.subscribed && s.status !== 'past_due';

/** The b credits card shows when there is something to show: at least one whole credit, or a live subscription. */
export const showBCard = (s: BStatus | null): boolean => !!s && (wholeCredits(s.units) > 0n || s.subscribed);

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
