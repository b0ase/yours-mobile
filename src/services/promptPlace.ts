/**
 * Where an approval is drawn, and who asked for it (29 Dec 2026, PR 766).
 *
 * A prompt can show in a side panel (one per browser window), in a sheet over the page that asked, or in the wallet's
 * own window. The queue (background.ts) is one list for all of them; this file only says which prompt belongs where,
 * so that:
 *   - a panel shows only what was asked from its own browser window, never a request from another window or from an
 *     installed app, which the person can't see from there,
 *   - one prompt is on one surface at a time, and closing that surface answers only what it shows,
 *   - when it isn't clear who asked (one site open in a tab and as an app, both waiting), the prompt goes to the
 *     wallet's own window, in front.
 *
 * The phone and web wallet have no side panel: everything there is on 'window', as it always was.
 */
export type Asker = { tabId: number; windowId: number; app?: boolean };
export type Surface = 'window' | 'sheet' | `panel ${number}`;
export type PlacedPrompt = { kind: string; requestID?: string };

export const panelSurface = (windowId: number): Surface => `panel ${windowId}`;
export const promptKey = (p: PlacedPrompt): string => `${p.kind} ${p.requestID ?? ''}`;

/** What our own prompt page says it is (prompt-tab.tsx, PanelPrompt.tsx). Anything else is the wallet's window. */
export const surfaceOf = (on: unknown): Surface =>
  on === 'sheet' || (typeof on === 'string' && /^panel \d+$/.test(on)) ? (on as Surface) : 'window';

/**
 * The tabs a site's calls are waiting from. A permission request names only the site, and one site can be open in a tab
 * and as an app at once, so each call is noted while it is waiting for its answer.
 */
export class AskingTabs {
  private calls = new Map<object, { site: string; asker: Asker }>();
  private last = new Map<string, Asker>();
  private requests = new WeakMap<object, Asker[]>();
  constructor(private readonly norm: (site: string) => string = (s) => s) {}

  begin(call: object, site: string, asker: Asker): void {
    const s = this.norm(site);
    this.calls.set(call, { site: s, asker });
    this.last.set(s, asker);
  }
  end(call: object): void {
    this.calls.delete(call);
  }
  /** The tab closed or went to another page: nothing waits there any more. */
  forgetTab(tabId: number): void {
    for (const [call, { asker }] of this.calls) if (asker.tabId === tabId) this.calls.delete(call);
    for (const [site, asker] of this.last) if (asker.tabId === tabId) this.last.delete(site);
  }
  /** Every tab with a call waiting, of one site or of all. */
  waiting(site?: string): Asker[] {
    const s = site === undefined ? undefined : this.norm(site);
    const tabs = new Map<number, Asker>();
    for (const c of this.calls.values()) if (s === undefined || c.site === s) tabs.set(c.asker.tabId, c.asker);
    return [...tabs.values()];
  }
  busy(on: Surface, sheetTab: number | undefined): boolean {
    return this.waiting().some((a) => (on === 'sheet' ? a.tabId === sheetTab : on === panelSurface(a.windowId)));
  }
  isWaiting(call: object): boolean {
    return this.calls.has(call);
  }
  /**
   * Who asked for this request. Worked out once, while its call is waiting, and kept with it. `request` is the waiting
   * entry itself, not its ID: the same question from the same site has the same ID every time it is asked.
   */
  askersOf(request: object | undefined, site: string | undefined): Asker[] {
    const known = request && this.requests.get(request);
    if (known) return known;
    if (!site) return [];
    const now = this.waiting(site);
    const last = this.last.get(this.norm(site));
    const askers = now.length ? now : last ? [last] : [];
    if (request) this.requests.set(request, askers);
    return askers;
  }
  /** Another tab's call waits for the same answer. */
  join(request: object, asker: Asker): void {
    this.requests.set(request, allAskers([this.requests.get(request) ?? [], [asker]]));
  }
}

/** The tabs of several requests on one sheet, each tab once. */
export const allAskers = (lists: readonly Asker[][]): Asker[] => [
  ...new Map(lists.flat().map((a) => [a.tabId, a])).values(),
];

/**
 * The open side panel a prompt belongs in, if any. `panels`: the browser windows with an open panel. Every tab that
 * asked must be in that window. With nobody known to have asked (the wallet's own pages), the panel in the window the
 * person is using, or the only one when that isn't known.
 */
export const panelFor = (
  askers: readonly Asker[],
  panels: readonly number[],
  focused: number | undefined,
): Surface | undefined => {
  const windows = askers.length
    ? [...new Set(askers.map((a) => a.windowId))]
    : focused !== undefined
      ? [focused]
      : panels;
  return windows.length === 1 && panels.includes(windows[0]) ? panelSurface(windows[0]) : undefined;
};

/** Whether the surface may show the prompt now: it was put there, or it has no place yet and belongs there. */
export const mayShow = (
  on: Surface,
  placed: Surface | undefined,
  live: (s: Surface) => boolean,
  belongs: () => Surface | undefined,
): boolean => {
  const at = placed !== undefined && live(placed) ? placed : belongs();
  return on === 'window' ? at === undefined || at === 'window' : at === on;
};
