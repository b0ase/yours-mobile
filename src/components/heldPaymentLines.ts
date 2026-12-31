import type { QueuedSend } from '../services/stuckSends';
import { CONTRACT_PAID, DATA_PAID, TOKEN_PAID } from '../services/paidWords';
import type { NotSent } from '../services/unheardPayments';
import type { SendLineItem } from './SendConfirmation';

/** Restored from a backup, as the list says it: not queued on this device (services/releaseMarks.ts). */
export const RESTORED_LABEL = 'Restored from backup';
/** Another device's payment the network has no copy of (it may have dropped, or never been sent): round 6, d. */
export const ELSEWHERE_LABEL = 'From another device, not on the network';
/** Shown for one this device never saw on the network: it can be cancelled here, not sent. */
export const NEVER_SEEN_NOTE = 'Never seen on the network: Cancel releases it here.';

/** Another device's payment the network never had, given up on here (services/unheardPayments.ts). */
export const NOT_SENT_LABEL = 'From another device, didn’t go through';
/** Shown under those: true whether or not the chain check has given every coin back yet. */
export const NOT_SENT_NOTE =
  'The network doesn’t have this payment, so its money comes back to your balance. If it turns up later, it counts again.';

/** One such payment: when it was made, what it pays and to whom, as far as its own bytes say. */
export function notSentLine(p: NotSent, fmt: (sats: number) => string, hidden = false): string {
  const day =
    p.made === undefined
      ? ''
      : ` · ${new Date(p.made).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const label = `${NOT_SENT_LABEL}${day}`;
  if (p.to && !p.to.length) return `${label} · to yourself`;
  // The satoshi that carries a token isn't what it was for.
  const what = [TOKEN_PAID, DATA_PAID].find((k) => p.to?.includes(k));
  if (what && (p.amountSats ?? 0) <= p.to!.length) return `${label} · ${what}`;
  const amount = hidden || p.amountSats === undefined ? '' : ` · ${fmt(p.amountSats)}`;
  const to = !p.to?.length ? '' : ` to ${p.to.length === 1 ? shortPayee(p.to[0]) : `${p.to.length} recipients`}`;
  return `${label}${amount}${to}`;
}
const WORDS = new Set([TOKEN_PAID, DATA_PAID, CONTRACT_PAID]);
const shortPayee = (to: string) => (to.length > 12 && !WORDS.has(to) ? `${to.slice(0, 10)}…` : to);

/**
 * The confirmation sheet's lines for a held payment: each recipient its own bytes pay (never a backup's description
 * or amount: review round 3, d). Empty when its bytes couldn't be read, so it can't be sent from the list.
 */
export function heldLineItems(p: Pick<QueuedSend, 'recipients'>, fmt: (sats: number) => string): SendLineItem[] {
  return (p.recipients ?? []).map((r) => ({ address: r.to, amount: fmt(r.sats), sats: r.sats }));
}
