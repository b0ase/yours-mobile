/**
 * Page side of `window.CWI.getCallSession()` (services/callSession.ts): our own phone app makes and answers calls as the
 * person.
 *
 *   await window.CWI.getCallSession({ key, me }) → { session, me, name, expiresAt, api }
 *
 * `key`: the public half of an ECDSA P-256 key the page made ({ kty, crv, x, y }). The wallet tells the calls server that
 * this key may call as the person for an hour; the page signs each request with it. `session` is an id, not a secret.
 * `me`: the identity key of the account the page made that key for (compressed, hex). When another account is open, the
 * answer is ACCOUNT_CHANGED before anything is shown, sent or kept.
 * `name`: what the other person sees, or '' when the account has none. Ask again with the same key before `expiresAt`.
 *
 * The first call opens the wallet's own "Make and answer calls as you" line. A refusal rejects with a code (ORIGIN,
 * INVALID_REQUEST, LOCKED, ERR_PERMISSION_DENIED, ACCOUNT_CHANGED, TOO_MANY_SESSIONS, NOT_READY, ERROR).
 */
import { GET_CALL_SESSION_ACTION } from './services/callSessionAction';

export const attachCallSession = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.getCallSession = (args?: unknown) => transport(GET_CALL_SESSION_ACTION, args);
};
