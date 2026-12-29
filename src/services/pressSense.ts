/**
 * One press, one answer. navigator.userActivation stays "active" for seconds after a click, long enough for a page to
 * open and close the wallet many times on it. So the presses themselves are counted, in the content script's isolated
 * world and before the page's own listeners: only Chrome can make an event `isTrusted`, and each press is used once.
 */
type PressTarget = {
  addEventListener: (t: string, f: (e: Event) => void, o: { capture: boolean; passive: boolean }) => void;
};

export const pressSense = (on: PressTarget): { take: () => boolean } => {
  let unused = false;
  /** The click that follows a pointer or a key is the same press. */
  let clickIsOurs = false;
  const listen = (type: string, f: (e: Event) => void) =>
    on.addEventListener(type, (e) => void (e.isTrusted && f(e)), { capture: true, passive: true });
  const pressed = () => {
    unused = true;
    clickIsOurs = true;
  };
  listen('pointerdown', pressed);
  listen('keydown', (e) => {
    // Enter held down clicks a button again and again: still the one press.
    if ((e as KeyboardEvent).repeat) clickIsOurs = true;
    else pressed();
  });
  listen('click', () => {
    // A click with neither before it comes from a screen reader or voice control.
    if (!clickIsOurs) unused = true;
    clickIsOurs = false;
  });
  return {
    take: () => {
      const had = unused;
      unused = false;
      return had;
    },
  };
};
