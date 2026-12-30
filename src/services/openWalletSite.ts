/**
 * window.CWI.openWallet() (openWalletPage.ts): a site's "Open wallet" button shows the person their own wallet.
 *
 * Asked by bChatX (owner, 2 Dec 2026): its account page's "Open wallet" should open bWalletX, the extension first.
 * A web page can't open an extension's UI by itself, so the page asks and the wallet opens itself:
 *   1. the side panel on the site's tab (bWalletX; Chrome wants the tap that sent the message, so it is called
 *      before anything is awaited),
 *      Not from an installed app's window: Chrome has no side panel there and would open it in a browser window
 *      behind the app, so the wallet's own window opens beside it (services/appWindow.ts),
 *   2. else the toolbar popup, only where the manifest has one (upstream Yours build),
 *   3. else the wallet's own window (index.html, no query), focusing one that is already open instead of
 *      stacking another.
 *
 * Why there is no sheet: it reveals nothing to the site (the answer is only how it opened) and moves nothing. What
 * keeps it from being a nuisance:
 *   - the page can't choose what opens: no URL or route is read from the message, only whether the same press may close
 *     it again (`toggle`, services/walletToggle.ts);
 *   - the call must come from a tap on the page (content.ts reads navigator.userActivation, which the page can't
 *     fake) and from the top frame;
 *   - at most one open every OPEN_WALLET_MIN_GAP_MS and OPEN_WALLET_MAX_PER_MINUTE a minute, across all sites.
 * The phone and web wallet have no side panel or windows: the call fails there ("UNAVAILABLE") and the site falls
 * back to its own link.
 */
import type { ToggleWalletDeps } from './walletToggle';
import { placesBeside, type Bounds, type Place } from './appWindow';

export { isOpenWalletAction, OPEN_WALLET_ACTION } from './openWalletAction';

export const OPEN_WALLET_MIN_GAP_MS = 2_000;
export const OPEN_WALLET_MAX_PER_MINUTE = 6;
/** The wallet's main page. Always this, never anything a site sent. */
export const OPEN_WALLET_PAGE = 'index.html';
/** The wallet window: phone-shaped, like the side panel (and the Calls window, mobile/calls/popout.ts). */
export const OPEN_WALLET_WINDOW = { width: 420, height: 760 } as const;

/** chrome.storage.session: wallet window id → the window it was opened for. */
const OPENERS_KEY = 'openWalletFor';

export type OpenedAs = 'panel' | 'popup' | 'window';

export type OpenWalletResult =
  | { success: true; data: { opened: OpenedAs } }
  | { success: false; error: string; code: 'RATE_LIMITED' | 'FRAME' | 'UNAVAILABLE' | 'ERROR' };

/** From Chrome's sender, and `app` from our own content script: never from the page. */
export type OpenWalletRequest = { topFrame: boolean; tabId?: number; windowId?: number; app?: boolean; site?: string };

export type OpenWalletDeps = {
  now: () => number;
  /** chrome.sidePanel.open, when this build has a side panel. */
  openSidePanel?: (where: { tabId: number; windowId: number }) => Promise<unknown>;
  /** chrome.action.openPopup, only when the manifest has a popup. */
  openActionPopup?: () => Promise<unknown>;
  /** Chrome's word for whether that window is an installed app's (it can't be asked before the panel is opened). */
  isAppWindow?: (id: number) => Promise<boolean>;
  /** The id of a wallet window that is already open. */
  findWalletWindow?: () => Promise<number | undefined>;
  focusWindow?: (id: number) => Promise<unknown>;
  /** Opens a new wallet window, beside the given window if it can; its id, or undefined when none opened. */
  createWalletWindow?: (beside?: number, opener?: number) => Promise<number | undefined>;
};

/** One limiter for every site: a page (or several) can't open a stream of windows. */
export class OpenWalletLimiter {
  private times: number[] = [];
  constructor(
    private readonly gapMs = OPEN_WALLET_MIN_GAP_MS,
    private readonly perMinute = OPEN_WALLET_MAX_PER_MINUTE,
  ) {}

  /**
   * True, and counted, when an open is allowed at `now`. `ownPress`: this call has a press of its own (a toggle), so the
   * pause between two opens isn't needed.
   */
  take(now: number, ownPress = false): boolean {
    this.times = this.times.filter((t) => now - t < 60_000 && t <= now);
    const last = this.times[this.times.length - 1];
    if (!ownPress && last !== undefined && now - last < this.gapMs) return false;
    if (this.times.length >= this.perMinute) return false;
    this.times.push(now);
    return true;
  }

