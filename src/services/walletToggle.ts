/**
 * window.CWI.openWallet({ toggle: true }): the same button opens the wallet and closes it again (RB, 29 Dec 2026).
 * Without `toggle` it only ever opens (services/openWalletSite.ts), so "Open in bWalletX" inside a letter never closes it.
 *
 *   answers { opened: … } or { closed: true }
 *
 * Open or not is asked, never remembered: the person may have closed it with Chrome's own ✕. But the side panel only
 * opens on the press itself, before anything is awaited. So every press asks Chrome what is there and tells it to open
 * in one breath (opening an open panel does nothing), and what was there before the press decides what happens next.
 *
 * What it won't close:
 *   - anything whose page hasn't said, just now, that nothing is going on in it: no page, no answer or an error counts
 *     as busy. Only a panel this same button opened a moment ago, still loading, is closed without asking;
 *   - anything while an approval, a payment or a call is waiting or going on in it: it stays, and the answer is
 *     { opened: … }, the same as for opening, so the site doesn't learn why;
 *   - another window's panel, or a wallet window that wasn't opened for the window the press came from.
 * Each press counts once (services/pressSense.ts, content.ts). Openings still have their limit a minute.
 */
import {
  FRAME_REFUSED,
  openElsewhere,
  openedPanel,
  RATE_LIMITED,
  startPanel,
  type OpenedAs,
  type OpenWalletDeps,
  type OpenWalletLimiter,
  type OpenWalletRequest,
  type OpenWalletResult,
} from './openWalletSite';
import { CLOSE_YOURSELF, type PagePort, type WalletPages } from './walletPages';

export type ToggleWalletResult = OpenWalletResult | { success: true; data: { closed: true } };

export type ToggleWalletDeps = OpenWalletDeps & {
  /** How many side panels of ours are open in all windows, as Chrome counts them. */
  countPanels?: () => Promise<number>;
  /** chrome.sidePanel.close: Chrome 141 and later. Before that the panel's page closes itself. */
  closeSidePanel?: (windowId: number) => Promise<unknown>;
  /** An approval or an unlock waits in that window's panel. */
  waitsInPanel?: (windowId: number) => boolean;
  /** One waits in the wallet's own windows. */
  waitsInWindow?: () => boolean;
  /** The wallet window that was opened for this window, if it is still there. */
  ownWalletWindow?: (opener: number) => Promise<number | undefined>;
  closeWindow?: (id: number) => Promise<unknown>;
};

/** A panel we just opened takes a moment to load and say it is there. */
const LOADING_MS = 1_000;
/** After the worker was asleep, its pages connect again at once. */
const CONNECT_MS = 1_500;
/** A wallet window has to load the whole wallet before it can answer. */
const WINDOW_LOAD_MS = 3_000;
/** Chrome slides the panel out: its page is still there a third of a second after it was closed. */
const SLIDE_MS = 1_000;

type Outcome = { result: ToggleWalletResult; opened?: OpenedAs; closedAt?: number };
const opened = (as: OpenedAs): Outcome => ({ result: { success: true, data: { opened: as } }, opened: as });
const closed = (closedAt: number): Outcome => ({ result: { success: true, data: { closed: true } }, closedAt });

export class WalletToggle<P extends PagePort = PagePort> {
  private readonly last = new Map<number, Promise<Outcome>>();
  private readonly opening = new Map<number, number>();
  private readonly closing = new Map<number, number>();
  constructor(private readonly pages: WalletPages<P>) {
    // Loaded: from here on its port tells whether it is there.
    pages.onAdd = (p) => void (p.panel && this.opening.delete(p.windowId));
  }

  /** Chrome says that window's panel has closed. */
  panelClosed(windowId: number) {
    this.opening.delete(windowId);
    this.closing.delete(windowId);
  }

