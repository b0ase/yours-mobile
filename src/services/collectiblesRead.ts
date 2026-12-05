/**
 * The light half of `window.CWI.getCollectiblesSummary()` (services/collectiblesSummary.ts): the action name and the
 * words, with no wallet code, so the content script, the phone's injected provider, the frame bridge and the sheet can
 * import them without pulling in the reader.
 */
export const COLLECTIBLES_SUMMARY_ACTION = 'bwxCollectiblesSummary';
export const isCollectiblesSummaryAction = (type: unknown): boolean => type === COLLECTIBLES_SUMMARY_ACTION;

/** The sheet line, in the words the person reads. */
export const COLLECTIBLES_READ_LINE = 'See your collectibles (read-only)';
export const COLLECTIBLES_READ_DETAIL =
  'The pictures, names and collections of the NFTs you hold. Never your addresses, individual coins or history.';
/** What Connections and Settings call the grant (never the record name it is stored under). */
export const COLLECTIBLES_READ_LABEL = 'collectibles (read-only)';
/** Prefix of the synthetic sheet line's request id (it rides the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const COLLECTIBLES_REQUEST_PREFIX = 'reconnect-collectibles-';
export const isCollectiblesReadRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(COLLECTIBLES_REQUEST_PREFIX);
/** Display-only protocol line the sheet request carries (no key is derived from it). */
export const COLLECTIBLES_READ_PROTOCOL_NAME = 'collectibles read';
