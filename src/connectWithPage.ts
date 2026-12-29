/**
 * Page side of `window.CWI.connectWith()` (services/connectWith.ts): bPhoneX connects with ONE card.
 *
 *   await window.CWI.connectWith({ calls: true, contacts: true }) → { publicKey, calls, contacts }
 *
 * One card, a line for each thing: who you are, make and answer calls, use your contacts. `publicKey` is the identity key.
 * `calls` and `contacts` say what the person allowed (true or false); one that wasn't asked for is left out. Allowed there
 * is allowed: getCallSession() and getContacts() then answer without a card. When something was left out, its own call asks
 * for it later, after a tap.
 *
 * Call it from the person's Connect tap only. A refusal of "who you are" rejects with ERR_PERMISSION_DENIED, and nothing
 * is stored. Other codes: ORIGIN, INVALID_REQUEST, LOCKED, ACCOUNT_CHANGED (another account, or locked, while the card
 * was up), and those of getPublicKey.
 */
import { CONNECT_WITH_ACTION } from './services/connectWithAction';

export const attachConnectWith = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.connectWith = (args?: unknown) => transport(CONNECT_WITH_ACTION, args);
};
