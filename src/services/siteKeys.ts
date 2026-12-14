/**
 * The site-only key (docs/SITE-IDENTITY.md; RB, 14 Dec 2026). A site that wants a key for itself alone asks for it
 * openly, under SITE_KEY_PROTOCOL with counterparty 'self' and keyID = its own host. The wallet enforces the keyID: any
 * other value is refused before any sheet, so site A can never derive, see or use site B's key. Nothing is substituted:
 * the site gets exactly the BRC-42 key it named, and the same 12 words give the same key after a restore.
 *
 * Not offered on this protocol: privileged keys, raw-hash signing, a counterparty other than 'self', any level but 2,
 * and key-linkage reveals. Certificates and BRC-29 payments never use it.
 */

import { normalizeOriginator } from '@1sat/wallet';
import { APP_NAME } from '../mobile/storeBuild';
import { isSiteKeyProtocolName, SITE_KEY_PROTOCOL } from './siteIdentity';

/**
 * The keyID a caller must use: its own host, lower case, with a non-default port kept and the default one dropped
 * (@1sat normalizeOriginator, the form the manager's callers carry). "https://Shop.Example:8443/x" → "shop.example:8443".
 */
export const siteKeyID = (originator: string): string => normalizeOriginator(originator);

/** Calls that may use the site-only key. */
const KEY_METHODS: ReadonlySet<string> = new Set([
  'getPublicKey',
  'createSignature',
  'verifySignature',
  'encrypt',
  'decrypt',
  'createHmac',
  'verifyHmac',
]);
/** Calls refused on it: they would reveal how the key links to the user. */
const LINKAGE_METHODS: ReadonlySet<string> = new Set(['revealSpecificKeyLinkage']);

const NAME = SITE_KEY_PROTOCOL[1];
export const SITE_KEY_LEVEL_REFUSAL = `The "${NAME}" protocol is level 2 only`;
export const SITE_KEY_ID_REFUSAL = `A site's own key has keyID set to the site's own host`;
export const SITE_KEY_COUNTERPARTY_REFUSAL = `The "${NAME}" protocol takes counterparty "self" only`;
export const SITE_KEY_PRIVILEGED_REFUSAL = `${APP_NAME} has no privileged site keys`;
export const SITE_KEY_RAW_HASH_REFUSAL = `${APP_NAME} signs data with a site's own key, never a raw hash`;
export const SITE_KEY_LINKAGE_REFUSAL = `${APP_NAME} does not reveal key linkage for a site's own key`;

/**
 * Why an outside caller's call on the site-only key must be refused, or null (not this protocol, or a correct call,
 * which then goes on to the normal permission sheet).
 */
export const siteKeyRefusal = (method: string, args: unknown, originator: string): string | null => {
  if (!args || typeof args !== 'object') return null;
  const a = args as {
    protocolID?: unknown;
    keyID?: unknown;
    counterparty?: unknown;
    privileged?: unknown;
    hashToDirectlySign?: unknown;
  };
  const p = a.protocolID;
  if (!Array.isArray(p) || p.length !== 2 || !isSiteKeyProtocolName(p[1])) return null;
  if (LINKAGE_METHODS.has(method)) return SITE_KEY_LINKAGE_REFUSAL;
  if (!KEY_METHODS.has(method)) return null;
  if (p[0] !== 2) return SITE_KEY_LEVEL_REFUSAL;
  if (a.privileged) return SITE_KEY_PRIVILEGED_REFUSAL;
  if (a.counterparty !== 'self') return SITE_KEY_COUNTERPARTY_REFUSAL;
  const own = siteKeyID(originator);
  if (!own || a.keyID !== own) return `${SITE_KEY_ID_REFUSAL} ("${own}")`;
  if (method === 'createSignature' && a.hashToDirectlySign !== undefined && a.hashToDirectlySign !== null)
    return SITE_KEY_RAW_HASH_REFUSAL;
  return null;
};

/**
 * Enforce the site-only key rules on every outside call, whatever path reached the wallet, before the manager can
 * raise a sheet. The wallet's own calls (adminOriginator) pass through.
 */
export function guardSiteKeys<T extends object>(manager: T, adminOriginator: string): T {
  const m = manager as Record<string, unknown>;
  for (const method of [...KEY_METHODS, ...LINKAGE_METHODS]) {
    const original = m[method];
    if (typeof original !== 'function') continue;
    m[method] = async (args: unknown, originator?: string) => {
      if (originator !== adminOriginator) {
        const refusal = siteKeyRefusal(method, args, originator ?? '');
        if (refusal) throw new Error(refusal);
      }
      return (original as (a: unknown, o?: string) => Promise<unknown>).call(manager, args, originator);
    };
  }
  return manager;
}
