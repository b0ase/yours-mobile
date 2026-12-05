/**
 * Page side of `window.CWI.getCollectiblesSummary()` (services/collectiblesSummary.ts): a connected app shows the
 * person's NFTs by origin, nothing else.
 *
 *   await window.CWI.getCollectiblesSummary()
 *     → { items: [{ origin, name, image, collection: { origin, name } | null }], more }
 *
 * The first call per site opens the wallet's own "See your collectibles (read-only)" line; the wallet takes the origin
 * from the browser. A refusal rejects with code ERR_PERMISSION_DENIED.
 */
import { COLLECTIBLES_SUMMARY_ACTION } from './services/collectiblesRead';

export const attachCollectiblesSummary = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.getCollectiblesSummary = () => transport(COLLECTIBLES_SUMMARY_ACTION, {});
};
