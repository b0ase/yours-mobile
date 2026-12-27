import { sortedRecipients, type BundleRequest } from '../../services/permissionBundle';
import { isSendAll } from '../../services/spendRecipients';

export interface Payee {
  to: string;
  /** Undefined: a sentence, not a payee. */
  satoshis?: number;
  outputs: number;
}
/** Exactly an address (spendRecipients.ts describeLockingScript): the only payees whose outputs can be added up. */
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{25,35}$/;

/**
 * Everyone a payment pays, largest first, one row each, never shortened. Outputs to the same address are added up;
 * a custom script, data or token output has a row of its own, since two that read alike may pay different people.
 */
export const payeeRows = (item: BundleRequest): Payee[] => {
  if (!item.recipients)
    return (item.spending?.satoshis ?? 0) > 0
      ? [{ to: "The wallet can't tell who this pays. Only allow it if you expected it.", outputs: 1 }]
      : [];
  if (item.recipients.length === 0) return [{ to: 'No outputs: only the network fee', outputs: 1 }];
  const rows: (Payee & { satoshis: number })[] = [];
  const at = new Map<string, number>();
  for (const x of item.recipients) {
    const known = ADDRESS.test(x.to) && !isSendAll(x.satoshis) ? at.get(x.to) : undefined;
    if (known !== undefined) {
      rows[known].satoshis += x.satoshis;
      rows[known].outputs++;
      continue;
    }
    if (ADDRESS.test(x.to) && !isSendAll(x.satoshis)) at.set(x.to, rows.length);
    rows.push({ to: x.to, satoshis: x.satoshis, outputs: 1 });
  }
  return sortedRecipients(rows);
};
