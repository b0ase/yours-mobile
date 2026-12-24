import type { ExchangeShape } from '../region/region';
import type { IssuerInfo } from '../issuer/issuerVerify';
import { kycValid, type KycSummary } from '../kyc/kyc';

/**
 * The UK Exchange (RB, 4 Dec 2026; CEO ruling bitcoin-corp/legal/RULING-2026-12-04-BWALLETX-UK-EXCHANGE-FINAL-SHAPE.md).
 * region.ts exchangeShape() says 'full' or 'uk'; this file says, for one item, what the Exchange may show and do.
 *
 * The one test (ruling (b)): "Would a buyer care which one they get?" Yes: non-fungible, trades normally (asks, the
 * price paid, Buy / Sell). No: fungible, and in the UK a fungible token is a directory entry only. No price, ask,
 * chart, % change, Buy, Sell or curve; the only action is a neutral "Contact the issuer", for KYC'd over-18s.
 * Anything fractionalised or carrying a revenue or profit share is not on the open Exchange at all.
 *
 * Pure: no DOM, no network. The Exchange (ExchangePage.tsx) and the phone Market (market/MarketPage.tsx) both ask here,
 * so the rule lives in one place.
 */

/** What a listing is, as far as fungibility goes. */
export type TradeItem =
  /** A BSV-21 / BSV-20 token: every unit is the same. */
  | { kind: 'token' }
  /** A 1-of-1 ordinal (art, a clip, a podcast recording). */
  | { kind: 'nft' }
  /** An OpNS name: each name is unique. */
  | { kind: 'name' }
  /** A collection of distinct NFTs (shown as a run of items, like an edition). */
  | { kind: 'collection' }
  /** A ticket: non-fungible only with its own serial, seat or number ("seat 7 of 100"). */
  | { kind: 'ticket'; serial: boolean }
  /** A music or movie edition: non-fungible only when numbered and sold as a set edition ("7 of 100"). */
  | { kind: 'edition'; numbered: boolean }
  /** Fractionalised, or carrying a revenue or profit share: security analysis first. */
  | { kind: 'share' };

export type Fungibility = 'non-fungible' | 'fungible' | 'security';

export const fungibility = (item: TradeItem): Fungibility => {
  switch (item.kind) {
    case 'nft':
    case 'name':
    case 'collection':
      return 'non-fungible';
    case 'ticket':
      return item.serial ? 'non-fungible' : 'fungible';
    case 'edition':
      return item.numbered ? 'non-fungible' : 'fungible';
    case 'share':
      return 'security';
    default:
      return 'fungible';
  }
};

/** What the Exchange may show and do for one item. */
export type ItemView = {
  /** Not on this Exchange at all. */
  hidden: boolean;
  /** Fungible token in the UK: name, issuer and id only, and nothing that reads its market. */
  directory: boolean;
  /** Asks and the price paid. */
  prices: boolean;
  /** Buy, Sell, List. */
  trade: boolean;
  /** Floor, % change, volume, market cap, charts and "trending" order. */
  marketStats: boolean;
};

const FULL: ItemView = { hidden: false, directory: false, prices: true, trade: true, marketStats: true };
const HIDDEN: ItemView = { hidden: true, directory: false, prices: false, trade: false, marketStats: false };
const DIRECTORY: ItemView = { hidden: false, directory: true, prices: false, trade: false, marketStats: false };

/**
 * One item under one shape. 'full' is the Exchange as it was (unchanged); 'off' shows nothing. In the UK, non-fungible
 * items keep asks and Buy / Sell; editions and collections drop floor, % change and trending (recommended, ruling (b):
 * those frame a run of items as an investment); 1-of-1s and names keep everything.
 */
export const itemView = (shape: ExchangeShape, item: TradeItem): ItemView => {
  if (shape === 'off') return HIDDEN;
  if (shape === 'full') return FULL;
  const f = fungibility(item);
  if (f === 'security') return HIDDEN;
  if (f === 'fungible') return DIRECTORY;
  const run = item.kind === 'edition' || item.kind === 'collection' || item.kind === 'ticket';
  return { hidden: false, directory: false, prices: true, trade: true, marketStats: !run };
};

/** True when a buy or sell of this item may go ahead under this shape (money paths check it, not only screens). */
export const tradeAllowed = (shape: ExchangeShape, item: TradeItem): boolean => itemView(shape, item).trade;

/** What a refused trade says. No store-banned words: it is Exchange-only anyway. */
export const UK_TRADE_REFUSAL = 'Tokens like this are listed in the directory only in the UK.';

/* ---------- Tabs and categories ---------- */

/**
 * Exchange tabs (ExchangePage.tsx) a UK visitor gets. Markets = the fungible directory; Names, Podcasts and
 * Collectibles are non-fungible and trade normally. Left out: Swap and Launchpad (their own gates, still off),
 * Platforms and Memepool (token prices and curves), My orders (token listings), and Movies (each movie is a fungible
 * token; its clip NFTs are still on Collectibles). Vouchers are shops' own gift vouchers; Games and bApps open as apps,
 * and a token beside one opens its directory page.
 */
