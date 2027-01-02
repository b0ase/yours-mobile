/**
 * Money and tokens of this wallet that are NOT in its list of coins, as this device's own notes tell it.
 *
 * services/wordsCheck.ts reads the wallet's coin records. These things sit in scripts of their own, and only a note on
 * this device says they are there. A wallet that has any is never called "safe" by the check, even where a separate
 * search might find one again: none of those searches is part of a restore that has been proven.
 *
 * Counts only. Pure: the stores are passed in, nothing is opened or sent.
 */

export type OutsideKind =
  | 'mnee' // read from the addresses each time, never filed (pages/BsvWallet.tsx); `count` is the amount last seen
  | 'token-lock' // tokens behind a time lock (mobile/locks/tokenLocks.ts)
  | 'inheritance' // BSV under an inheritance plan (mobile/btrust/fund.ts)
  | 'listing' // tokens put up for sale (mobile/sell/sell.ts)
  | 'listening' // what is left of a pay-as-you-listen session (mobile/media/stream/session.ts)
  | 'launch' // coins of a launched token kept behind a lock (mobile/exchange/launch/vestingNet.ts)
  | 'invite'; // rooms with paid invites that may not have been claimed (mobile/chat/xInvites.ts)

export type Outside = { kind: OutsideKind; count: number };

export type OutsideStores = {
  /** The account's identity address, and its identity key. */
  account: string;
  identityKey: string;
  /** localStorage, or a copy of it. */
  kv: { get: (key: string) => string | null; keys: () => string[] };
  /** The names (never the contents) of the device's secure items. */
  secureKeys: string[];
  /** The token locks also kept with the account's settings. */
  savedTokenLocks?: unknown;
  /** The MNEE balance last saved with the account. */
  mnee?: number;
};

/** A note that is there but can't be read counts as one thing: better one too many than one left out. */
const list = (raw: string | null): unknown[] => {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v : [null];
  } catch {
    return [null];
  }
};
const field = (x: unknown, k: string): unknown =>
  x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined;

export function outsideItems(s: OutsideStores): Outside[] {
  const at = (key: string) => list(s.kv.get(key));
  const locks = [
    ...at(`bwx.tokenLocks.${s.account}`),
    ...(Array.isArray(s.savedTokenLocks) ? (s.savedTokenLocks as unknown[]) : []),
  ];
  const id = (r: unknown) => String(field(r, 'outpoint') ?? '?');
  const opened = new Set(locks.filter((r) => field(r, 'unlockedTxid')).map(id));
  const found: Record<OutsideKind, number> = {
    mnee: s.mnee && s.mnee > 0 ? s.mnee : 0,
    'token-lock': new Set(locks.map(id).filter((x) => !opened.has(x))).size,
    // These two lists are the device's, not one account's: they count for whichever account is being removed.
    inheritance: at('btrust.plans.v1').length,
    listing: at('bwallet.sell.listings').length,
    listening: at('bwx.bmusic.sessions').filter((r) => {
      const whose = field(r, 'identityKey');
      return !whose || whose === s.identityKey;
    }).length,
    launch: s.kv.keys().filter((k) => k.startsWith('bwx.vestPlan.')).length,
    invite: s.secureKeys.filter((k) => k.startsWith('bwx.xinvites.')).length,
  };
  return (Object.entries(found) as [OutsideKind, number][]).flatMap(([kind, count]) =>
    count ? [{ kind, count }] : [],
  );
}
