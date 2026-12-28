import { sortedRecipients, type BundleRequest } from '../../services/permissionBundle';
import { isSendAll } from '../../services/spendRecipients';

export interface Payee {
  to: string;
  /** Undefined: a sentence, not a payee. */
  satoshis?: number;
  outputs: number;
}
/** What spendRecipients.ts describeLockingScript calls a script it has no better name for. */
const CUSTOM_SCRIPT = 'a custom script';
/** Exactly an address (spendRecipients.ts describeLockingScript): the only payees whose outputs can be added up. */
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{25,35}$/;

/**
 * Everyone a payment pays, largest first, one row each, never shortened. Outputs to the same address are added up;
 * a custom script, data or token output has a row of its own, since two that read alike may pay different people. Those
 * are numbered, in the order they are drawn.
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
  const sorted = sortedRecipients(rows);
  return sorted.map((row) => {
    const alike = sorted.filter((r) => r.to === row.to);
    if (alike.length < 2 || ADDRESS.test(row.to)) return row;
    const n = alike.indexOf(row) + 1;
    return { ...row, to: row.to === CUSTOM_SCRIPT ? `custom script ${n}` : `${row.to}, ${n} of ${alike.length}` };
  });
};
