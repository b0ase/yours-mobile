/**
 * Forward one page CWI call (window.CWI → content.ts) to the background, and ALWAYS answer the page.
 *
 * The page's promise (src/cwi.ts transport) waits for one event named after the call's messageId and has no
 * timeout. When the extension is reloaded or updated while a tab stays open, this content script is cut off:
 * chrome.runtime.sendMessage throws "Extension context invalidated" synchronously (or chrome.runtime.id is gone)
 * and the response callback never runs. Before this, that throw escaped the event listener and the site's
 * getPublicKey / createAction waited for ever ("Reconnect" never came back until the page was reloaded,
 * TokenBlaster gallery, 24 Oct 2026). Now the page gets a plain error it can act on.
 */
import { answerLost, notDelivered } from './failureClass';

const NOBODY_THERE = /Could not establish connection|Receiving end does not exist/i;

export const RELOAD_PAGE_ERROR = 'bWalletX was updated or restarted: reload this page to reconnect';

export interface ForwardRuntime {
  id?: string;
  lastError?: { message?: string } | null;
  sendMessage: (message: unknown, callback: (response: unknown) => void) => unknown;
}

/**
 * The message for one page call. `tap`: whether it followed a tap on the page (services/leftUnticked.ts), read here in
 * the isolated world; left out where the browser can't say. `app`: the page is in an installed app's window
 * (services/appWindow.ts), also read there.
 */
export const cwiMessage = (action: string, params: unknown, originator: string, nav: Navigator, app = false) => {
  const tap = (nav as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive;
  return { action, params, originator, ...(tap === undefined ? {} : { tap }), ...(app ? { app } : {}) };
};

export const forwardCwiCall = (
  runtime: ForwardRuntime | undefined,
  message: unknown,
  answer: (detail: unknown) => void,
): void => {
  let answered = false;
  const action = (message as { action?: unknown } | null | undefined)?.action;
  // Handed over and no answer: a payment may have gone out, so the page is told it is uncertain, not that it failed.
  // Only "nobody was there to take it" proves it never arrived: an extension reloaded midway may have been paying.
  const lost = (error: string) => (NOBODY_THERE.test(error) ? notDelivered(error) : answerLost(action, error));
  const once = (detail: unknown) => {
    if (answered) return;
    answered = true;
    answer(detail);
  };
  try {
    if (!runtime?.id) throw new Error(RELOAD_PAGE_ERROR);
    runtime.sendMessage(message, (response) => {
      const lastError = runtime.lastError;
      once(
        lastError
          ? lost(lastError.message || 'Message channel closed')
          : (response ?? answerLost(action, 'No response from service worker')),
      );
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    once(notDelivered(/context invalidated/i.test(msg) ? RELOAD_PAGE_ERROR : msg));
  }
};
