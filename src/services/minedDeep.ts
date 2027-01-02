/**
 * Is a payment in a block for good? Yes only when two sources that don't know of each other both say so, and another
 * block is already on top of it (a newest block can still be replaced):
 *  - WhatsOnChain counts at least MIN_BLOCKS blocks on the payment, its own included;
 *  - the proof this wallet holds for it fits the block header at that height (the headers come from the 1Sat stack),
 *    and the newest block is high enough.
 * No answer, one source missing, or a payment still waiting: no. Never throws.
 */
import type { ChainTracker, MerklePath } from '@bsv/sdk';

export const MIN_BLOCKS = 2;
const TXID = /^[0-9a-f]{64}$/;

export type DeepDeps = {
  fetch: (url: string) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
  tracker: Pick<ChainTracker, 'isValidRootForHeight' | 'currentHeight'>;
};

export async function minedDeep(txid: string, proof: MerklePath | undefined, d: DeepDeps): Promise<boolean> {
  if (!TXID.test(txid) || !proof) return false;
  const byExplorer = async () => {
    const r = await d.fetch(`https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`);
    if (!r.ok) return false;
    const j = (await r.json()) as { txid?: unknown; confirmations?: unknown } | null;
    return j?.txid === txid && typeof j.confirmations === 'number' && j.confirmations >= MIN_BLOCKS;
  };
  const byHeaders = async () => {
    if (!proof.path[0]?.some((l) => l.hash === txid && l.txid)) return false;
    const height = proof.blockHeight;
    if ((await d.tracker.currentHeight()) < height + MIN_BLOCKS - 1) return false;
    return d.tracker.isValidRootForHeight(proof.computeRoot(txid), height);
  };
  const said = await Promise.all([byExplorer, byHeaders].map((ask) => ask().catch(() => false)));
  return said.every((yes) => yes === true);
}
