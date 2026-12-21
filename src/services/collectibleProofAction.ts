/**
 * The light half of `window.CWI.proveCollectible()` (services/collectibleProof.ts): the action name, the words and the
 * signed text, with no wallet code, so the content script, the phone's injected provider, the frame bridge and the sheet
 * can import them without pulling in the reader.
 */
export const PROVE_COLLECTIBLE_ACTION = 'bwxProveCollectible';
export const isProveCollectibleAction = (type: unknown): boolean => type === PROVE_COLLECTIBLE_ACTION;

/** The sheet line, in the words the person reads. */
export const COLLECTIBLE_PROOF_LINE = 'Prove a collectible is yours';
export const COLLECTIBLE_PROOF_DETAIL =
  "When this site asks about a collectible you hold, your wallet signs a note that it's yours. The site can't move it, and it never sees your money or your keys.";
/** The reason the grant is stored with. */
export const COLLECTIBLE_PROOF_REASON = 'Prove a collectible is yours';
/** What Connections and Settings call the grant (never the record name it is stored under). */
export const COLLECTIBLE_PROOF_LABEL = 'collectible proofs';
/** Prefix of the synthetic sheet line's request id (it rides the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const COLLECTIBLE_PROOF_REQUEST_PREFIX = 'reconnect-collectible-proof-';
export const isCollectibleProofRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(COLLECTIBLE_PROOF_REQUEST_PREFIX);
/** Display-only protocol line the sheet request carries (no key is derived from it). */
export const COLLECTIBLE_PROOF_PROTOCOL_NAME = 'collectible proof';

/** The first words of every signed proof. Fixed: a server rebuilds the text, so a change here is a new version. */
export const COLLECTIBLE_PROOF_PREFIX = 'bwalletx collectible proof v1';

const OUTPOINT = /^([0-9a-f]{64})[._](0|[1-9]\d{0,9})$/;
const CHALLENGE = /^[A-Za-z0-9._~-]{16,200}$/;
/** A site as the wallet names it: a host, with a port when it has one. */
const SITE = /^[a-z0-9.:[\]-]{1,300}$/;

export type CollectibleProofRequest = { outpoint: string; challenge: string };

/** Reads a site's arguments: the outpoint as `<txid>_<vout>` and the challenge, or null when either is unusable. */
export const readProofRequest = (params: unknown): CollectibleProofRequest | null => {
  if (typeof params !== 'object' || params === null) return null;
  const { outpoint, challenge } = params as Record<string, unknown>;
  if (typeof outpoint !== 'string' || typeof challenge !== 'string') return null;
  const m = OUTPOINT.exec(outpoint.trim().toLowerCase());
  if (!m || Number(m[2]) > 0xffffffff || !CHALLENGE.test(challenge)) return null;
  return { outpoint: `${m[1]}_${m[2]}`, challenge };
};

/**
 * The exact text that is signed. `site` comes from the browser, never from the page. None of the parts can hold a "|",
 * so two different requests never make the same text. Null when a part is not in its checked form.
 */
export const collectibleProofText = (site: string, r: CollectibleProofRequest): string | null => {
  const host = site.toLowerCase();
  const ok = readProofRequest(r);
  if (!SITE.test(host) || !ok || ok.outpoint !== r.outpoint) return null;
  return [COLLECTIBLE_PROOF_PREFIX, host, ok.outpoint, ok.challenge].join('|');
};
