/**
 * Ask b ACTION CARDS (owner, 7 Dec 2026): "give them cards inline in chat to click to pay for the creation and
 * allocation, no questions asked ... don't be the nanny state." When someone asks b to make a token and/or make a
 * private offer of it, bit-sign answers with one short line and a `cards` array beside `text` (bit-sign
 * src/lib/b-ask-cards.ts, PR #870, on /api/bitsign/agent/turn and /agent/free). The wallet draws them under b's
 * message (ActionCards.tsx):
 *   - mint_token: name, ticker, supply, decimals, no icon; `ask` = what they didn't say, each asked ONCE on the card
 *     and skippable (ticker from the name, supply 1,000,000,000, 0 decimals, no icon). "Mint on auto" = the defaults.
 *   - private_offer: amount (a percentage is of the supply), price as they said it, who it is for. `afterMint` = the
 *     token is the one on the mint card above, so the offer stays locked until that mint has a token id.
 *
 * ⚠ The cards come from a server reading the person's own words, but they are still data from the network: every
 * field is checked here and anything unknown or malformed is dropped (an old server sends none; a newer one may
 * send kinds this wallet doesn't know). A card never moves money by itself: the mint goes through the wallet's own
 * confirm sheet and deploy (tokens/mintToken.ts), the offer through POST /api/bitsign/private-offers and the room's
 * own sign-and-send steps, where the wallet's swap sheet signs the seller's half.
 *
 * Pure: parsing, defaults, amounts and the per-card state machine. Tested in askCards.test.ts.
 */
import { usdToSats } from '../money/money';
import { isTicker } from '../tickets/tickets';
import { validateSupply } from '../names/personalToken';

/** The supply when they didn't say one (bit-sign b-ask-cards DEFAULT_SUPPLY). */
export const DEFAULT_CARD_SUPPLY = '1000000000';
export const MAX_CARDS = 4;
const SATS_PER_BSV = 100_000_000;

export type MintAsk = 'ticker' | 'supply' | 'icon';
const ASKS: readonly MintAsk[] = ['ticker', 'supply', 'icon'];

export interface MintTokenCard {
  kind: 'mint_token';
  /** This card's id on this device (chat history and its state key). */
  id: string;
  name: string;
  /** Upper-case, no `$`. */
  ticker: string;
  /** Whole tokens. */
  supply: string;
  decimals: number;
  /** What they didn't say: asked once each on the card, each skippable. */
  ask: MintAsk[];
}

export type OfferPrice = { usd: number } | { sats: number } | { bsv: number };

export interface PrivateOfferCard {
  kind: 'private_offer';
  id: string;
  ticker: string;
  /** Whole tokens, or null when only a percentage was given. */
  qty: string | null;
  pct: string | null;
  price: OfferPrice;
  priceText: string;
  /** As POST /api/bitsign/private-offers takes it: name@bwalletx.com, $handle or a 66-hex identity key. */
  to: string;
  toLabel: string;
  /** The token is the one on this message's mint card: locked until that mint has a token id. */
  afterMint: boolean;
}

export type AskCard = MintTokenCard | PrivateOfferCard;

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null;
const WHOLE = /^[1-9]\d{0,29}$/;
const PCT = /^\d{1,3}(?:\.\d{1,8})?$/;
const KEY = /^0[23][0-9a-f]{64}$/i;
const HANDLE = /^[$@]?[a-z0-9][a-z0-9_.-]{0,40}$/i;
const PAYMAIL = /^[a-z0-9][a-z0-9._-]{0,40}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

const cleanTicker = (v: unknown): string | null => {
  const t = typeof v === 'string' ? v.trim().replace(/^\$/, '').toUpperCase() : '';
  return t && isTicker(t) ? t : null;
};

const posNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** Exactly one positive price: usd, sats (whole) or bsv. */
const parsePrice = (v: unknown): OfferPrice | null => {
  const p = obj(v);
  if (!p) return null;
  const given = (['usd', 'sats', 'bsv'] as const).filter((k) => p[k] !== undefined);
  if (given.length !== 1) return null;
  const k = given[0]!;
  const n = posNum(p[k]);
  if (n === null) return null;
  if (k === 'sats') return Number.isSafeInteger(n) ? { sats: n } : null;
  return k === 'usd' ? { usd: n } : { bsv: n };
};

