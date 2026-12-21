/**
 * Page side of `window.CWI.proveCollectible()` (services/collectibleProof.ts): a site checks that the person holds one
 * collectible it names, say to play the record they bought. Site developers: docs/COLLECTIBLE-PROOF.md.
 *
 *   await window.CWI.proveCollectible({ outpoint: '<txid>_<vout>', challenge })
 *     → { outpoint, site, publicKey, signature }
 *
 * The first call per site opens the wallet's own "Prove a collectible is yours" line; the wallet takes the site from the
 * browser, never from the page. A refusal rejects with a code (ERR_PERMISSION_DENIED, NOT_HELD, LISTED…).
 */
import { PROVE_COLLECTIBLE_ACTION } from './services/collectibleProofAction';

export const attachProveCollectible = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.proveCollectible = (args?: { outpoint?: unknown; challenge?: unknown }) =>
    transport(PROVE_COLLECTIBLE_ACTION, { outpoint: args?.outpoint, challenge: args?.challenge });
};
