/**
 * What this device can say about one coin in its records: the one rule for when a coin may be left out of a count.
 *
 * A coin is left out only when a DIFFERENT payment spent it, and that payment is completed or is under way (and then it
 * is counted as an unfinished payment). Everything else this wallet owns is either counted or 'unsure', with its
 * reason. Unsure is never quietly dropped: whoever asks has to show its amount.
 *
 * Pure: no network, no storage. It decides nothing about a row, and changes none.
 */

/** As the wallet's store holds it (toolbox TableOutput). */
export type CoinRow = {
  /** The payment the coin is in. */
  transactionId: number;
  spendable: boolean;
  /** The payment said to have spent it. */
  spentBy?: number | null;
  basketId?: number | null;
  derivationPrefix?: string | null;
  derivationSuffix?: string | null;
  customInstructions?: string | null;
};

/** A payment's status on this device, or undefined when this device doesn't know that payment. */
export type SpenderStatus = (transactionId: number) => string | undefined;

/** A payment that is under way: it may still go through, and has the coin. */
export const UNDER_WAY: ReadonlySet<string> = new Set(['unprocessed', 'sending', 'unproven', 'unsigned', 'nosend']);
const FAILED: ReadonlySet<string> = new Set(['failed', 'unfail']);

export type Unsure =
  | 'no-spender' // hidden, and nothing says what spent it
  | 'spender-itself' // hidden as spent by the payment that made it
  | 'spender-failed' // the payment that took it failed
  | 'spender-unknown' // the payment that took it isn't known here, or is in a state this rule doesn't know
  | 'no-path' // money, and nothing says which key opens it
  | 'no-basket' // it has a path, so it is ours, and it is filed nowhere
  | 'payment-unheard' // another device's payment took it, and the network isn't known to have that payment
  | 'unsent-elsewhere' // change of a payment another device made and hasn't sent
  | 'same-coin' // change of an unsent payment, and another payment here uses one of that payment's coins
  | 'contradiction'; // marked as held and as spent

export type CoinState =
  | { state: 'counted' }
  | { state: 'spent' }
  | { state: 'in-use' }
  /** The record of what one of this wallet's payments sent to somebody else. */
  | { state: 'not-ours' }
  /** In a payment that failed, and the chain shows that payment can never go through (`voided`). */
  | { state: 'never-was' }
  | { state: 'unsure'; why: Unsure };

const unsure = (why: Unsure): CoinState => ({ state: 'unsure', why });

export function coinState(
  o: CoinRow,
  f: {
    status: SpenderStatus;
    /** It is filed as money, so it needs a path to its key. Tokens and a site's own items have other records. */
    money: boolean;
    /** Another payment took one of its payment's own coins, and is in a block for good (minedDeep.ts). */
    voided?: boolean;
  },
): CoinState {
  const path = !!o.derivationPrefix && !!o.derivationSuffix;
  if (o.basketId == null && !o.derivationPrefix && !o.derivationSuffix) return { state: 'not-ours' };
  const by = o.spentBy == null || o.spentBy === o.transactionId ? undefined : f.status(o.spentBy);
  const taken = by === 'completed' ? 'spent' : by !== undefined && UNDER_WAY.has(by) ? 'in-use' : undefined;
  if (taken) return o.spendable ? unsure('contradiction') : { state: taken };
  if (f.voided && FAILED.has(f.status(o.transactionId) ?? '')) return { state: 'never-was' };
  if (o.basketId == null) return unsure('no-basket');
  if (o.spendable) return f.money && !path && !o.customInstructions ? unsure('no-path') : { state: 'counted' };
  if (o.spentBy == null) return unsure('no-spender');
  if (o.spentBy === o.transactionId) return unsure('spender-itself');
  return unsure(by !== undefined && FAILED.has(by) ? 'spender-failed' : 'spender-unknown');
}
