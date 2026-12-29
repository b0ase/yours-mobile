/**
 * The light half of `window.CWI.getMail()` (services/mailRead.ts): the action name, the words and the one site that may
 * ask, with no wallet code, so the page script, the content script and the sheet can import them.
 */
export const GET_MAIL_ACTION = 'bwxGetMail';
export const isGetMailAction = (type: unknown): boolean => type === GET_MAIL_ACTION;

/** bMailX, our own mail app. The exact origin, https only: nobody else can ask, not even to show the sheet. */
export const MAIL_READ_ORIGINS: readonly string[] = ['https://app.bmailx.com'];
export const isMailReadOrigin = (origin: unknown): boolean =>
  typeof origin === 'string' && MAIL_READ_ORIGINS.includes(origin);

/** The sheet line, in the words the person reads. */
export const MAIL_READ_LINE = 'Read your mail';
export const MAIL_READ_DETAIL =
  "It sees your public identity (the key that names you) and the letters sent to you: who wrote, when, the subject, the words and any stamp. It can't send or delete mail, spend, or see your keys.";
/** The reason the grant is stored with. */
export const MAIL_READ_REASON = 'Read your mail';
/** What Connections and Settings call the grant (never the record name it is stored under). */
export const MAIL_READ_LABEL = 'your mail (read-only)';
/** Prefix of the synthetic sheet line's request id (it rides the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const MAIL_READ_REQUEST_PREFIX = 'reconnect-mail-read-';
export const isMailReadRequestId = (id: string | undefined): boolean => !!id && id.startsWith(MAIL_READ_REQUEST_PREFIX);
/** Display-only protocol line the sheet request carries (no key is derived from it). */
export const MAIL_READ_PROTOCOL_NAME = 'mail read';

/** One call answers with at most this many letters, and at most this many characters of subject and text. */
export const MAIL_LETTERS_MAX = 200;
export const MAIL_CHARS_MAX = 1_000_000;
/** `skip` lists at most this many ids; more than that and the call is refused (it is malformed, not truncated). */
export const MAIL_SKIP_MAX = 5000;

const LETTER_ID = /^[0-9a-f]{8,64}$/;
/** The ids the app already has, or null when the call is malformed. No arguments: none. */
export const readMailRequest = (params: unknown): string[] | null => {
  if (params === undefined || params === null) return [];
  if (typeof params !== 'object') return null;
  const { skip } = params as { skip?: unknown };
  if (skip === undefined) return [];
  if (!Array.isArray(skip) || skip.length > MAIL_SKIP_MAX) return null;
  return skip.every((x) => typeof x === 'string' && LETTER_ID.test(x)) ? (skip as string[]) : null;
};