  /** That press closed the wallet: nothing was opened. */
  giveBack(at: number) {
    const i = this.times.lastIndexOf(at);
    if (i >= 0) this.times.splice(i, 1);
  }
}

const ok = (opened: OpenedAs): OpenWalletResult => ({ success: true, data: { opened } });

/**
 * Opens the wallet for a site's tap. Synchronous up to the side panel call (Chrome only honours the tap there),
 * then settles on the first way that worked.
 */
export function runOpenWallet(
  req: OpenWalletRequest,
  limiter: OpenWalletLimiter,
  deps: OpenWalletDeps,
): Promise<OpenWalletResult> {
  if (!req.topFrame) return Promise.resolve(FRAME_REFUSED);
  if (!limiter.take(deps.now())) return Promise.resolve(RATE_LIMITED);
  const panel = startPanel(req, deps);
  return (async () => {
    const got = panel && (await openedPanel(panel, deps, req));
    return got === 'panel' ? ok('panel') : openElsewhere(deps, got === 'behind' ? { ...req, app: true } : req);
  })();
}

type Refusal = Extract<OpenWalletResult, { success: false }>;
export const FRAME_REFUSED: Refusal = {
  success: false,
  code: 'FRAME',
  error: 'Only the page itself can open the wallet, not a frame in it',
};
export const RATE_LIMITED: Refusal = {
  success: false,
  code: 'RATE_LIMITED',
  error: 'The wallet was just opened. Try again in a moment.',
};

/** Asks Chrome for the side panel, at once (it needs the tap). Undefined where there is none to ask for. */
export function startPanel(req: OpenWalletRequest, deps: OpenWalletDeps): Promise<unknown> | undefined {
  if (req.app || !deps.openSidePanel || req.tabId === undefined || req.windowId === undefined) return undefined;
  try {
    return deps.openSidePanel({ tabId: req.tabId, windowId: req.windowId });
  } catch (e) {
    return Promise.reject(e);
  }
}

/** Did it open where the person can see it? 'behind': no, this is an installed app's window. */
export async function openedPanel(
  panel: Promise<unknown>,
  deps: OpenWalletDeps,
  req: OpenWalletRequest,
): Promise<'panel' | 'behind' | 'refused'> {
  const refused = await panel.then(
    () => false,
    () => true, // no tap Chrome would accept, no tab, or the panel is off there (services/appIcon.ts)
  );
  // An app the page couldn't tell us about (it started in fullscreen): no panel there, or one in a window behind it.
  const behind = req.windowId !== undefined && (await deps.isAppWindow?.(req.windowId).catch(() => false));
  return behind ? 'behind' : refused ? 'refused' : 'panel';
}

/** The toolbar popup, else the wallet's own window: beside an installed app, else where Chrome puts it. */
export async function openElsewhere(deps: OpenWalletDeps, req: OpenWalletRequest): Promise<OpenWalletResult> {
  const beside = req.app ? req.windowId : undefined;
  if (deps.openActionPopup && beside === undefined) {
    try {
      await deps.openActionPopup();
      return ok('popup');
    } catch {
      /* no focused window, or Chrome too old */
    }
  }
  if (!deps.createWalletWindow)
    return { success: false, code: 'UNAVAILABLE', error: "The wallet can't be opened from here" };
  try {
    const open = await deps.findWalletWindow?.();
    if (open !== undefined && deps.focusWindow) {
      try {
        await deps.focusWindow(open);
        return ok('window');
      } catch {
        /* closed in the meantime: open a new one */
      }
    }
    if ((await deps.createWalletWindow(beside, req.windowId)) !== undefined) return ok('window');
  } catch {
    /* fall through */
  }
  return { success: false, code: 'ERROR', error: "Couldn't open the wallet window" };
}

type WindowLike = { id?: number; type?: string; tabs?: { url?: string; pendingUrl?: string }[] };
/** The parts of `chrome` this uses (typed loosely: the phone and web shims have only some of them). */
export type OpenWalletChrome = {
  runtime: {
    getURL: (path: string) => string;
    getManifest?: () => { action?: { default_popup?: string } };
    getContexts?: (q: { contextTypes: string[] }) => Promise<{ documentUrl?: string }[]>;
  };
  sidePanel?: {
    open?: (o: { tabId: number; windowId: number }) => Promise<unknown>;
    close?: (o: { windowId: number }) => Promise<unknown>;
  };
  storage?: {
    session?: {
      get: (k: string) => Promise<Record<string, unknown>>;
      set: (o: Record<string, unknown>) => Promise<unknown>;
    };
  };
  action?: { openPopup?: () => Promise<unknown> };
  windows?: {
    getAll?: (q: { populate: boolean }) => Promise<WindowLike[]>;
    get?: (id: number, q?: { populate: boolean }) => Promise<Bounds & WindowLike>;
    remove?: (id: number) => Promise<unknown>;
    update?: (id: number, o: { focused: boolean; drawAttention?: boolean }) => Promise<unknown>;
    create?: (o: {
      url: string;
      type: 'popup';
      width: number;
      height: number;
      left?: number;
      top?: number;
      focused: boolean;
    }) => Promise<WindowLike | undefined>;
  };
};