const parseMint = (c: Record<string, unknown>, id: string): MintTokenCard | null => {
  const name = str(c.name, 64);
  const ticker = cleanTicker(c.ticker);
  const supply = typeof c.supply === 'string' && WHOLE.test(c.supply) ? c.supply : null;
  if (!name || !ticker || !supply || validateSupply(supply)) return null;
  const decimals = c.decimals === undefined ? 0 : c.decimals;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const ask = Array.isArray(c.ask) ? ASKS.filter((a) => (c.ask as unknown[]).includes(a)) : [];
  return { kind: 'mint_token', id, name, ticker, supply, decimals, ask };
};

const parseOffer = (c: Record<string, unknown>, id: string): PrivateOfferCard | null => {
  const ticker = cleanTicker(c.ticker);
  const qty = typeof c.qty === 'string' && WHOLE.test(c.qty) ? c.qty : null;
  const pct = typeof c.pct === 'string' && PCT.test(c.pct) && Number(c.pct) > 0 && Number(c.pct) <= 100 ? c.pct : null;
  const price = parsePrice(c.price);
  const to = typeof c.to === 'string' ? c.to.trim() : '';
  const toOk = KEY.test(to.replace(/^[$@]/, '')) || PAYMAIL.test(to) || HANDLE.test(to);
  if (!ticker || !price || (!qty && !pct) || !toOk) return null;
  const toLabel = str(c.toLabel, 48) ?? to;
  return {
    kind: 'private_offer',
    id,
    ticker,
    qty,
    pct,
    price,
    priceText: str(c.priceText, 40) ?? priceLabel(price),
    to,
    toLabel,
    afterMint: c.afterMint === true,
  };
};

/** "$1", "0.5 BSV", "1,000 sats". */
export const priceLabel = (p: OfferPrice): string =>
  'usd' in p
    ? `$${p.usd.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(p.usd) ? 0 : 2, maximumFractionDigits: 2 })}`
    : 'bsv' in p
      ? `${p.bsv} BSV`
      : `${p.sats.toLocaleString('en-US')} sats`;

export const newCardId = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * The cards in a turn response (`cards` beside `text`). Unknown kinds and malformed cards are dropped; at most
 * MAX_CARDS. Each gets a fresh device id (`makeId`). An offer marked `afterMint` with no mint card beside it is for a
 * token this wallet already has, so the flag is cleared.
 */
export const parseCards = (data: unknown, makeId: () => string = newCardId): AskCard[] => {
  const list = obj(data)?.cards;
  if (!Array.isArray(list)) return [];
  const out: AskCard[] = [];
  for (const raw of list) {
    if (out.length >= MAX_CARDS) break;
    const c = obj(raw);
    if (!c) continue;
    const card =
      c.kind === 'mint_token' ? parseMint(c, makeId()) : c.kind === 'private_offer' ? parseOffer(c, makeId()) : null;
    if (card) out.push(card);
  }
  const mint = out.find((c): c is MintTokenCard => c.kind === 'mint_token');
  return out.map((c) =>
    c.kind === 'private_offer' && c.afterMint && (!mint || mint.ticker !== c.ticker) ? { ...c, afterMint: false } : c,
  );
};

/**
 * Cards kept with a saved message (chat history): the same checks, but the stored ids are kept. Anything that no
 * longer reads as a card is dropped, so an old or tampered history never draws a broken one.
 */
export const restoreCards = (v: unknown): AskCard[] => {
  if (!Array.isArray(v)) return [];
  const out: AskCard[] = [];
  for (const raw of v.slice(0, MAX_CARDS)) {
    const c = obj(raw);
    const id = c && typeof c.id === 'string' && /^[\w-]{6,64}$/.test(c.id) ? c.id : null;
    if (!c || !id) continue;
    const card = c.kind === 'mint_token' ? parseMint(c, id) : c.kind === 'private_offer' ? parseOffer(c, id) : null;
    if (card) out.push(card);
  }
  return out;
};

// ── Mint ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What the person said on the card. A skipped ask is `null` (= the default); an unanswered one is absent. The icon is
 * 'picked' (their own picture, kept only while the app is open) or 'made' (a gold icon drawn from the ticker,
 * tokens/tokenIconArt.ts, design `iconDesign`; it can always be drawn again, so it survives a restart).
 */
export type MintAnswers = {
  ticker?: string | null;
  supply?: string | null;
  icon?: 'picked' | 'made' | null;
  iconDesign?: number;
};

/** The asks still open: asked once, so an answered or skipped one never comes back. */
export const openAsks = (card: MintTokenCard, answers: MintAnswers): MintAsk[] =>
  card.ask.filter((a) => !(a in answers));

