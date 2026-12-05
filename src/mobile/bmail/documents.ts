import { safeBappPath } from '../bappFrame/bappLink';

/**
 * bMail › Documents (owner, 4 Dec 2026; was the Agreements box). Documents opens the bChatX document vault
 * (www.bchatx.com/contracts/mine) inside the wallet's bApp frame (/m/bapp/:slug, bappFrame/BappLinkPage.tsx), where
 * signing works. The wallet's own Agreements page stays reachable as "Older agreements" for anyone who has some.
 * Pure (no React), so it is unit-tested.
 */
export const DOCUMENTS_LABEL = 'Documents';
export const OLDER_AGREEMENTS_LABEL = 'Older agreements';

/** The bApp that holds the vault (bappLink.ts BAPP_LINKS) and the vault's path on it. */
export const DOCUMENTS_BAPP = 'bchatx';
export const DOCUMENTS_VAULT_PATH = '/contracts/mine';

/** The in-wallet route for a vault page: the bChatX frame at that path. */
export const documentsRoute = (path: string = DOCUMENTS_VAULT_PATH): string => {
  const to = safeBappPath(path) ?? DOCUMENTS_VAULT_PATH;
  return `/m/bapp/${DOCUMENTS_BAPP}?to=${encodeURIComponent(to)}`;
};

/** Where bMail › Documents goes: /m/bapp/bchatx?to=%2Fcontracts%2Fmine. */
export const DOCUMENTS_ROUTE = documentsRoute();

/** The wallet's own Agreements page (bureau/AgreementsPage.tsx), now "Older agreements". */
export const OLDER_AGREEMENTS_ROUTE = '/m/bmail/older-agreements';
/** The one-time Import from bit-sign view, under the older agreements. */
export const BITSIGN_IMPORT_ROUTE = `${OLDER_AGREEMENTS_ROUTE}/bit-sign`;

/**
 * Old ways in, kept working: /m/bmail/agreements, /m/bureau, bMail ?tab=agreements and Desktop ?view=agreements all
 * lead to Documents now.
 */
export const OLD_AGREEMENTS_ROUTE = '/m/bmail/agreements';

/** bMail ?tab= values that mean Documents. */
export const isDocumentsTab = (tab: string | null | undefined): boolean => tab === 'documents' || tab === 'agreements';

/**
 * Show the "Older agreements" link only to someone with something there: agreements found in their bMail, or company
 * offers (those live in the Agreements page's header, offer/OffersLink.tsx).
 */
export const showOlderAgreements = (agreements: number, offersVisible: boolean): boolean =>
  agreements > 0 || offersVisible;

/** The link's label, with how many wait for the user's signature. */
export const olderAgreementsLabel = (needSignature: number): string =>
  needSignature > 0
    ? `${OLDER_AGREEMENTS_LABEL} (${needSignature > 99 ? '99+' : needSignature} to sign)`
    : OLDER_AGREEMENTS_LABEL;
