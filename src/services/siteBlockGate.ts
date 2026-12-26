/**
 * Block this site and Revoke All, enforced in one place (b-Aware, 15 Dec 2026).
 *
 * "Block this site" (BundleSheet) stores a basket grant that background.ts siteBlocked() reads. It used to be checked
 * only inside some handlers, so other site calls from a blocked site still reached sheets or standing grants. Now
 * background.ts onRuntimeMessage checks it ONCE for every site message (blockGateOriginator), before any per-action
 * handler; the per-handler checks stay as a second line.
 *
 * Revoke All (and Forget site / unpair, which send the same message) also clears the per-site records kept outside
 * the permission store. The pure parts of that are here: which entries belong to the site being forgotten.
 */
import { normalizeOriginator, permissionKeyToString } from '@1sat/wallet';
import { blockActive } from './permissionBundle';
import { hostKey } from './permissionSite';
import { BLOCK_SITE_BASKET } from './reservedBaskets';
import { internalRefusal } from './refusalCodes';

/**
 * The site a message must be checked against, or null when the gate does not apply: the wallet's own pages, the
 * wallet itself (admin originator) and a message with no site at all. `originator` is the message's, already
 * cross-checked against Chrome's sender.origin (or filled from it) by the listener before this runs.
 */
export const blockGateOriginator = (isFromExtension: boolean, originator: unknown, admin: string): string | null => {
  if (isFromExtension) return null;
  if (typeof originator !== 'string' || !originator || originator === admin) return null;
  return originator;
};

/**
 * Is the site blocked: 'blocked', 'open', or 'unknown' when the block store could not be read. Unknown is refused like
 * a block (CTO audit, 16 Dec 2026: an unreadable store used to let the site through). No store (the wallet is locked)
 * reads 'open': nothing can be signed until it is unlocked, and the checks after unlock read the store again.
 */
export type SiteBlockState = 'blocked' | 'open' | 'unknown';
type GrantReader = { findGrant: (key: never) => Promise<unknown> };
export const readSiteBlock = async (
  store: GrantReader | undefined | null,
  originator: string | undefined,
  admin: string,
): Promise<SiteBlockState> => {
  if (!store || !originator || originator === admin) return 'open';
  try {
    // The block is kept under the hostname, whatever port it was made from; older ones may carry the port.
    for (const o of new Set([hostKey(originator), normalizeOriginator(originator)])) {
      const grant = await store.findGrant({ type: 'basket', originator: o, basket: BLOCK_SITE_BASKET } as never);
      if (blockActive(grant as { expiry: number } | null)) return 'blocked';
    }
    return 'open';
  } catch {
    return 'unknown';
  }
};

export const BLOCK_UNKNOWN_REASON = "this site's settings could not be read, so nothing was signed or paid. Try again.";
/** The refusal for a site whose block could not be read (ERR_INTERNAL: made before anything was signed). */
export const blockUnknownError = () => internalRefusal(BLOCK_UNKNOWN_REASON);

/** The block record itself (a basket grant under BLOCK_SITE_BASKET). */
export const isBlockKey = (key: { type?: unknown; basket?: unknown } | null | undefined): boolean =>
  key?.type === 'basket' && key.basket === BLOCK_SITE_BASKET;

type GrantKeyLike = { type: string; originator: string; basket?: string };
/**
 * Block's "Revoke all" step for the permission store: every grant the site holds goes EXCEPT the block, which Block
 * writes first (so the site is never unblocked for a moment). Revoke all on its own still removes the block: that is
 * how a site is unblocked. Returns how many grants were removed.
 */
export const revokeGrantsKeepingBlock = async (store: SiteGrantStore, originator: string): Promise<number> =>
  revokeSiteGrants(store, originator, isBlockKey);

type SiteGrantStore = {
  listGrants: () => Promise<{ key: GrantKeyLike }[]>;
  deleteGrant: (key: never) => Promise<void>;
};
/** Delete every grant the site holds, on any port, except those `keep` names. Returns how many went. */
export const revokeSiteGrants = async (
  store: SiteGrantStore,
  originator: string,
  keep: (key: GrantKeyLike) => boolean = () => false,
): Promise<number> => {
  let n = 0;
  for (const g of await store.listGrants()) {
    if (!sameSite(g.key.originator, originator) || keep(g.key)) continue;
    await store.deleteGrant(g.key as never);
    n++;
  }
  return n;
};

/** Has the user let this site in? True while it holds any grant other than the record that blocks it. */
export const siteHoldsGrant = async (store: Pick<SiteGrantStore, 'listGrants'>, originator: string): Promise<boolean> =>
  (await store.listGrants()).some((g) => sameSite(g.key.originator, originator) && !isBlockKey(g.key));

/** A site's records are kept under several spellings (https://host, host, host:8443, host.). Compared by hostname. */
export const siteKey = (originator: string): string => hostKey(originator);

/** True when `entry` (any spelling) is the site `site` (any spelling). */
export const sameSite = (entry: unknown, site: string): boolean =>
  typeof entry === 'string' && !!entry && siteKey(entry) === siteKey(site);

/** A list of origins without the site. The same array when nothing changes. */
export const withoutSite = (list: readonly string[], site: string): string[] => {
  const next = list.filter((o) => !sameSite(o, site));
  return next.length === list.length ? (list as string[]) : next;
};

/** chrome.storage.local key prefix of the proveHoldings allow-list (one list per account, background.ts). */
export const PROVE_GRANT_PREFIX = 'bwxProveGrant.';
/** The allow-list key for an account's identity key ('default' before any account is open, as background.ts). */
export const proveGrantKey = (identityKey: string | undefined): string =>
  `${PROVE_GRANT_PREFIX}${identityKey || 'default'}`;

/**
 * Delete the one grant a Permissions row stands for. The row's id is "idb:" + the grant's key as text; the manager
 * splits that text on ":" and gets it wrong for a site with a port, so nothing was deleted. Here the stored grants are
 * compared with it whole. False when no stored grant has that id.
 */
export const revokeGrantByToken = async (
  store: SiteGrantStore | undefined | null,
  token: { txid?: unknown } | null | undefined,
): Promise<boolean> => {
  const id = typeof token?.txid === 'string' && token.txid.startsWith('idb:') ? token.txid.slice(4) : '';
  if (!store || !id) return false;
  for (const g of await store.listGrants())
    if (permissionKeyToString(g.key as never) === id) {
      await store.deleteGrant(g.key as never);
      return true;
    }
  return false;
};
