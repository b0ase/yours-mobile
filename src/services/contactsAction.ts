/**
 * The light half of `window.CWI.getContacts()` and `saveContact()` (services/contactsRead.ts): the action names, the
 * words and the sites that may ask, with no wallet code, so the page script, the content script and the sheet can
 * import them.
 */
import { plainName, plainText } from './plainText';

export const GET_CONTACTS_ACTION = 'bwxGetContacts';
export const SAVE_CONTACT_ACTION = 'bwxSaveContact';
export const isContactsAction = (type: unknown): boolean =>
  type === GET_CONTACTS_ACTION || type === SAVE_CONTACT_ACTION;

/** Our own apps. The exact origins, https only: nobody else can ask, not even to show the sheet. */
export const CONTACTS_ORIGINS: readonly string[] = [
  'https://app.bmailx.com',
  'https://app.bphonex.com',
  'https://app.bcalx.com',
  'https://app.bdrivex.com',
];
export const isContactsOrigin = (origin: unknown): boolean =>
  typeof origin === 'string' && CONTACTS_ORIGINS.includes(origin);

/** The sheet line, in the words the person reads. */
export const CONTACTS_READ_LINE = 'Use your contacts';
export const CONTACTS_READ_DETAIL =
  "It sees your public identity (the key that names you) and the people in your contacts: name, $name, paymail, public identity, email, phone, picture and which are favourites. It can't see your notes, their birthdays or addresses, or who you blocked. It can't change or remove anyone: adding someone asks you each time.";
/** The reason the grant is stored with. */
export const CONTACTS_READ_REASON = 'Use your contacts';
/** What Connections and Settings call the grant (never the record name it is stored under). */
export const CONTACTS_READ_LABEL = 'your contacts (read-only)';
/** Prefixes of the synthetic sheet lines' request ids (they ride the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const CONTACTS_READ_REQUEST_PREFIX = 'reconnect-contacts-read-';
export const isContactsReadRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(CONTACTS_READ_REQUEST_PREFIX);
export const CONTACT_SAVE_REQUEST_PREFIX = 'reconnect-contact-save-';
export const isContactSaveRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(CONTACT_SAVE_REQUEST_PREFIX);
/** Display-only protocol lines the sheet requests carry (no key is derived from them). */
export const CONTACTS_READ_PROTOCOL_NAME = 'contacts read';
export const CONTACT_SAVE_PROTOCOL_NAME = 'contact save';

/** One answer holds at most this many contacts and removals together. */
export const CONTACTS_MAX = 2000;

/** `since` as sent (0: everyone), or null when the call is malformed. */
export const readContactsRequest = (params: unknown): number | null => {
  if (params === undefined || params === null) return 0;
  if (typeof params !== 'object') return null;
  const { since } = params as { since?: unknown };
  if (since === undefined) return 0;
  return typeof since === 'number' && Number.isSafeInteger(since) && since >= 0 ? since : null;
};

export type ContactFields = { handle?: string; paymail?: string; email?: string; phone?: string };
export type ContactToSave = { name: string } & ContactFields;

export const CONTACT_NAME_MAX = 80;
const FIELDS: Record<keyof ContactFields, { max: number; shape: RegExp }> = {
  handle: { max: 50, shape: /^[a-z0-9_.-]+$/ },
  paymail: { max: 254, shape: /^[a-z0-9._+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/ },
  email: { max: 254, shape: /^[^\s@"<>]{1,64}@[^\s@"<>]+\.[^\s@"<>]+$/ },
  phone: { max: 40, shape: /^(?=(?:\D*\d){3})[+\d ().-]+$/ },
};
export const CONTACT_FIELDS = Object.keys(FIELDS) as (keyof ContactFields)[];

/** What to save, exactly as it is shown and kept; null when the call is malformed or asks for anything else. */
export const readContactToSave = (params: unknown): ContactToSave | null => {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const p = params as Record<string, unknown>;
  if (Object.keys(p).some((k) => p[k] !== undefined && k !== 'name' && !(k in FIELDS))) return null;
  if (typeof p.name !== 'string' || p.name.length > 4 * CONTACT_NAME_MAX) return null;
  const name = plainText(p.name);
  if (!plainName(name) || [...name].length > CONTACT_NAME_MAX) return null;
  const out: ContactToSave = { name };
  for (const k of CONTACT_FIELDS) {
    if (p[k] === undefined || p[k] === null || p[k] === '') continue;
    if (typeof p[k] !== 'string') return null;
    let v = (p[k] as string).trim();
    if (k !== 'phone') v = v.toLowerCase();
    if (k === 'handle') v = v.replace(/^\$/, '');
    if (v.length > FIELDS[k].max || plainText(v) !== v || !FIELDS[k].shape.test(v)) return null;
    out[k] = v;
  }
  return out;
};

/** The one line of a save's own sheet. `notes`: every field that will be written, and nothing that won't. */
export type ContactSaveSheet = { text: string; notes: string[]; /** They have all of it already. */ nothing?: true };
/** The answer names the account it was saved in. */
export const SAVE_SEES = 'The app sees your public identity (the key that names you)';
const FIELD_WORDS: Record<keyof ContactFields, (v: string) => string> = {
  handle: (v) => `$name: $${v}`,
  paymail: (v) => `Paymail: ${v}`,
  email: (v) => `Email: ${v}`,
  phone: (v) => `Phone: ${v}`,
};
/** `known`: the contact it adds to, by the name the person has for them; null for a new one. */
export const contactSaveSheet = (name: string, fields: ContactFields, known: string | null): ContactSaveSheet => {
  const said = CONTACT_FIELDS.flatMap((k) => (fields[k] ? [FIELD_WORDS[k](fields[k])] : []));
  if (known === null) return { text: `Save "${plainName(name)}" to your contacts`, notes: [...said, SAVE_SEES] };
  const who = plainName(plainText(known)).slice(0, CONTACT_NAME_MAX) || 'someone';
  return said.length
    ? { text: `Add to "${who}" in your contacts`, notes: [...said, 'Nothing else about them changes', SAVE_SEES] }
    : {
        text: `"${who}" is already in your contacts`,
        notes: ['There is nothing new to add', SAVE_SEES],
        nothing: true,
      };
};
