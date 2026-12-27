/**
 * Is this output plain money: a P2PKH script on more than one satoshi, with nothing else that could be of value? A
 * payment may carry data after an OP_RETURN (a tip, a tagged payment): that is money too, unless an inscription is in
 * there. A one-satoshi P2PKH can be a collectible that was sent on, so it never counts as money.
 */
const P2PKH_ONLY = /^76a914[0-9a-f]{40}88ac(?:6a[0-9a-f]*)?$/i;
/** How an inscription, and so every token, starts: OP_FALSE OP_IF "ord". */
const ENVELOPE = '0063036f7264';

export const isPlainPayment = (scriptHex: string | null | undefined, satoshis: number | null | undefined): boolean =>
  typeof scriptHex === 'string' &&
  P2PKH_ONLY.test(scriptHex) &&
  !scriptHex.toLowerCase().includes(ENVELOPE) &&
  typeof satoshis === 'number' &&
  satoshis > 1;
