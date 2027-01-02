/**
 * The Send form's rows, and what Max means there. Max belongs to one recipient: it is a mark on that row, next to that
 * row's own amount. Anything that changes the amount, the unit or the person takes the mark away, and so does filling
 * the form again or adding a second person. Nothing outside the rows says "send everything". Pure.
 */
import { isMainnetAddress } from '../../names/address';
import { isValidEmail } from '../../../utils/tools';
import type { SendRow } from './sendLogic';

export type Recipient = SendRow & {
  /** Max was pressed for this row: the payable address it was for, or '' while nobody was chosen yet. */
  maxFor?: string;
};
export type RecipientField = 'address' | 'satSendAmount' | 'usdSendAmount' | 'amountType' | 'error';

const payable = (a: string) => isMainnetAddress(a) || isValidEmail(a);

/** A row nobody has pressed Max on; with an amount when a link or a scan brought one. */
export const newRecipient = (address = '', sats?: number): Recipient => ({
  id: crypto.randomUUID(),
  address,
  satSendAmount: sats || null,
  usdSendAmount: null,
  amountType: sats ? 'bsv' : 'usd',
});

/** Max off: the full amount goes with it, so it can't stay behind for somebody else. */
const maxOff = (r: Recipient): Recipient => {
  if (r.maxFor === undefined) return r;
  const { maxFor: _maxFor, ...row } = r;
  return { ...row, satSendAmount: null, usdSendAmount: null };
};

const edit = (r: Recipient, field: RecipientField, value: string | number | null): Recipient => {
  if (field === 'error') return { ...r, error: value as string };
  if (field === 'amountType')
    return { ...maxOff(r), amountType: value as Recipient['amountType'], satSendAmount: null, usdSendAmount: null };
  // Editing the address or amount clears a stale submit-time error, so the message and the Send button never disagree.
  if (field !== 'address') return { ...maxOff(r), [field]: value as number | null, error: undefined };
  const address = (value as string) ?? '';
  const next: Recipient = { ...r, address, error: undefined };
  if (r.maxFor === undefined || address === r.maxFor) return next;
  // Max first, then the person: the first one chosen is who it is for. Anybody after that is another payment.
  if (r.maxFor === '') return payable(address) ? { ...next, maxFor: address } : next;
  return maxOff(next);
};

export const editRecipient = (rows: Recipient[], id: string, field: RecipientField, value: string | number | null) =>
  rows.map((r) => (r.id === id ? edit(r, field, value) : r));

export const addRecipient = (rows: Recipient[]): Recipient[] => [...rows.map(maxOff), newRecipient()];

/** Max pressed: this one person, and this amount (the whole balance as it reads now). */
export const pressMax = (rows: Recipient[], balanceSats: number): Recipient[] => {
  if (rows.length !== 1) return rows;
  const [r] = rows;
  const maxFor = payable(r.address) ? r.address : '';
  return [{ ...r, maxFor, satSendAmount: balanceSats, usdSendAmount: null, amountType: 'bsv', error: undefined }];
};

/**
 * Is this payment everything? Asked at the moment of sending, and by the form for what it shows. 'changed': Max was
 * pressed, but the balance has moved since, so the amount on the form is no longer all of it.
 */
export const sendsEverything = (rows: Recipient[], balanceSats: number): 'yes' | 'no' | 'changed' => {
  if (rows.length !== 1 || rows[0].maxFor === undefined) return 'no';
  const [r] = rows;
  return r.maxFor === r.address && r.amountType === 'bsv' && r.satSendAmount === balanceSats ? 'yes' : 'changed';
};
