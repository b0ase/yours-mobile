/** "Open with my passkey" on another screen of the unlock page: the unlock page's own passkey button is pressed. */
const ASK = 'bwx:open-with-passkey';
export const openWithPasskey = () => void window.dispatchEvent(new Event(ASK));
/** Returns what stops listening. */
export const onOpenWithPasskey = (run: () => void): (() => void) => {
  window.addEventListener(ASK, run);
  return () => window.removeEventListener(ASK, run);
};
