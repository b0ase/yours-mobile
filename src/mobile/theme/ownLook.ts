import { useLayoutEffect } from 'react';

/**
 * The wallet's own look, held on: while anything here holds it, no connected site's look is worn (siteLook.ts), whatever
 * tab is in front and whatever is said meanwhile. For the lock screen and every other screen where people type or see a
 * secret: it has to look the same every time, or a site could teach them to trust something that isn't the wallet. The
 * site's look comes back when the last one lets go.
 *
 * Every such screen is listed in ownLookScreens.ts, and its test finds the ones that aren't.
 */
let holds = 0;
let changed: (() => void) | null = null;
/** siteLook.ts listens. Told at once when it is held, and a moment later when it no longer is: one screen may follow another. */
export const onOwnLook = (f: () => void): void => void (changed = f);
export const ownLookHeld = (): boolean => holds > 0;

export function holdOwnLook(): () => void {
  if (++holds === 1) changed?.();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holds === 0)
      queueMicrotask(() => {
        if (!holds) changed?.();
      });
  };
}

/** While this is on screen (and `on`). Before it is painted. */
export function useOwnLook(on = true): void {
  useLayoutEffect(() => (on ? holdOwnLook() : undefined), [on]);
}

/** The same, beside a screen that can't say so itself. */
export const OwnLook = (): null => {
  useOwnLook();
  return null;
};