/** Skip everything still open: "Mint on auto" (the name, the defaults, no icon). */
export const autoAnswers = (card: MintTokenCard, answers: MintAnswers): MintAnswers => {
  const next: MintAnswers = { ...answers };
  for (const a of openAsks(card, answers)) next[a] = null;
  return next;
};

/**
 * The answers a review mints with: what's typed in an open ask counts, anything still open takes its default.
 * "Mint on auto" (owner, 8 Dec 2026: "mint on auto, with no icon") ignores what's typed and never has an icon.
 */
export const reviewAnswers = (
  card: MintTokenCard,
  answers: MintAnswers,
  typed: Pick<MintAnswers, 'ticker' | 'supply'>,
  auto: boolean,
): MintAnswers => autoAnswers(card, auto ? { ...answers, icon: null } : { ...answers, ...typed });

/** The ticker and supply to mint with: an answer when given, else the card's (the defaults). */
export const mintValues = (card: MintTokenCard, answers: MintAnswers): { ticker: string; supply: string } => ({
  ticker: (answers.ticker && cleanTicker(answers.ticker)) || card.ticker,
  supply: (answers.supply && answers.supply.replace(/[,_\s]/g, '')) || card.supply,
});

/** The Mint a token form (tokens/token.ts) for this card. */
export const mintForm = (card: MintTokenCard, answers: MintAnswers) => {
  const v = mintValues(card, answers);
  return { name: card.name, ticker: v.ticker, supply: v.supply, decimals: String(card.decimals), description: '' };
};

// ── Offer ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** `pct`% of `supply` whole tokens, rounded down; null when that is under one token or not a number. */
export const pctOf = (supply: string, pct: string): string | null => {
  if (!WHOLE.test(supply) || !PCT.test(pct)) return null;
  const [w, f = ''] = pct.split('.');
  const scaled = BigInt(`${w}${f}`);
  const q = (BigInt(supply) * scaled) / (100n * 10n ** BigInt(f.length));
  return q > 0n ? q.toString() : null;
};

/** The whole tokens on offer: the percentage of the minted supply when one was given, else the amount said. */
export const offerQty = (card: PrivateOfferCard, supply: string | null): string | null => {
  if (card.pct && supply) return pctOf(supply, card.pct);
  if (!card.qty) return null;
  if (supply && BigInt(card.qty) > BigInt(supply)) return null;
  return card.qty;
};

/** The price in whole sats at the wallet's rate (USD per BSV). null for a USD price while the rate is unknown. */
export const offerPriceSats = (price: OfferPrice, usdPerBsv: number): number | null => {
  if ('sats' in price) return price.sats;
  if ('bsv' in price) {
    const s = Math.round(price.bsv * SATS_PER_BSV);
    return Number.isSafeInteger(s) && s >= 1 ? s : null;
  }
  const s = usdToSats(price.usd, usdPerBsv);
  return s === null ? null : Math.max(1, s);
};

/** Where an offer card stands before it is sent. */
export type OfferGate =
  | { kind: 'locked' }
  | { kind: 'no-token' }
  | { kind: 'no-amount' }
  | { kind: 'no-rate' }
  | { kind: 'ready'; tokenId: string; qty: string; priceSats: number };

/**
 * Can this offer be sent now? `minted` = the mint card's token (afterMint); `own` = this wallet's own tokens, for an
 * offer of one it already has (the first with that ticker; supply unknown, so a bare percentage can't be priced).
 */
export const offerGate = (
  card: PrivateOfferCard,
  minted: { tokenId: string; supply: string } | null,
  own: ReadonlyArray<{ tokenId: string; ticker: string }>,
  usdPerBsv: number,
): OfferGate => {
  let token: { tokenId: string; supply: string | null } | null;
  if (card.afterMint) {
    if (!minted) return { kind: 'locked' };
    token = minted;
  } else {
    const t = own.find((o) => o.ticker.replace(/^\$/, '').toUpperCase() === card.ticker);
    token = t ? { tokenId: t.tokenId, supply: null } : null;
  }
  if (!token) return { kind: 'no-token' };
  const qty = offerQty(card, token.supply);
  if (!qty) return { kind: 'no-amount' };
  const priceSats = offerPriceSats(card.price, usdPerBsv);
  if (priceSats === null) return { kind: 'no-rate' };
  return { kind: 'ready', tokenId: token.tokenId.replace('.', '_'), qty, priceSats };
};

/** POST /api/bitsign/private-offers body. A token made here is the maker's own utility token. */
export const offerBody = (card: PrivateOfferCard, g: Extract<OfferGate, { kind: 'ready' }>) => ({
  to: card.to,
  tokenId: g.tokenId,
  qty: g.qty,
  priceSats: g.priceSats,
  class: 'UTILITY' as const,
});