  press(req: OpenWalletRequest, limiter: OpenWalletLimiter, deps: ToggleWalletDeps): Promise<ToggleWalletResult> {
    if (!req.topFrame) return Promise.resolve(FRAME_REFUSED);
    const at = deps.now();
    const allowed = limiter.take(at, true);
    const w = req.windowId;
    const sliding = w !== undefined && this.closing.has(w);
    const count = deps.countPanels?.().catch(() => undefined);
    // Nothing may be awaited before this line.
    const panel = allowed ? startPanel(req, deps) : undefined;
    panel?.catch(() => undefined);
    const before = w === undefined ? undefined : this.last.get(w);
    const run = (async (): Promise<Outcome> => {
      const was = await before?.catch(() => undefined);
      // Pressed again while it was on its way out: that press is answered with it.
      if (was?.closedAt !== undefined && was.closedAt >= at) return was;
      const spare = () => void (allowed && limiter.giveBack(at));
      if (w !== undefined && !req.app && deps.openSidePanel) {
        if (was?.opened === 'panel' || (!sliding && (await this.panelWasOpen(w, at, await count)))) {
          spare();
          await panel?.catch(() => undefined);
          return this.closePanel(w, deps);
        }
        const got = panel && (await openedPanel(panel, deps, req));
        if (got === 'behind') req = { ...req, app: true };
        if (got === 'panel') {
          this.closing.delete(w);
          if (!this.pages.in(w, true).length) this.opening.set(w, deps.now());
          return opened('panel');
        }
      }
      const own = w === undefined ? undefined : await deps.ownWalletWindow?.(w).catch(() => undefined);
      if (own !== undefined && deps.closeWindow) {
        spare();
        return this.closeWindow(own, deps);
      }
      if (!allowed) return { result: RATE_LIMITED };
      const result = await openElsewhere(deps, req);
      return { result, opened: result.success ? result.data.opened : undefined };
    })();
    if (w !== undefined) {
      this.last.set(w, run);
      const over = () => void (this.last.get(w) === run && this.last.delete(w));
      run.then(over, over);
    }
    return run.then((o) => o.result);
  }

  /** Was it open before this press? `count`: Chrome's, taken with the press; undefined where Chrome can't say. */
  private async panelWasOpen(w: number, at: number, count: number | undefined): Promise<boolean> {
    const here = () => this.pages.in(w, true).some(([, p]) => p.born <= at);
    if (here()) return true;
    const since = this.opening.get(w);
    if (since !== undefined && at - since < LOADING_MS && !this.pages.in(w, true).length) return true;
    if (count === 0) return false;
    // Panels are open that haven't said where yet: this worker was asleep until this press.
    const known = () => this.pages.panels().filter((p) => p.born <= at).length;
    await this.pages.until(() => here() || (count !== undefined && known() >= count), CONNECT_MS);
    return here();
  }

  private async closePanel(w: number, deps: ToggleWalletDeps): Promise<Outcome> {
    const stays = opened('panel');
    const ports = () => this.pages.in(w, true).map(([p]) => p);
    // Opened by this button a moment ago and still loading: only an approval it was given can be waiting.
    const since = this.opening.get(w);
    const loading = since !== undefined && deps.now() - since < LOADING_MS && !ports().length;
    if (!loading && (await this.pages.busy(ports()))) return stays;
    // Asked last, with nothing awaited between this and the close: one may have come in meanwhile.
    if (deps.waitsInPanel?.(w)) return stays;
    const at = deps.now();
    this.closing.set(w, at);
    this.opening.delete(w);
    const gone = () => !ports().length;
    const byChrome = await deps.closeSidePanel?.(w).then(
      () => true,
      () => false,
    );
    if (!byChrome) {
      await this.pages.until(() => !gone(), LOADING_MS);
      if (deps.waitsInPanel?.(w)) {
        this.closing.delete(w);
        return stays;
      }
      const asked = ports().length > 0;
      for (const p of ports())
        try {
          p.postMessage({ action: CLOSE_YOURSELF });
        } catch {
          /* gone already */
        }
      // None ever said it was there, or it didn't go: it is still open.
      if (!(await this.pages.until(gone, SLIDE_MS)) || !asked) {
        this.closing.delete(w);
        return stays;
      }
    }
    void this.pages.until(gone, SLIDE_MS).then(() => void (this.closing.get(w) === at && this.closing.delete(w)));
    return closed(at);
  }

  private async closeWindow(id: number, deps: ToggleWalletDeps): Promise<Outcome> {
    const ports = () => this.pages.in(id, false).map(([p]) => p);
    await this.pages.until(() => ports().length > 0, WINDOW_LOAD_MS);
    // It closes only when its page has just said that nothing is going on, and nothing came in since.
    if ((await this.pages.busy(ports())) || deps.waitsInWindow?.()) {
      await deps.focusWindow?.(id).catch(() => undefined);
      return opened('window');
    }
    const at = deps.now();
    await deps.closeWindow!(id).catch(() => undefined); // closed by the person just now: it is closed
    return closed(at);
  }
}
