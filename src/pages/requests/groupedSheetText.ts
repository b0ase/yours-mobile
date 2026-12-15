/**
 * Words for the grouped sign-in sheet (GroupedPermissionRequest.tsx). b-Aware 944/945, 15 Dec 2026: the sheet must say
 * what the grant really allows.
 *
 * - A protocol grant is not tied to one use. The permissions manager looks its token up by originator, protocol and
 *   counterparty only, so one grant covers signing, encrypting, decrypting and checksums (HMAC) with those keys.
 * - A basket grant covers seeing, adding and removing that basket's items.
 * - Both last GRANT_DEFAULT_DAYS (services/grantExpiry.ts) and are used without asking again in that time.
 *
 * PURE: no React, no chrome.
 */
import { GRANT_DEFAULT_DAYS } from '../../services/grantExpiry';

const shortKey = (k: string) => (k.length > 20 ? `${k.slice(0, 8)}…${k.slice(-6)}` : k);

/** "" for the wallet's own keys or no counterparty, " with anyone" for 'anyone', " with key 02ab…" for a public key. */
export const counterpartyWords = (counterparty?: string): string => {
  const c = (counterparty ?? '').trim();
  if (!c || c === 'self') return '';
  if (c === 'anyone') return ' with anyone';
  return ` with key ${shortKey(c)}`;
};

export const protocolGrantLine = (label: string, counterparty?: string): string =>
  `Sign, encrypt and decrypt with your “${label}” keys${counterpartyWords(counterparty)}`;

export const basketGrantLine = (name: string): string => `See, add and remove items in “${name}”`;

/** e.g. "15 Mar 2027": the day the grant ends if it is granted now. */
export const grantEndDate = (nowMs = Date.now(), locale?: string): string =>
  new Date(nowMs + GRANT_DEFAULT_DAYS * 24 * 3600 * 1000).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

/** The sentence under the title. It must not say the site will ask again for what is listed: it won't. */
export const grantSummary = (host: string, hasItems: boolean, endDate: string): string =>
  hasItems
    ? `Nothing is spent. Until ${endDate} (${GRANT_DEFAULT_DAYS} days), ${host} can do what is listed below without asking again. Payments and certificates still ask you first. Remove it any time in Settings › Permissions.`
    : 'Nothing is spent.';