export type OfferSent = { roomTicker: string; documentId: string; roomUrl: string; recipient: string };

/** The private-offers reply; throws when it isn't one (nothing is marked sent on a reply we can't read). */
export const parseOfferReply = (v: unknown): OfferSent => {
  const o = obj(v) ?? {};
  const roomTicker = str(o.ticker, 64);
  const documentId = str(o.documentId, 64);
  const roomUrl = typeof o.roomUrl === 'string' && /^https:\/\//.test(o.roomUrl) ? o.roomUrl : '';
  const recipient = str(obj(o.recipient)?.handle, 48) ?? '';
  if (!roomTicker || !documentId || !/^[A-Za-z0-9-]{1,64}$/.test(documentId))
    throw new Error("The offer was made, but the reply couldn't be read. Open your chat with them to finish it.");
  return { roomTicker, documentId, roomUrl, recipient };
};

// ── Card state (kept per account on this device) ────────────────────────────────────────────────────────────

export type MintState =
  | { phase: 'minting'; at: number; answers: MintAnswers }
  | { phase: 'minted'; at: number; answers: MintAnswers; tokenId: string; ticker: string; supply: string }
  | { phase: 'failed'; at: number; answers: MintAnswers; error: string }
  | { phase: 'asking'; at: number; answers: MintAnswers };
export type OfferState =
  | { phase: 'sending'; at: number }
  | ({ phase: 'sent'; at: number } & OfferSent)
  | { phase: 'failed'; at: number; error: string };
export type CardState = MintState | OfferState;

/** An in-flight step older than this was cut off (app closed): shown as "check before trying again". */
export const STALE_MS = 5 * 60 * 1000;
const MAX_STATES = 200;
const KEY_PREFIX = 'bwallet.askb.cards.';

export type KV = Pick<Storage, 'getItem' | 'setItem'>;
const defaultKV = (): KV | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export const loadCardStates = (account: string | null | undefined, kv: KV | null = defaultKV()) => {
  if (!account || !kv) return {} as Record<string, CardState>;
  try {
    const v = obj(JSON.parse(kv.getItem(KEY_PREFIX + account) || '{}'));
    return (v ?? {}) as Record<string, CardState>;
  } catch {
    return {} as Record<string, CardState>;
  }
};

export const saveCardState = (
  account: string | null | undefined,
  id: string,
  state: CardState,
  kv: KV | null = defaultKV(),
): void => {
  if (!account || !kv) return;
  const all = { ...loadCardStates(account, kv), [id]: state };
  const kept = Object.entries(all)
    .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
    .slice(0, MAX_STATES);
  try {
    kv.setItem(KEY_PREFIX + account, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* storage full or blocked: the in-memory lock still stops a double tap */
  }
};

/** Cards claimed in this session: a second tap in the same tick, before storage is read again, is refused. */
const inFlight = new Set<string>();

/**
 * Take the card for one paying step (mint or offer). False when it is already running or done, here or in a saved
 * state (a second tap, a re-render, a reopened chat): nothing is minted or offered twice. `release` after a failure
 * or a cancel lets it be tried again.
 */
export const claimCard = (
  account: string | null | undefined,
  id: string,
  now = Date.now(),
  kv: KV | null = defaultKV(),
): boolean => {
  if (inFlight.has(id)) return false;
  const s = loadCardStates(account, kv)[id];
  if (s && (s.phase === 'minted' || s.phase === 'sent')) return false;
  if (s && (s.phase === 'minting' || s.phase === 'sending') && now - s.at < STALE_MS) return false;
  inFlight.add(id);
  return true;
};
export const releaseCard = (id: string) => void inFlight.delete(id);
/** Tests only. */
export const _resetCardLocks = () => inFlight.clear();

/** An in-flight step left over from a closed app: it may have gone through, so the card says to check first. */
export const isStale = (s: CardState | undefined, now = Date.now()): boolean =>
  !!s && (s.phase === 'minting' || s.phase === 'sending') && now - s.at >= STALE_MS;

/** The minted token of a message's mint card, for its offer card. */
export const mintedOf = (
  cards: AskCard[],
  states: Record<string, CardState>,
): { tokenId: string; supply: string } | null => {
  const mint = cards.find((c) => c.kind === 'mint_token');
  const s = mint ? states[mint.id] : undefined;
  return s && s.phase === 'minted' ? { tokenId: s.tokenId, supply: s.supply } : null;
};
