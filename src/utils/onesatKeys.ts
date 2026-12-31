/**
 * The key family this wallet's 1Sat things are locked to: the receive address, NFTs, tokens, names, Locks and vesting
 * locks. Every key is found again from the 12 words by this exact pair, so it must never change by itself.
 *
 * It is written out here, once, and not taken from @1sat/types or @1sat/actions: a library's constant is its choice
 * for NEW keys, and a later version may choose another. Then the receive address and every lock key would move with
 * an update. A test (onesatKeys.test.ts) keeps every file on this one, and says when the library's differs.
 */
export const ONESAT_PROTOCOL: [0, 'onesat'] = [0, 'onesat'];
/** The same family, under the name most of the token and NFT code uses. */
export const P1SAT_PROTOCOL = ONESAT_PROTOCOL;
