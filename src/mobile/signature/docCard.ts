import { getChatAccount } from '../chat/chatAccount';
import { getSignature, setSignature } from './signature';

/**
 * The card signature, for a document's signing pad (owner, 29 Dec 2026: "we already allow a user to sign once on the back
 * of their card, but we still ask them to sign fresh every document"). `path` is '' when they haven't signed the card.
 *
 * It is only how a signature LOOKS. Each document is still signed and sealed by the wallet, one at a time. The page that
 * asks gets a drawing after the tap, as it always has, and isn't told which it was. It may guess: a card signature comes
 * back quickly, and is the same every time.
 */
export type DocCard = { path: string; keep: (svgPath: string) => void };

/** For the account that is active now; the account is fixed here, so a switch can't move a signature to another one. */
export const docCard = (accountId: string | null = getChatAccount()): DocCard | undefined =>
  accountId
    ? { path: getSignature(accountId)?.svgPath ?? '', keep: (svgPath) => setSignature(accountId, svgPath) }
    : undefined;

/** What the pad opens on: the card signature, unless there is none or a drawing is already under way. */
export const firstChoice = (card: DocCard | undefined, kept: readonly unknown[] | undefined): 'card' | 'draw' =>
  card?.path && !kept?.length ? 'card' : 'draw';
