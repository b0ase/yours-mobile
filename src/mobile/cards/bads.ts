import { Hash, Utils, type WalletInterface } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import {
  AD_LIMITS,
  CARDS_API,
  CardError,
  checkQuote,
  payCardQuote,
  PENDING_BACKOFF_MS,
  sendStuckPayment,
  type AdFormatId,
  type BadOffer,
  type CardQuote,
  type Fetch,
  type QuoteLimits,
} from './api';
import {
  attemptLabel,
  getPending,
  inFlightNow,
  isStillSending,
  lookForPayment,
  payWithin,
  resolvePending,
  setPending,
  type Look,
} from '../payWait';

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
  /** Nothing can be made at the moment. The order waits, still paid; support has been told. */
  paused?: boolean;
  /** Unpaid only: the service is sure no payment was made. The quote ran out, and it has read the whole chain twice since. */
  nothingFound?: boolean;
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
  if (r.status === 410 && !(j as { noted?: boolean }).noted)
    throw new CardError('That price ran out. Start again for a new one.', 'expired', 410);
  if (r.status === 402 && /not found|yet/i.test(said)) throw new CardError(said, 'payment_pending', 402);
  throw new CardError(said, r.status === 503 ? 'unavailable' : 'http', r.status);
};
const json = async <T>(r: Response) => (await r.json()) as T;

/** Typed text on one line, as the service reads it: a run of spaces or line breaks is one space. */
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Trimmed and capped, optional lines left out. Throws when something needed is missing. */
export const badQuoteBody = (b: BadBrief) => {
  const t = (k: 'business' | 'headline' | 'offer' | 'audience' | 'style' | 'colours') =>
    tidy(b[k] ?? '').slice(0, BAD_LIMITS[k]);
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
  const asked = Date.now();
  const q = await json<CardQuote & { usd: number; expiresInMs?: number }>(
    await call(f, secret, 'quote', badQuoteBody(b)),
  );
  // Runs out by this device's own count too, so a slow clock can't stretch it. checkQuote reads it at the moment of paying.
  const mine = asked + (q.expiresInMs ?? 10 * 60_000);
  q.expiresAt = new Date(Math.min(Date.parse(q.expiresAt) || mine, mine)).toISOString();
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
  note: o.paused
    ? 'b has had to stop for now. We know, and yours carries on by itself as soon as b can. It stays paid.'
    : o.waiting
      ? 'b has made all it can today. Yours is next and carries on tomorrow. It stays paid.'
      : `${o.retrying ? "It didn't come out right the first time, so b is trying again. It's free. " : ''}Paid. This takes a few minutes. You can close bWalletX: it will be here when you come back.`,
});

/** What the change screen would send, or null when nothing was changed. */
export const changeFrom = (
  o: BadOrder,
  headline: string,
  change: string,
): { headline?: string; change?: string } | null => {
  const h = tidy(headline),
    c = tidy(change);
  const out = { ...(h && h !== o.headline ? { headline: h } : {}), ...(c ? { change: c } : {}) };
  return out.headline || out.change ? out : null;
};

// ── Paying ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A payment not handed to the service yet: kept from before the money moves, so closing the app can't lose it. One per
 * account (`who`): another account's wallet knows nothing of it and must never be asked. While there is one, this
 * account can't pay again. It goes when the service has the payment, or when the wallet AND the chain both say there
 * never was one; "couldn't look" keeps it.
 */
export type BadNote = { quoteId: string; sats: number; payTo: string; at: number; label: string; txid?: string };
export const NOTE_KEY = 'bwx.bads.paying';
/** The service looks for every unpaid order's payment on the chain itself, for 8 days (then it is started, or support told). */
const NOTE_MAX_AGE_MS = 9 * 24 * 3600_000;
export const CHECKING =
  "b is still checking whether your payment went out, so you can't pay again yet. Come back in a few minutes.";
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** Which account's note: a hash of the secret, so the secret itself is never stored. */
export const whoOf = (secret: string): string => Utils.toHex(Hash.sha256(Utils.toArray(secret, 'hex'))).slice(0, 16);
const noteKey = (who: string) => `${NOTE_KEY}.${who}`;
export const loadNote = (who: string, now = Date.now(), store: Store = localStorage): BadNote | null => {
  try {
    const n = JSON.parse(store.getItem(noteKey(who)) || 'null') as BadNote | null;
    return n && typeof n.quoteId === 'string' && typeof n.at === 'number' && now - n.at < NOTE_MAX_AGE_MS ? n : null;
  } catch {
    return null;
  }
};
export const saveNote = (who: string, n: BadNote, store: Store = localStorage) => {
  try {
    store.setItem(noteKey(who), JSON.stringify(n));
  } catch {
    /* private mode: the payment is still handed in below, on this page */
  }
};
export const clearNote = (who: string, store: Store = localStorage) => {
  try {
    store.removeItem(noteKey(who));
  } catch {
    /* nothing kept */
  }
};
const payKey = (who: string, quoteId: string) => `bad.${who}.${quoteId}`;
export type LookFn = (to: string, sats: number, since: number) => Promise<Look>;
/** Seen on the chain without the wallet's word: the amount is this order's alone. */
const landed = (n: BadNote, look: LookFn) => async () => {
  const l = await look(n.payTo, n.sats, n.at);
  return typeof l === 'object' ? l.txid : null;
};
type PayWallet = Pick<WalletInterface, 'createAction' | 'listActions'>;

