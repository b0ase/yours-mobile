/**
 * The light half of `window.CWI.connectWith()` (services/connectWith.ts): the action name and what may be asked for, with
 * no wallet code, so the page script, the content script, the frame rules and the card can import them.
 */
import { isCallSessionOrigin } from './callSessionAction';
import { isContactsOrigin } from './contactsAction';

export const CONNECT_WITH_ACTION = 'bwxConnectWith';
export const isConnectWithAction = (type: unknown): boolean => type === CONNECT_WITH_ACTION;

/** How the calls and contacts lines start on the connect card. Everywhere else they always start unticked. */
export const CONNECT_EXTRAS_TICKED = false;

/** What can stand on the card beside "who you are", and which of our own apps may ask for each. */
export const CONNECT_EXTRAS = ['calls', 'contacts'] as const;
export type ConnectExtra = (typeof CONNECT_EXTRAS)[number];
export const mayAskFor = (extra: ConnectExtra, origin: unknown): boolean =>
  extra === 'calls' ? isCallSessionOrigin(origin) : isCallSessionOrigin(origin) && isContactsOrigin(origin);

/** `{ calls: true, contacts: true }`, or one of them; null for anything else. */
export const readConnectWith = (params: unknown): ConnectExtra[] | null => {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const asked = params as Record<string, unknown>;
  if (
    Object.keys(asked).some((k) => !(CONNECT_EXTRAS as readonly string[]).includes(k) || typeof asked[k] !== 'boolean')
  )
    return null;
  const extras = CONNECT_EXTRAS.filter((x) => asked[x] === true);
  return extras.length ? extras : null;
};

/** What the page says after a No to "who you are". */
export const CONNECT_REFUSED = "You chose not to connect. Connect again when you're ready.";

/**
 * The main button of a connect card with the calls line on it: it says what pressing it does. Without "who you are"
 * nothing on the card is allowed.
 */
export const connectWithButton = (whoYouAre: boolean, calls: boolean): string =>
  !whoYouAre ? "Don't connect" : calls ? 'Connect and allow calls' : 'Connect without calls';