export const UK_EXCHANGE_TABS: ReadonlySet<string> = new Set([
  'markets',
  'vouchers',
  'games',
  'bapps',
  'names',
  'podcasts',
  'more',
]);

/**
 * Exchange tabs a store build gets (one app, RB 9 Dec 2026): the browse-only ones. The other tabs trade, launch or
 * link out (Swap, Platforms, Names, Movies, Podcasts, Memepool, Launchpad, My orders), which a store build still
 * leaves out until the rest of "one app" is planned. Not region-related; it lives here beside the UK set so the tab
 * filter reads from one file.
 */
export const STORE_EXCHANGE_TABS: ReadonlySet<string> = new Set(['markets', 'more']);

/**
 * Phone Market category tiles (market/MarketPage.tsx) a UK visitor gets: Tokens (the directory), Names and the NFT
 * views, Vouchers (bVoucherX gift vouchers, bought on its own site), and bApps and Games as apps (RB, 24 Dec 2026: "where
 * have all our other tabs gone?"). bApps and Games open the app or the game; a token attached to one opens its
 * UkTokenCard, with no floor, price or trade. Left out: Tickets (identical general-admission tokens, no serial),
 * Contracts (bonds and strategies) and the Launchpad bar.
 */
export const UK_MARKET_CATEGORIES: ReadonlySet<string> = new Set([
  'tokens',
  'names',
  'music',
  'video',
  'images',
  'documents',
  'collections',
  '3d',
  'vouchers',
  'bapps',
  'games',
]);

/** A directory is alphabetical: no trending or volume order for fungible tokens in the UK. */
export const directoryOrder = <T extends { title: string }>(rows: readonly T[]): T[] =>
  [...rows].sort((a, b) =>
    a.title.replace(/^\$/, '').localeCompare(b.title.replace(/^\$/, ''), 'en', { sensitivity: 'base', numeric: true }),
  );

/* ---------- Contact the issuer ---------- */

/** The way to a verified issuer, on rows and token pages. Neutral: never "Buy", "Offer" or "Make an offer". */
export const CONTACT_ISSUER_LABEL = 'Message issuer';
/** What an unverified visitor sees instead: it leads to ID verification (Settings › Identity). */
export const VERIFY_ID_LABEL = 'Verify your ID';
export const VERIFY_ID_NOTE = 'Contacting an issuer needs a verified ID showing you are over 18.';
/** The token page's line when the issuer check can't name anyone. It sits by the public room button. */
export const UNKNOWN_ISSUER_LINE = 'We can’t tell who issued this token. You can ask in its public room.';
/** The directory line on a UK fungible token's card. */
export const UK_DIRECTORY_LINE = 'Directory listing. Prices and trading for tokens aren’t shown in the UK.';

export type IssuerContact =
  /** No issuer we can reach (unknown, unverified, no $name, or a first-party token): no action at all. */
  | { kind: 'none' }
  /** An issuer is known but this visitor is not a verified over-18: the neutral way to ID verification. */
  | { kind: 'verify' }
  /** A verified over-18 may open a private chat with the issuer's $name. */
  | { kind: 'contact'; handle: string };

const NONE: IssuerContact = { kind: 'none' };
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The company's own $name: the DM a first-party token's "Contact the issuer" opens. */
export const FIRST_PARTY_HANDLE = 'bcorp';

/**
 * The issuer's $name, only when the issuer is verified for this exact token id (issuerVerify.ts: the mint's signature
 * and a signed binding) and has a name Chat can open a DM with. First-party tokens (tokens/officialTokens.ts) open a
 * chat with $bcorp, the same neutral button as any issuer (CEO, legal/RULING-2026-12-09-CONTACT-ISSUER-OWN-TOKENS.md):
 * support and information only. bCorp still doesn't sell or buy back its utility tokens, and equity goes only through
 * the placement route behind the investor statement.
 */
export const issuerHandle = (issuer: IssuerInfo | null | undefined): string | null => {
  if (!issuer || issuer.status !== 'verified') return null;
  if (issuer.official) return FIRST_PARTY_HANDLE;
  const h = (issuer.handle ?? '').trim().replace(/^\$/, '').toLowerCase();
  return HANDLE.test(h) ? h : null;
};

/** A valid KYC certificate that says over 18. */
export const verifiedAdult = (kyc: KycSummary | null | undefined, nowMs: number): boolean =>
  kycValid(kyc, nowMs) && kyc.over18 === 'true';

/**
 * "Contact the issuer" for a UK fungible token. No known issuer: nothing. A verified over-18: the contact action. A
 * verified under-18: nothing (verifying again would not change it). Anyone else (not verified, expired, age not
 * recorded): the neutral "Verify your ID". The deal itself happens later in bSignX, outside this screen.
 */
export const issuerContact = (
  issuer: IssuerInfo | null | undefined,
  kyc: KycSummary | null | undefined,
  nowMs: number,
): IssuerContact => {
  const handle = issuerHandle(issuer);
  if (!handle) return NONE;
  if (verifiedAdult(kyc, nowMs)) return { kind: 'contact', handle };
  if (kycValid(kyc, nowMs) && kyc.over18 === 'false') return NONE;
  return { kind: 'verify' };
};
