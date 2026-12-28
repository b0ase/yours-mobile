import { Utils, type WalletInterface } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import {
  AD_LIMITS,
  CARDS_API,
  CardError,
  checkQuote,
  NOT_SENT,
  payCardQuote,
  PENDING_BACKOFF_MS,
  sendStuckPayment,
  type AdFormatId,
  type BadOffer,
  type CardQuote,
  type Fetch,
  type QuoteLimits,
} from './api';
import { isStillSending, paidOnChain, payWithin, resolvePending } from '../payWait';

/**
 * bAds, made by b: 3 drafts to choose from, 1 change, then the finished picture and a 6-second loop, for one payment.
 * Client for the card service's own bAd routes. bWalletX only, like the rest of cards/ (GREETING_CARDS_ENABLED).
 *
 * Everything is made on the service, so the app can be closed at any point. An order is opened by a secret this wallet
 * derives from its own keys: the same on every device with this wallet, never shown, and no site can ask for it
 * (services/reservedProtocolList.ts). So there is nothing to keep on the device except a payment not handed in yet.
 */
export type BadPart = 'draft1' | 'draft2' | 'draft3' | 'still' | 'loop';
export type BadState = 'unpaid' | 'drafts' | 'pick' | 'change' | 'loop' | 'done' | 'refund';
export type BadOrder = {
  id: string;
  state: BadState;
  business: string;
  headline: string;
  offer: string;
  format: AdFormatId;
  sats: number;
  pick: number | null;
  files: { part: BadPart; mime: string; bytes: number; sha256: string }[];
  /** The best picture made so far (what a refunded order still keeps). */
  best: BadPart | null;
  /** A piece didn't come out the first time; b is trying again, free. */
  retrying: boolean;
  /** b has reached today's limit; this order carries on tomorrow. */
  waiting: boolean;
  refunded: boolean;
  keepUntil: string | null;
};
export type BadBrief = {
  business: string;
  headline: string;
  offer: string;
  audience?: string;
  style?: string;
  colours?: string;
  format: AdFormatId;
};
export const BAD_LIMITS = { ...AD_LIMITS, headline: 60, change: 200 } as const;
export const DRAFTS: readonly BadPart[] = ['draft1', 'draft2', 'draft3'];

export const badSecret = async (wallet: Pick<WalletInterface, 'createHmac'>): Promise<string> => {
  const { hmac } = await wallet.createHmac({
    protocolID: [2, 'bwallet bads'],
    keyID: '1',
    counterparty: 'self',
    data: Utils.toArray('bWalletX bAd orders', 'utf8'),
  });
  return Utils.toHex(hmac);
};

const refusedText = (why: unknown) => {
  const w = (typeof why === 'string' ? why : '').trim().replace(/[.!\s]+$/, '');
  return w ? `b can't make that: ${w}.` : "b can't make that.";
};

