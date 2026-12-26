/**
 * Is this output plain money: exactly a P2PKH script (nothing before or after it, so no inscription or token) on more
 * than one satoshi? A one-satoshi P2PKH can be a collectible that was sent on, so it never counts as money.
 */
const P2PKH_ONLY = /^76a914[0-9a-f]{40}88ac$/i;

export const isPlainPayment = (scriptHex: string | null | undefined, satoshis: number | null | undefined): boolean =>
  typeof scriptHex === 'string' && P2PKH_ONLY.test(scriptHex) && typeof satoshis === 'number' && satoshis > 1;