/** After an error: certain that no money moved? The wallet has no live payment for it, and the chain shows none. */
const nothingSent = async (wallet: PayWallet, n: BadNote, e: unknown, look: LookFn): Promise<boolean> => {
  if (/Nothing was (sent|paid)/i.test(e instanceof Error ? e.message : '')) return true;
  try {
    const { actions } = await wallet.listActions({ labels: [n.label], limit: 5 });
    if (actions.some((a) => (a.status as string) !== 'failed')) return false;
  } catch {
    return false;
  }
  return (await look(n.payTo, n.sats, n.at)) === 'none';
};

/** One payment for the whole order. Call only after Pay was pressed on the approval sheet. Returns its txid. */
export const payBad = async (
  ctx: Pick<OneSatContext, 'wallet'>,
  who: string,
  q: CardQuote,
  limits: QuoteLimits,
  look: LookFn = lookForPayment(),
): Promise<BadNote> => {
  checkQuote(q, limits);
  if (loadNote(who)) throw new CardError(CHECKING, 'payment_pending');
  const note: BadNote = { quoteId: q.quoteId, sats: q.sats, payTo: q.payTo, at: Date.now(), label: attemptLabel() };
  saveNote(who, note);
  try {
    const r = await payWithin({
      key: payKey(who, q.quoteId),
      sats: q.sats,
      to: q.payTo,
      label: note.label,
      wallet: ctx.wallet,
      landed: landed(note, look),
      onSent: (txid) => txid && saveNote(who, { ...note, txid }),
      start: (label) => payCardQuote(ctx, q, limits, { what: 'bAd', labels: [label] }),
    });
    const txid = 'late' in r ? r.txid : r.result.txid;
    if (!txid) throw new Error('The wallet did not return the payment');
    return { ...note, txid };
  } catch (e) {
    if (isStillSending(e)) throw e;
    if (!(await nothingSent(ctx.wallet, note, e, look))) throw new CardError(CHECKING, 'payment_pending');
    clearNote(who);
    throw e;
  }
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * Hand a payment to the service and get the order. Safe to repeat. A note without a txid (the app closed while paying)
 * is looked up first: the service may have found the payment itself, then the wallet's own list, then the chain. Null
 * means both the wallet and the chain say nothing was ever sent, so nothing is owed. Not sure is an error, never null.
 */
export const handIn = async (
  f: Fetch,
  secret: string,
  wallet: PayWallet,
  note: BadNote,
  wait: (ms: number) => Promise<void> = sleep,
  look: LookFn = lookForPayment(),
): Promise<BadOrder | null> => {
  const who = whoOf(secret);
  let txid = note.txid;
  if (!txid) {
    const there = await getBad(f, secret, note.quoteId).catch(() => null);
    if (there && there.state !== 'unpaid') {
      clearNote(who);
      return there;
    }
    const key = payKey(who, note.quoteId);
    if (!getPending(key) && !inFlightNow(key))
      setPending(key, { label: note.label, sats: note.sats, at: note.at, to: note.payTo });
    const r = await resolvePending(key, wallet, { landed: landed(note, look) });
    if (r.state === 'pending') throw new CardError(CHECKING, 'payment_pending');
    const seen = r.state === 'sent' && r.txid ? { txid: r.txid } : await look(note.payTo, note.sats, note.at);
    // We couldn't read the chain, but the service may be sure (its clock only, no sums here). The wallet has already said
    // it holds no such payment, and it never pays a quote that has run out.
    if (seen === 'unknown' && there?.nothingFound !== true) throw new CardError(CHECKING, 'payment_pending');
    if (seen === 'unknown' || seen === 'none') {
      clearNote(who);
      return null;
    }
    txid = seen.txid;
    saveNote(who, { ...note, txid });
  }
  let resent = false;
  for (let i = 0; ; i++) {
    try {
      const o = await json<BadOrder>(await call(f, secret, `bads/${note.quoteId}/pay`, { txid }));
      clearNote(who);
      return o;
    } catch (e) {
      const err = e as CardError;
      const again =
        err.code === 'payment_pending' ||
        (err.code === 'http' && !err.status) ||
        err.status === 429 ||
        (err.status ?? 0) >= 500;
      if (!again && ![402, 404, 409, 410].includes(err.status)) throw e;
      if (!again) {
        // A final answer (too late, wrong amount, no such order): trying again can't help, a person can.
        clearNote(who);
        throw new CardError(
          `${err.message}${err.message.includes(note.quoteId) ? '' : ` Email support@bwalletx.com with order ${note.quoteId}`}. Your payment: ${txid}`,
          err.code,
          err.status,
        );
      }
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