const call = async (f: Fetch, secret: string, path: string, body?: unknown): Promise<Response> => {
  let r: Response;
  try {
    r = await f(`${CARDS_API}/v1/cards/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new CardError("Couldn't reach b. Check your connection.", 'http');
  }
  if (r.ok) return r;
  const j = (await r.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
  const said = String(j.message || j.error || `The service said ${r.status}`);
  if (r.status === 422) throw new CardError(refusedText(j.error), 'refused', 422);
  if (r.status === 410) throw new CardError('That price ran out. Start again for a new one.', 'expired', 410);
  if (r.status === 402 && /not found|yet/i.test(said)) throw new CardError(said, 'payment_pending', 402);
  throw new CardError(said, r.status === 503 ? 'unavailable' : 'http', r.status);
};
const json = async <T>(r: Response) => (await r.json()) as T;

/** Trimmed and capped, optional lines left out. Throws when something needed is missing. */
export const badQuoteBody = (b: BadBrief) => {
  const t = (k: 'business' | 'headline' | 'offer' | 'audience' | 'style' | 'colours') =>
    (b[k] ?? '').trim().slice(0, BAD_LIMITS[k]);
  if (!t('business')) throw new CardError("Say your business's name.", 'bad_quote');
  if (!t('headline')) throw new CardError('Write the headline.', 'bad_quote');
  if (!t('offer')) throw new CardError('Say what the ad is for.', 'bad_quote');
  return {
    kind: 'bad' as const,
    business: t('business'),
    headline: t('headline'),
    offer: t('offer'),
    format: b.format,
    ...(t('audience') ? { audience: t('audience') } : {}),
    ...(t('style') ? { style: t('style') } : {}),
    ...(t('colours') ? { colours: t('colours') } : {}),
  };
};

/** What the quote may ask for: the price just shown, give or take the exchange rate, to the address /price named. */
export const badLimits = (o: BadOffer, payTo: string): QuoteLimits => ({
  maxSats: Math.ceil(o.sats * 1.1) + 10_000,
  ...(payTo ? { payTo } : {}),
});
export const getBadQuote = async (
  f: Fetch,
  secret: string,
  b: BadBrief,
  limits: QuoteLimits,
): Promise<CardQuote & { usd: number }> => {
  const q = await json<CardQuote & { usd: number }>(await call(f, secret, 'quote', badQuoteBody(b)));
  checkQuote(q, limits);
  return q;
};

export const listBads = async (f: Fetch, secret: string): Promise<BadOrder[]> =>
  (await json<{ orders?: BadOrder[] }>(await call(f, secret, 'bads'))).orders ?? [];
export const getBad = async (f: Fetch, secret: string, id: string): Promise<BadOrder> =>
  json(await call(f, secret, `bads/${id}`));
/** The one choice: this draft, changed or kept. Sending the same choice again is safe. */
export const finishBad = async (
  f: Fetch,
  secret: string,
  id: string,
  c: { pick: number; change?: string; headline?: string },
): Promise<BadOrder> => json(await call(f, secret, `bads/${id}/finish`, c));

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
};
/** One picture or the loop, checked against the hash the order gave. */
export const badFile = async (f: Fetch, secret: string, o: BadOrder, part: BadPart): Promise<File> => {
  const info = o.files.find((x) => x.part === part);
  if (!info || !EXT[info.mime]) throw new Error("That isn't ready yet");
  const buf = await (await call(f, secret, `bads/${o.id}/file/${part}`)).arrayBuffer();
  const digest = Utils.toHex(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf))));
  if (digest !== info.sha256) throw new Error("It didn't download cleanly. Try again.");
  const name = o.business.replace(/[^\p{L}\p{N} '-]/gu, '').trim() || 'My';
  return new File([buf], `${name} bAd${part === 'loop' ? ' loop' : ''}.${EXT[info.mime]}`, { type: info.mime });
};

// ── The screens' logic ──────────────────────────────────────────────────────────────────────────────────────────

export const isMaking = (o: Pick<BadOrder, 'state'>) =>
  o.state === 'drafts' || o.state === 'change' || o.state === 'loop';
/** Still wants something: from b, or from the person. */
export const isUnfinished = (o: Pick<BadOrder, 'state' | 'refunded'>) =>
  isMaking(o) || o.state === 'pick' || (o.state === 'refund' && !o.refunded);

/** Brief, Pay, Pick, Change, Done: where this order is (0 to 4). */
export const stepOf = (o: Pick<BadOrder, 'state'> | null, picked = false): number =>
  !o
    ? 0
    : o.state === 'unpaid'
      ? 1
      : o.state === 'drafts' || (o.state === 'pick' && !picked)
        ? 2
        : o.state === 'done' || o.state === 'refund'
          ? 4
          : 3;
export const STEPS = ['Brief', 'Pay', 'Pick one', 'Change', 'Done'] as const;

/** One line for the list. */
export const orderLine = (o: BadOrder): string =>
  o.refunded
    ? 'Refunded'
    : {
        unpaid: 'Not paid',
        drafts: 'b is making your 3 drafts',
        pick: 'Your 3 drafts are ready: pick one',
        change: 'b is making your change',
        loop: 'b is making the loop',
        done: 'Finished',
        refund: "b couldn't finish it: you're owed a refund",
      }[o.state];

export const makingText = (o: BadOrder): { title: string; note: string } => ({
  title:
    o.state === 'drafts'
      ? 'b is making your 3 drafts…'
      : o.state === 'change'
        ? 'b is making your change…'
        : 'b is making the loop…',
  note: o.waiting
    ? 'b has made all it can today. Yours is next and carries on tomorrow. It stays paid.'
    : `${o.retrying ? "It didn't come out right the first time, so b is trying again. It's free. " : ''}Paid. This takes a few minutes. You can close bWalletX: it will be here when you come back.`,
});

/** What the change screen would send, or null when nothing was changed. */
export const changeFrom = (
  o: BadOrder,
  headline: string,
  change: string,
): { headline?: string; change?: string } | null => {
  const h = headline.trim(),
    c = change.trim();
  const out = { ...(h && h !== o.headline ? { headline: h } : {}), ...(c ? { change: c } : {}) };
  return out.headline || out.change ? out : null;
};

// ── Paying ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** A payment not handed to the service yet: kept from before the money moves, so closing the app can't lose it. */
export type BadNote = { quoteId: string; sats: number; payTo: string; at: number; txid?: string };
export const NOTE_KEY = 'bwx.bads.paying';
const NOTE_MAX_AGE_MS = 7 * 24 * 3600_000;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const loadNote = (now = Date.now(), store: Store = localStorage): BadNote | null => {
  try {
    const n = JSON.parse(store.getItem(NOTE_KEY) || 'null') as BadNote | null;
    return n && typeof n.quoteId === 'string' && typeof n.at === 'number' && now - n.at < NOTE_MAX_AGE_MS ? n : null;
  } catch {
    return null;
  }
};
export const saveNote = (n: BadNote, store: Store = localStorage) => {
  try {
    store.setItem(NOTE_KEY, JSON.stringify(n));
  } catch {
    /* private mode: the payment is still handed in below, on this page */
  }
};
export const clearNote = (store: Store = localStorage) => {
  try {
    store.removeItem(NOTE_KEY);
  } catch {
    /* nothing kept */
  }
};
const payKey = (quoteId: string) => `bad.${quoteId}`;
/** Seen on the chain without the wallet's word: the amount is this order's alone. */
const landed = (n: BadNote) => () => paidOnChain()(n.payTo, n.sats, n.at);

/** One payment for the whole order. Call only after Pay was pressed on the approval sheet. Returns its txid. */
export const payBad = async (
  ctx: Pick<OneSatContext, 'wallet'>,
  q: CardQuote,
  limits: QuoteLimits,
): Promise<BadNote> => {
  checkQuote(q, limits);
  const note: BadNote = { quoteId: q.quoteId, sats: q.sats, payTo: q.payTo, at: Date.now() };
  saveNote(note);
  try {
    const r = await payWithin({
      key: payKey(q.quoteId),
      sats: q.sats,
      to: q.payTo,
      wallet: ctx.wallet,
      landed: landed(note),
      onSent: (txid) => txid && saveNote({ ...note, txid }),
      start: (label) => payCardQuote(ctx, q, limits, { what: 'bAd', labels: [label] }),
    });
    const txid = 'late' in r ? r.txid : r.result.txid;
    if (!txid) throw new Error(NOT_SENT);
    return { ...note, txid };
  } catch (e) {
    if (!isStillSending(e)) clearNote();
    throw e;
  }
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * Hand a payment to the service and get the order. Safe to repeat. A note without a txid (the app closed while paying)
 * is looked up in the wallet first; null means nothing was ever sent, so nothing is owed.
 */
export const handIn = async (
  f: Fetch,
  secret: string,
  wallet: Pick<WalletInterface, 'createAction' | 'listActions'>,
  note: BadNote,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<BadOrder | null> => {
  let txid = note.txid;
  if (!txid) {
    const r = await resolvePending(payKey(note.quoteId), wallet, { landed: landed(note) });
    if (r.state === 'pending')
      throw new CardError('Your payment is still on its way. Come back in a few minutes.', 'payment_pending');
    txid = r.state === 'sent' && r.txid ? r.txid : ((await landed(note)()) ?? undefined);
    if (!txid) {
      clearNote();
      return null;
    }
    saveNote({ ...note, txid });
  }
  let resent = false;
  for (let i = 0; ; i++) {
    try {
      const o = await json<BadOrder>(await call(f, secret, `bads/${note.quoteId}/pay`, { txid }));
      clearNote();
      return o;
    } catch (e) {
      const err = e as CardError;
      const again =
        err.code === 'payment_pending' ||
        (err.code === 'http' && !err.status) ||
        err.status === 429 ||
        err.status === 502;
      if (!again) throw e;
      if (i < PENDING_BACKOFF_MS.length) {
        await wait(PENDING_BACKOFF_MS[i]);
        continue;
      }
      // Paid here but never seen there: it may be sitting unsent in this wallet. Send that same payment, once.
      if (
        err.code === 'payment_pending' &&
        !resent &&
        (await sendStuckPayment(wallet as OneSatContext['wallet'], txid)) === 'sent'
      ) {
        resent = true;
        i = 0;
        continue;
      }
      throw e;
    }
  }
};
