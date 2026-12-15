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
import { normalizeOriginator } from '@1sat/wallet';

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

/** A site's records are kept under several spellings (https://host, host, host:443). Compared normalised. */
export const siteKey = (originator: string): string => {
  try {
    return normalizeOriginator(originator);
  } catch {
    return originator.trim().toLowerCase();
  }
};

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
