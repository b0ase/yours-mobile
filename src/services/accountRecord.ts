import type { Keys } from '../utils/keys';
import type { Account } from './types/chromeStorage.types';

/**
 * What an account's record must say, when it doesn't match the account's own keys: its addresses, its public keys and
 * the receive address on show. Null when it is right. Older versions took these from a backup file as written, so a
 * wrong one can still be here, and other accounts on this device send to it.
 */
export const recordFromKeys = (
  account: Pick<Account, 'addresses' | 'pubKeys' | 'primaryAddress'> | undefined,
  keys: Keys,
  own: readonly string[],
): Partial<Account> | null => {
  if (!account) return null;
  const addresses = {
    bsvAddress: keys.walletAddress,
    ordAddress: keys.ordAddress,
    identityAddress: keys.identityAddress,
  };
  const pubKeys = { bsvPubKey: keys.walletPubKey, ordPubKey: keys.ordPubKey, identityPubKey: keys.identityPubKey };
  const differs = (have: object | undefined, want: Record<string, string>) =>
    Object.entries(want).some(([k, v]) => !!v && (have as Record<string, string> | undefined)?.[k] !== v);
  // Very old key records hold no identity key: nothing to compare with.
  if (!Object.values({ ...addresses, ...pubKeys }).every(Boolean)) return null;
  const shown = account.primaryAddress;
  const primary = own[0];
  const patch: Partial<Account> = {
    ...(differs(account.addresses, addresses) ? { addresses } : {}),
    ...(differs(account.pubKeys, pubKeys) ? { pubKeys } : {}),
    ...(primary && (!shown || !own.includes(shown)) ? { primaryAddress: primary } : {}),
  };
  return Object.keys(patch).length ? patch : null;
};
