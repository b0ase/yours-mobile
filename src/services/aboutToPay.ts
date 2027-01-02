/**
 * Somebody is about to pay: a Send page or an approval is open. A backup push holds the wallet's storage until it ends
 * (pushView.ts says why), and a payment made meanwhile waits for it. So no push is begun at such a moment, for
 * PUSH_HOLD_MS at most (deviceSync.ts); then it goes all the same. A payment's own save before it is sent never waits.
 */
export const PUSH_HOLD_MS = 2 * 60_000;
/** How soon a push that was held back looks again. */
export const PUSH_LOOK_MS = 5_000;

export function createAboutToPay(now: () => number = Date.now) {
  /** Each open page or sheet, and when it said so. One that never says it closed stops counting by itself. */
  const open = new Map<string, number>();
  let asking = () => false;
  return {
    /** The background's own word: a site's request is waiting for an answer. */
    alsoWhile(f: () => boolean) {
      asking = f;
    },
    set(id: string, on: boolean) {
      if (on) open.set(id, now());
      else open.delete(id);
    },
    now(): boolean {
      for (const [id, at] of open) if (Math.abs(now() - at) >= PUSH_HOLD_MS) open.delete(id);
      return open.size > 0 || asking();
    },
  };
}
/** The background's one list. The pages tell it by ABOUT_TO_PAY (hooks/useAboutToPay.ts). */
export const aboutToPay = createAboutToPay();
