/**
 * Page side of `window.CWI.getContacts()` and `saveContact()` (services/contactsRead.ts): our own apps use the wallet's
 * address book.
 *
 *   await window.CWI.getContacts({ since })
 *     → { me, contacts: [{ id, name, verified?: false, handle?, paymail?, identityKey?, email?, phone?, avatar?, favourite?,
 *         updated }], removed: [id], upTo, total, whole?, more?, checking?, notReady? }
 *   await window.CWI.saveContact({ name, handle, paymail, email, phone }) → { saved: true, me }
 *
 * `me`: the identity key of the account that is open. After a switch it is another one: drop what was kept.
 *
 * The first getContacts opens the wallet's own "Use your contacts" line; every saveContact shows what will be saved and
 * asks. The wallet takes the site from the browser, never from the page. A refusal rejects with a code (ORIGIN,
 * INVALID_REQUEST, LOCKED, ERR_PERMISSION_DENIED, ACCOUNT_CHANGED, NOT_READY, RATE_LIMITED).
 */
import { GET_CONTACTS_ACTION, SAVE_CONTACT_ACTION } from './services/contactsAction';

export const attachContacts = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.getContacts = (args?: { since?: unknown }) => transport(GET_CONTACTS_ACTION, { since: args?.since });
  target.saveContact = (contact: unknown) => transport(SAVE_CONTACT_ACTION, contact);
};
