/**
 * The light half of `window.CWI.getCollectiblesSummary()` (services/collectiblesSummary.ts): the action name and the
 * words, with no wallet code, so the content script, the phone's injected provider, the frame bridge and the sheet can
 * import them without pulling in the reader.
 */
export const COLLECTIBLES_SUMMARY_ACTION = 'bwxCollectiblesSummary';
export const isCollectiblesSummaryAction = (type: unknown): boolean => type === COLLECTIBLES_SUMMARY_ACTION;

/** The sheet line, in the words the person reads. */
export const COLLECTIBLES_READ_LINE = 'See your collectibles (read-only)';
/**
 * True for both calls behind this grant: getCollectiblesSummary (origins only) and a site's BRC-147 listOutputs of the
 * ordinals basket (services/ordinalsBasketRead.ts), which also gives each NFT's current place on chain (12 Dec 2026).
 */
export const COLLECTIBLES_READ_DETAIL =
  'The NFTs you hold: their pictures, names, collections and where each one is on chain. Never your money, your other coins or your keys.';
/**
 * The reason a collectibles grant is stored with since the grant also covers each NFT's place on chain (12 Dec 2026).
 * A grant stored with any other reason was allowed on the older sheet, which never said that, so the site asks once
 * more (b-Aware 924; owner 16 Dec 2026: "ask once more"). The store keeps no version field, so the reason is the mark.
 */
export const COLLECTIBLES_GRANT_REASON = 'See your collectibles and where each one is on chain (read-only)';
/** A stored collectibles grant still answers only when it was allowed on the current sheet. */
export const isCurrentCollectiblesGrant = (grant: { reason?: unknown } | null | undefined): boolean =>
  !!grant && grant.reason === COLLECTIBLES_GRANT_REASON;
/** What Connections and Settings call the grant (never the record name it is stored under). */
export const COLLECTIBLES_READ_LABEL = 'collectibles (read-only)';
/** Prefix of the synthetic sheet line's request id (it rides the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const COLLECTIBLES_REQUEST_PREFIX = 'reconnect-collectibles-';
export const isCollectiblesReadRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(COLLECTIBLES_REQUEST_PREFIX);
/** Display-only protocol line the sheet request carries (no key is derived from it). */
export const COLLECTIBLES_READ_PROTOCOL_NAME = 'collectibles read';
