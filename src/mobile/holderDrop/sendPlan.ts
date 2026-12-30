import { forOneAccount, stoppedBySwitch } from '../account/oneAccount';
import { MAY_BE_OUT, NO_ROOM, sendPart } from '../account/payOnce';
import type { OneSatContext } from '@1sat/actions';
import { isAccountChanged } from '../../services/pageAccount';
import { getErrorMessage } from '../../utils/tools';
import {
  isDone,
  pendingBatches,
  recordBatch,
  sentBatches,
  serializePlan,
  startBatch,
  type DropPlan,
  type PlanBatch,
} from './holderDrop';

/** The one unfinished airdrop an account has, as text to compare: null when there is none. */
const open = (p: DropPlan | null) => (p && !isDone(p) ? serializePlan(p) : null);
/** Has another tab sent, finished, discarded or begun an airdrop since this sheet was drawn? */
export const movedOn = (kept: DropPlan | null, shown: DropPlan | null): boolean => open(kept) !== open(shown);

/**
 * Sends every pending batch in order, all from one account, and stops at the first that doesn't clearly go out. Each is
 * kept as started before it is sent (`save` says whether it could be), so whatever happens to this page, a batch that
 * may have gone out is never among the pending ones again (holderDrop.ts interruptedBatch asks about it).
 * Returns what to tell the person; '' when all of it went out.
 */
export async function sendPlan<C extends Pick<OneSatContext, 'wallet'>>(
  plan: DropPlan,
  d: {
    ctx: C;
    save: (p: DropPlan) => boolean;
    send: (ctx: C, batch: PlanBatch) => Promise<{ txid?: string; error?: string }>;
  },
): Promise<string> {
  const ctx = forOneAccount(d.ctx);
  let p = plan;
  for (const i of pendingBatches(plan)) {
    const before = p;
    p = startBatch(p, i);
    if (!d.save(p)) {
      d.save(before);
      return NO_ROOM;
    }
    const r = await sendPart(ctx, (c) => d.send(c, p.batches[i]));
    if (r.out === 'maybe') return `Batch ${i + 1} may have gone out. ${MAY_BE_OUT}`;
    if (r.out === 'no') {
      p = recordBatch(p, i, { error: getErrorMessage(r.why) });
      d.save(p);
      return isAccountChanged(r.why)
        ? stoppedBySwitch(p.batches.length > 1 ? 'Batches' : 'Batch', sentBatches(p), pendingBatches(p))
        : `Batch ${i + 1} was not sent: ${getErrorMessage(r.why)} The rest are waiting.`;
    }
    p = recordBatch(p, i, { txid: r.value.txid });
    d.save(p);
    if (r.value.error) return `Batch ${i + 1} went out, but: ${getErrorMessage(r.value.error)} The rest are waiting.`;
  }
  return '';
}
