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
 * Who may close it: only a site that is connected now. For any other `toggle` just opens, as in a wallet that never
 * heard of it.
 *
 * What it won't close:
 *   - anything whose page doesn't close itself. The page looks once more whether something is going on in it (a sheet, a
 *     payment, a call, a half-filled field: services/keepOpen.ts) and closes, in one step, so nothing can start in
 *     between. No page, no answer or an error: it stays. Chrome's own close is only for a page that tried and couldn't;
 *   - anything while an approval or an unlock waits in it;
 *   - another window's panel, or a wallet window that wasn't opened for the window the press came from.
 * It stays then, and the answer is { opened: … }, given after the same time whatever the reason, and to a site that isn't
 * connected too.
 * Each press counts once (services/pressSense.ts, content.ts). Openings keep their limit a minute, closings have one for
 * each site.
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
import type { Leaving, PagePort, WalletPages } from './walletPages';

export type ToggleWalletResult = OpenWalletResult | { success: true; data: { closed: true } };

export type ToggleWalletDeps = OpenWalletDeps & {
  /** Is this site connected now? Only then may it close anything. */
  mayClose?: () => Promise<boolean>;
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
/** After the worker was asleep its pages connect again at once; a new one has to load first. */
const CONNECT_MS = 1_500;
/** Chrome slides the panel out: its page is still there a third of a second after it was closed. */
const SLIDE_MS = 2_000;
/** Every "it stays" is answered this long after the press: longer than the slowest reason takes. */
export const STAYS_ANSWER_MS = 2_600;
/** Closings for one site in a minute, the ones that were refused too. */
export const CLOSINGS_PER_MINUTE = 10;

type Outcome = { result: ToggleWalletResult; opened?: OpenedAs; closedAt?: number; stays?: true };
const opened = (as: OpenedAs): Outcome => ({ result: { success: true, data: { opened: as } }, opened: as });
const stays = (as: OpenedAs): Outcome => ({ ...opened(as), stays: true });
const closed = (closedAt: number): Outcome => ({ result: { success: true, data: { closed: true } }, closedAt });

export class WalletToggle<P extends PagePort = PagePort> {
  private readonly last = new Map<number, Promise<Outcome>>();
  private readonly opening = new Map<number, number>();
  private readonly closing = new Map<number, number>();
  constructor(
    private readonly pages: WalletPages<P>,
    private readonly staysMs = STAYS_ANSWER_MS,
  ) {
    // Loaded: from here on its port tells whether it is there.
    pages.onAdd = (p) => void (p.panel && this.opening.delete(p.windowId));
  }

  private readonly closings = new Map<string, number[]>();

  /** A site is closing that window's panel: what turns up in it meanwhile has to be shown somewhere else. */
  leaving(windowId: number): boolean {
    return this.closing.has(windowId);
  }

  /** Counts every try. */
  private mayTry(site: string, now: number): boolean {
    const times = (this.closings.get(site) ?? []).filter((t) => now - t < 60_000 && t <= now);
    times.push(now);
    this.closings.delete(site);
    this.closings.set(site, times.slice(-CLOSINGS_PER_MINUTE - 1));
    if (this.closings.size > 200) this.closings.delete(this.closings.keys().next().value as string);
    return times.length <= CLOSINGS_PER_MINUTE;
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
    const connected = (deps.mayClose?.() ?? Promise.resolve(false)).catch(() => false);
    // Nothing may be awaited before this line.
    const panel = allowed ? startPanel(req, deps) : undefined;
    panel?.catch(() => undefined);
    const before = w === undefined ? undefined : this.last.get(w);
    const run = (async (): Promise<Outcome> => {
      const was = await before?.catch(() => undefined);
      const spare = () => void (allowed && limiter.giveBack(at));
      const mayClose = await connected;
      // Pressed again while it was on its way out: that press is answered with it.
      if (mayClose && was?.closedAt !== undefined && was.closedAt >= at) return was;
      const site = req.site ?? '';
      if (w !== undefined && !req.app && deps.openSidePanel) {
        const before = await count;
        if (mayClose && (was?.opened === 'panel' || (!sliding && (await this.panelWasOpen(w, at, before))))) {
          spare();
          await panel?.catch(() => undefined);
          return this.mayTry(site, at) ? this.closePanel(w, deps) : stays('panel');
        }
        const got = panel && (await openedPanel(panel, deps, req));
        if (got === 'behind') req = { ...req, app: true };
        if (got === 'panel') {
          this.closing.delete(w);
          // Only when Chrome counted none at the press: else it may be the person's own, not heard from yet.
          if (before === 0 && !this.pages.in(w, true).length) this.opening.set(w, deps.now());
          return opened('panel');
        }
      }
      const own = w === undefined || !mayClose ? undefined : await deps.ownWalletWindow?.(w).catch(() => undefined);
      if (own !== undefined && deps.closeWindow) {
        spare();
        if (this.mayTry(site, at)) return this.closeWindow(own, deps);
        await deps.focusWindow?.(own).catch(() => undefined);
        return stays('window');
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
    return run.then(async (o) => {
      // A panel that opened for a connected site just now is no secret; anything else is answered at one pace.
      if (o.stays || (o.opened && !(await connected)))
        await new Promise((go) => setTimeout(go, Math.max(0, at + this.staysMs - deps.now())));
      return o.result;
    });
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
    const port = () => this.pages.in(w, true)[0]?.[0];
    await this.pages.until(() => !!port(), CONNECT_MS);
    const page = port();
    // Nothing is awaited between this look and the question, and what comes after the question waits its turn behind it.
    if (!page || deps.waitsInPanel?.(w)) return stays('panel');
    const at = deps.now();
    this.closing.set(w, at);
    this.opening.delete(w);
    const mine = () => this.closing.get(w) === at;
    const over = () => void (mine() && this.closing.delete(w));
    const byChrome = (a: Leaving) => {
      // Pressed again meanwhile: it is wanted. Something came in: it stays.
      if (a === 'cant' && mine() && !deps.waitsInPanel?.(w)) void deps.closeSidePanel?.(w).catch(() => undefined);
      else if (a === 'busy') over();
    };
    const said = await this.pages.leave(page, byChrome, deps.now);
    if (said === 'busy') {
      over();
      return stays('panel');
    }
    if (said === 'cant') byChrome(said);
    void this.pages.until(() => !port(), SLIDE_MS).then(over);
    return closed(at);
  }

  private async closeWindow(id: number, deps: ToggleWalletDeps): Promise<Outcome> {
    const port = () => this.pages.in(id, false)[0]?.[0];
    await this.pages.until(() => !!port(), CONNECT_MS);
    const page = port();
    const at = deps.now();
    const byChrome = (a: Leaving) =>
      void (a === 'cant' && !deps.waitsInWindow?.() && deps.closeWindow?.(id).catch(() => undefined));
    const said = page && !deps.waitsInWindow?.() ? await this.pages.leave(page, byChrome, deps.now) : 'busy';
    if (said === 'busy') {
      await deps.focusWindow?.(id).catch(() => undefined);
      return stays('window');
    }
    if (said === 'cant') byChrome(said);
    await this.pages.until(() => !port(), SLIDE_MS);
    return closed(at);
  }
}
