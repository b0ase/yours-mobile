import { LEAVE, LEAVE_ANSWER, type Leaving } from './walletPages';

/** A page that is still running this long after it closed itself couldn't. */
const STILL_HERE_MS = 900;

type Prompt = { kind: string; requestID?: string };

/**
 * What to show in a wallet panel that has just connected its port (or said it is ready). The prompt the background
 * opened the panel for comes first; otherwise the oldest queued prompt. A request must never wait for a click,
 * scroll or key press in the page to appear (owner, 25 Oct 2026, extension 5.2.x after a Chrome restart).
 */
export const promptForNewPanel = (
  onConnect: Prompt | undefined,
  next: Prompt | undefined,
  kindIsUnlock = (k: string) => k === 'unlock',
): Prompt | undefined => {
  const p = onConnect ?? next;
  return p && !kindIsUnlock(p.kind) ? p : undefined;
};

type PortLike = {
  onMessage?: { addListener: (f: (m: unknown) => void) => void };
  onDisconnect?: { addListener: (f: () => void) => void };
  postMessage: (m: unknown) => void;
  disconnect: () => void;
};

/**
 * The panel's 'extension-popup' port, kept open. Chrome stops an idle service worker (and starts a fresh one after a
 * browser restart); its ports disconnect with it. A panel that never reconnected was invisible to the new worker, so
 * prompts went down the "no panel open" path and sat until some user input happened. Reconnect straight away (which
 * also wakes the worker) and announce PANEL_READY so the worker pushes anything already pending.
 */
export const keepPanelPort = (
  connect: () => PortLike,
  onMessage: (m: unknown) => void,
  retryMs = (attempt: number) => Math.min(250 * 2 ** attempt, 5000),
  schedule: (f: () => void, ms: number) => unknown = (f, ms) => setTimeout(f, ms),
  /** The browser window this panel is in: it gets only what was asked from there (services/promptPlace.ts). */
  inWindow: () => Promise<number | undefined> = async () => undefined,
  /** For a site's button that closes the wallet again (services/walletToggle.ts). */
  self: { busy: () => boolean; close: () => void; born?: number } = { busy: () => true, close: () => undefined },
): (() => void) => {
  /** Can't tell: then it is. */
  const busy = () => {
    try {
      return self.busy();
    } catch {
      return true;
    }
  };
  let windowId: number | undefined;
  let stopped = false;
  let port: PortLike | undefined;
  let attempt = 0;
  const open = () => {
    if (stopped) return;
    try {
      port = connect();
    } catch {
      schedule(open, retryMs(attempt++)); // extension reloading
      return;
    }
    const from = port;
    port.onMessage?.addListener((m) => {
      attempt = 0;
      const ask = (m ?? {}) as { action?: unknown; id?: unknown; until?: unknown };
      if (ask.action === LEAVE) {
        const say = (is: Leaving) => {
          try {
            from?.postMessage({ action: LEAVE_ANSWER, id: ask.id, is });
          } catch {
            /* the worker went away: it waits for no answer any more */
          }
        };
        // Late: whoever asked has taken it for busy, and told the site so.
        if (typeof ask.until === 'number' && Date.now() > ask.until) return;
        if (busy()) return say('busy');
        say('going');
        self.close();
        // Chrome slides a panel out in a third of a second, with its page still running.
        schedule(() => say(busy() ? 'busy' : 'cant'), STILL_HERE_MS);
        return;
      }
      onMessage(m);
    });
    port.onDisconnect?.addListener(() => {
      port = undefined;
      if (!stopped) schedule(open, attempt === 0 ? 0 : retryMs(attempt++));
      attempt = Math.max(attempt, 1);
    });
    const ready = (to: PortLike | undefined) => {
      try {
        to?.postMessage({
          action: 'PANEL_READY',
          ...(windowId === undefined ? {} : { windowId, ...(self.born === undefined ? {} : { born: self.born }) }),
        });
      } catch {
        /* disconnected already: onDisconnect retries */
      }
    };
    ready(port);
    // Known from the first connection on, so a restarted worker is told at once.
    if (windowId === undefined)
      inWindow().then(
        (id) => {
          windowId = id;
          if (id !== undefined && !stopped) ready(port);
        },
        () => undefined,
      );
  };
  open();
  return () => {
    stopped = true;
    port?.disconnect();
  };
};

/** The browser window this page is in, as Chrome says, with a side panel or without. Undefined where it can't be asked. */
export const panelWindowId = async (): Promise<number | undefined> => {
  const c = (globalThis as { chrome?: { windows?: { getCurrent?: () => Promise<{ id?: number } | undefined> } } })
    .chrome;
  return (await c?.windows?.getCurrent?.())?.id;
};

/** A browser window in fullscreen (a game) hides the wallet's prompt surfaces until the user interacts. */
export const isFullscreenWindow = (w: { state?: string } | undefined): boolean => w?.state === 'fullscreen';

type WindowLike = { id?: number; type?: string; tabs?: { url?: string }[] };

/**
 * The wallet's own approval window (prompt.html in a popup window), if one is open. When the wallet is locked, a
 * site's request first opens this window to unlock (a password is never typed into a sheet over a site). The approval
 * that follows must load into that same window: putting it in an in-page sheet left the window on "Waiting for
 * request…" while the real "Connect" sat in the site's tab behind it (owner, brecordx.com, 11 Dec 2026: over 5
 * minutes to connect).
 */
export const openPromptWindowId = (windows: readonly WindowLike[], promptUrl: string): number | undefined =>
  windows.find((w) => w.type === 'popup' && w.id !== undefined && w.tabs?.some((t) => t.url?.startsWith(promptUrl)))
    ?.id;