export const walletWindowUrl = (c: Pick<OpenWalletChrome, 'runtime'>): string => c.runtime.getURL(OPEN_WALLET_PAGE);

/** A tab showing the wallet's main page (the window this opens), not a prompt, setup or Calls window. */
export const isWalletWindowUrl = (url: string | undefined, walletUrl: string): boolean =>
  !!url && (url === walletUrl || url.startsWith(`${walletUrl}#`));

/** OpenWalletDeps from the real `chrome`. Each way is offered only where this build has it. */
export function chromeOpenWalletDeps(c: OpenWalletChrome, now: () => number = Date.now) {
  const url = walletWindowUrl(c);
  const sidePanel = c.sidePanel;
  const action = c.action;
  const windows = c.windows;
  const isWalletWindow = (w: WindowLike | undefined) =>
    w?.type === 'popup' && !!w.tabs?.some((t) => isWalletWindowUrl(t.url || t.pendingUrl, url));
  // Which window each wallet window was opened for. Kept for the browser session: the worker comes and goes.
  const openers = async () =>
    ((await c.storage?.session?.get(OPENERS_KEY))?.[OPENERS_KEY] ?? {}) as Record<string, number>;
  const noteOpener = async (id: number, opener: number | undefined) => {
    if (opener === undefined || !c.storage?.session) return;
    await c.storage.session.set({ [OPENERS_KEY]: { ...(await openers()), [id]: opener } });
  };
  const hasPopup = !!c.runtime.getManifest?.().action?.default_popup;
  return {
    now,
    openSidePanel: sidePanel?.open ? (where) => sidePanel.open!(where) : undefined,
    openActionPopup: hasPopup && action?.openPopup ? () => action.openPopup!() : undefined,
    isAppWindow: windows?.get ? async (id) => (await windows.get!(id))?.type === 'app' : undefined,
    findWalletWindow: windows?.getAll
      ? async () => {
          const all = await windows.getAll!({ populate: true });
          return all.find(isWalletWindow)?.id;
        }
      : undefined,
    focusWindow: windows?.update ? (id) => windows.update!(id, { focused: true, drawAttention: true }) : undefined,
    createWalletWindow: windows?.create
      ? async (beside?: number, opener?: number) => {
          const app = beside === undefined ? undefined : await windows.get?.(beside).catch(() => undefined);
          const { width, height } = OPEN_WALLET_WINDOW;
          const tries: (Place | typeof OPEN_WALLET_WINDOW)[] = [
            ...placesBeside(app, width, height),
            OPEN_WALLET_WINDOW,
          ];
          for (const at of tries) {
            const id = (await windows.create!({ url, type: 'popup', ...at, focused: true }).catch(() => undefined))?.id;
            if (id === undefined) continue;
            await noteOpener(id, opener).catch(() => undefined);
            return id;
          }
          return undefined;
        }
      : undefined,
    countPanels: c.runtime.getContexts
      ? async () =>
          // An approval shown in a panel is a page of its own in this list: it isn't a panel.
          (await c.runtime.getContexts!({ contextTypes: ['SIDE_PANEL'] })).filter((x) =>
            isWalletWindowUrl(x.documentUrl, url),
          ).length
      : undefined,
    closeSidePanel: sidePanel?.close ? (windowId: number) => sidePanel.close!({ windowId }) : undefined,
    ownWalletWindow: windows?.get
      ? async (opener: number) => {
          const mine = Object.entries(await openers()).filter(([, o]) => o === opener);
          for (const [id] of mine.reverse())
            if (isWalletWindow(await windows.get!(+id, { populate: true }).catch(() => undefined))) return +id;
          return undefined;
        }
      : undefined,
    closeWindow: windows?.remove ? (id: number) => windows.remove!(id) : undefined,
  } satisfies ToggleWalletDeps;
}
