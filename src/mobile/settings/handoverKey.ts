import { identityKeyOf } from '../names/names';

/**
 * The wallet key a $name is handed to (releaseName). Never a key nothing ties to that name's owner: a name Send
 * refuses, or an OpNS key that only the index vouches for (names.ts identityKeyOf). A lying index or name server could
 * otherwise name its own key and take the name (b-Aware opns-indexer, round 3).
 */
export const handoverKey = (r: Parameters<typeof identityKeyOf>[0]): string => {
  const key = identityKeyOf(r);
  if (!key) throw new Error("Couldn't find that wallet's key");
  return key;
};
