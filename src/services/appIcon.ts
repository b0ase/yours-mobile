/**
 * The wallet's own icon, pressed in the window of an installed web app (RB, 30 Dec 2026).
 *
 * Chrome opens the side panel itself when the icon is pressed (openPanelOnActionClick), before any of our code runs. An
 * app's window has no side panel, so there the press opened nothing the person could see. The panel is therefore turned
 * off for the tabs of app windows, and only for those: Chrome then hands us the press, and the wallet's own window opens
 * beside the app. Chrome keeps that per tab while this worker sleeps. An ordinary window is never touched: its icon
 * opens and closes the panel by itself, whatever happens here.
 */
import { openedPanel, openElsewhere, startPanel, type OpenWalletDeps } from './openWalletSite';

type Tab = { id?: number; windowId?: number };
type Listen<A extends unknown[]> = { addListener: (f: (...a: A) => void) => void };
/** The parts of `chrome` this uses. The phone and web shims have no sidePanel, so nothing here runs there. */
export type AppIconChrome = {
  sidePanel?: {
    setOptions?: (o: { tabId: number; enabled: boolean; path?: string }) => Promise<unknown>;
    getOptions?: (o: { tabId: number }) => Promise<{ enabled?: boolean }>;
  };
  windows?: {
    get?: (id: number) => Promise<{ type?: string }>;
    getAll?: (o: { populate: boolean; windowTypes: string[] }) => Promise<{ type?: string; tabs?: Tab[] }[]>;
  };
  tabs?: { onCreated?: Listen<[Tab]>; onAttached?: Listen<[number, { newWindowId: number }]> };
  action?: { onClicked?: Listen<[Tab]> };
};

/** Keeps the panel off for every tab in an app's window, and on again for one that left it. */
export function watchAppTabs(c: AppIconChrome, panelPath: string): Promise<void> {
  const { sidePanel, windows, tabs } = c;
  if (!sidePanel?.setOptions || !windows?.get) return Promise.resolve();
  const off = (tabId: number | undefined) =>
    tabId === undefined ? undefined : sidePanel.setOptions!({ tabId, enabled: false }).catch(() => undefined);
  const inApp = async (windowId: number | undefined) =>
    windowId !== undefined && (await windows.get!(windowId).catch(() => undefined))?.type === 'app';

  tabs?.onCreated?.addListener((t) => void inApp(t.windowId).then((app) => (app ? off(t.id) : undefined)));
  // "Open in app" and "Open in Chrome" move the tab, with no new one made.
  tabs?.onAttached?.addListener(
    (tabId, { newWindowId }) =>
      void (async () => {
        if (await inApp(newWindowId)) return off(tabId);
        const was = await sidePanel.getOptions?.({ tabId }).catch(() => undefined);
        if (was?.enabled === false) await sidePanel.setOptions!({ tabId, enabled: true, path: panelPath });
      })().catch(() => undefined),
  );
  // The apps open already when this worker starts (a new version, or Chrome opening them again).
  return (async () => {
    const open = (await windows.getAll?.({ populate: true, windowTypes: ['app'] })) ?? [];
    await Promise.all(open.flatMap((w) => (w.type === 'app' ? (w.tabs ?? []) : [])).map((t) => off(t.id)));
  })().catch(() => undefined);
}

/**
 * Shows the wallet for a tab: the side panel in an ordinary window, the wallet's own window beside an installed app (the
 * one that is open already comes to the front). False when neither could be shown. Synchronous up to the side panel
 * call, which Chrome only allows on the press itself. `mayOpenWindow`: asked first where no press stands behind it.
 */
export function showWalletFor(
  tab: Tab,
  deps: OpenWalletDeps,
  mayOpenWindow: () => boolean = () => true,
): Promise<boolean> {
  const req = { topFrame: true, tabId: tab.id, windowId: tab.windowId };
  const panel = startPanel(req, deps);
  return (async () => {
    const got = panel && (await openedPanel(panel, deps, req));
    if (got !== 'behind') return got === 'panel';
    return mayOpenWindow() && (await openElsewhere(deps, { ...req, app: true })).success;
  })();
}
