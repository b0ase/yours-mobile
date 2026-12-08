/**
 * Directory-only tokens: the Exchange lists them by name and issuer, and nothing else.
 *
 * $SCAMMERS is The Bitcoin Corporation Ltd's own token (RB, 4 Dec and 8 Dec 2026; Holder Terms clause 8.3). bCorp's
 * software must never show, set, quote or recommend a price for it, take orders, keep an order book or offers list,
 * match buyers and sellers, offer a swap, or hold tokens or money for a trade. People trade it person to person in
 * chat rooms, outside our software.
 *
 * So for these ids: /exchange/<id> shows a directory card (DirectoryCard.tsx), boards and lists show the name only,
 * and every buy, sell, list and swap path refuses (DIRECTORY_ONLY_REFUSAL). Pure: no DOM, no network, no imports,
 * so money paths (sell.ts, checkedPurchase.ts, agentTrade.ts) can use it without pulling in UI code.
 */

/** $SCAMMERS (BSV-21). The same id as deals/royaltyGrant.ts SCAMMERS_TOKEN_ID (directoryOnly.test.ts checks). */
export const SCAMMERS_ID = '1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0';

export type DirectoryEntry = {
  /** Normalised token id, lowercase `txid_vout`. */
  id: string;
  /** Ticker without the $. */
  ticker: string;
  issuer: string;
  /** The public room, https only. */
  roomUrl: string;
  roomLabel: string;
};

const ENTRIES: readonly DirectoryEntry[] = [
  {
    id: SCAMMERS_ID,
    ticker: 'SCAMMERS',
    issuer: 'The Bitcoin Corporation Ltd',
    // No Scam City / $SCAMMERS room route in the app yet: the community's own site.
    roomUrl: 'https://scammerscartel.com',
    roomLabel: 'scammerscartel.com',
  },
];

/** Every directory-only token id (normalised). */
export const DIRECTORY_ONLY_IDS: ReadonlySet<string> = new Set(ENTRIES.map((e) => e.id));

const TOKEN_ID = /^[0-9a-f]{64}_\d{1,6}$/;

/**
 * A token id as tokenIdentity.parseTokenId normalises it (trimmed, lowercase, "txid.vout" → "txid_vout"), also
 * accepting a room key's "bsv21:" prefix. null when it isn't a token id.
 */
export const normDirectoryId = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/^bsv21:/, '')
    .replace('.', '_');
  return TOKEN_ID.test(id) ? id : null;
};

/** True for a token the Exchange may only list by name: no price, no buy, sell, list or swap. */
export const isDirectoryOnly = (raw: unknown): boolean => {
  const id = normDirectoryId(raw);
  return !!id && DIRECTORY_ONLY_IDS.has(id);
};

/** The directory entry for a token id, or null for every other token. */
export const directoryEntry = (raw: unknown): DirectoryEntry | null => {
  const id = normDirectoryId(raw);
  return (id && ENTRIES.find((e) => e.id === id)) || null;
};

/** A ticker ("$SCAMMERS", "scammers") that belongs to a directory-only token. Only for links that name a ticker. */
export const isDirectoryOnlyTicker = (raw: unknown): boolean => {
  if (typeof raw !== 'string') return false;
  const t = raw.trim().replace(/^\$/, '').toUpperCase();
  return !!t && ENTRIES.some((e) => e.ticker === t);
};

/**
 * What a buy, sell, list or swap of a directory-only token says instead (agents and the CLI see this too). Worded
 * without store-banned words (storeBuild.ts STORE_BANNED_WORDS): sell.ts and checkedPurchase.ts are in every edition.
 */
export const DIRECTORY_ONLY_REFUSAL = 'This token is not offered in this app, or to the public.';

/** Throws DIRECTORY_ONLY_REFUSAL for a directory-only token; does nothing for any other. */
export const assertNotDirectoryOnly = (raw: unknown): void => {
  if (isDirectoryOnly(raw)) throw new Error(DIRECTORY_ONLY_REFUSAL);
};
