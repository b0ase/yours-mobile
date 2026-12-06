import { STILL_LOADING } from '../../services/localFirst';

/**
 * What the Store's pay sheet shows (release click-through, 4 Nov 2026).
 *
 * F-D: when a payment waits because this account is still moving to this device (services/localFirst.ts
 * LOCAL_STORE_NEEDED_MESSAGE), the sheet shows the move notice with its "Try again"
 * button FIRST, without the big price hero and with one short line, so the button sits on the first screen of a phone
 * (at 390×844 it was below the fold, while the long message sent people to the wallet's home).
 */
export const MOVING_SHORT = `Nothing was sent: ${STILL_LOADING.toLowerCase()}.`;

/** A "payments wait" message: today's words (STILL_LOADING), or the old ones an older background still sends. */
export const isMovingError = (message: string | undefined): boolean =>
  !!message && (message.startsWith(STILL_LOADING) || /moving (your wallet )?to this device/i.test(message));

/** The move's progress line (services/localFirst.ts movingMessage): short, and says how far it has got. */
export const isMoveProgress = (message: string | undefined): boolean =>
  !!message && (message.startsWith(STILL_LOADING) || /^Moving your wallet to this device/.test(message));

export function errorLayout(message: string | undefined): { hero: boolean; notice: boolean; error?: string } {
  // The progress line is shown as it is (task 70 review, B2): the same "N of M" the popup shows, never replaced.
  if (isMoveProgress(message)) return { hero: false, notice: true, error: message };
  if (isMovingError(message)) return { hero: false, notice: true, error: MOVING_SHORT };
  return { hero: true, notice: false, error: message };
}
