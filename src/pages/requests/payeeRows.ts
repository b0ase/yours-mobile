import { sortedRecipients, type BundleRequest } from '../../services/permissionBundle';
import { isSendAll } from '../../services/spendRecipients';

export interface Payee {
  to: string;
  /** Undefined: a sentence, not a payee. */
  satoshis?: number;
  outputs: number;
}
/**
 * Everyone a payment pays, largest first, one row each: outputs to the same address are added up. Never shortened: a
 * site chooses the order and the number of its outputs, so a cut-off list could hide the real payee.
 */
export const payeeRows = (item: BundleRequest): Payee[] => {
  if (!item.recipients)
    return (item.spending?.satoshis ?? 0) > 0
      ? [{ to: "The wallet can't tell who this pays. Only allow it if you expected it.", outputs: 1 }]
      : [];
  if (item.recipients.length === 0) return [{ to: 'No outputs: only the network fee', outputs: 1 }];
  const byAddress = new Map<string, Payee & { satoshis: number }>();
  for (const x of item.recipients) {
    const key = isSendAll(x.satoshis) ? `all ${x.to}` : x.to;
    const had = byAddress.get(key);
    if (had && !isSendAll(x.satoshis))
      byAddress.set(key, { ...had, satoshis: had.satoshis + x.satoshis, outputs: had.outputs + 1 });
    else if (!had) byAddress.set(key, { to: x.to, satoshis: x.satoshis, outputs: 1 });
  }
  return sortedRecipients([...byAddress.values()]);
};
