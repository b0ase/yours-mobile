import { OP, P2PKH, Script } from '@bsv/sdk';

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

/**
 * A token this address alone can spend: the token's inscription, and then exactly the address's own P2PKH. A listing, a
 * time lock or any other script can name the address too, and is not theirs to spend.
 */
export const isPlainToken = (scriptHex: string, address: string): boolean => {
  try {
    const { chunks } = Script.fromHex(scriptHex);
    if (chunks[0]?.op !== OP.OP_0 || chunks[1]?.op !== OP.OP_IF) return false;
    if (String.fromCharCode(...(chunks[2]?.data ?? [])) !== 'ord') return false;
    const end = chunks.findIndex((c) => c.op === OP.OP_ENDIF);
    // Nothing but data in the inscription.
    if (end < 0 || chunks.slice(2, end).some((c) => c.op > OP.OP_16)) return false;
    return new Script(chunks.slice(end + 1)).toHex() === new P2PKH().lock(address).toHex();
  } catch {
    return false;
  }
};
