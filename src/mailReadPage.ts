/**
 * Page side of `window.CWI.getMail()` (services/mailRead.ts): bMailX shows the letters sent to this wallet.
 *
 *   await window.CWI.getMail({ skip: ['<letter id>', …] })
 *     → { me, total, blockedUnknown?,
 *         letters: [{ id, from, at, subject, body, inReplyTo?, stampClaimedSats, stampReceived?, more?, unreadable? }] }
 *
 * `stampClaimedSats` is what the sender says, not money received; `stampReceived: true` means the wallet took it in.
 * Letters from people the person blocked are left out, unless `blockedUnknown: true`.
 *
 * The first call opens the wallet's own "Read your mail" line; the wallet takes the site from the browser, never from
 * the page. A refusal rejects with a code (ORIGIN, LOCKED, ERR_PERMISSION_DENIED, ACCOUNT_CHANGED).
 */
import { GET_MAIL_ACTION } from './services/mailReadAction';

export const attachGetMail = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.getMail = (args?: { skip?: unknown }) => transport(GET_MAIL_ACTION, { skip: args?.skip });
};
