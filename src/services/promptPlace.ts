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
/**
 * `page`: the origin of the tab's own page when it asked, from Chrome. A tab can go to another site and keep its id.
 * `doc`: Chrome's id for that very page, when the page itself asked (not a frame in it). A page that loads again has
 * a new one.
 */
export type Asker = { tabId: number; windowId: number; app?: boolean; page?: string; doc?: string };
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
  private pages = new Map<number, string>();
  /** Calls still running whose page has gone: nobody can hear their answer. */
  private gone = new Map<object, string>();
  constructor(private readonly norm: (site: string) => string = (s) => s) {}

  begin(call: object, site: string, asker: Asker): void {
    const s = this.norm(site);
    this.calls.set(call, { site: s, asker });
    this.last.set(s, asker);
    this.pages.set(asker.tabId, asker.page ?? '');
  }
  end(call: object): void {
    this.calls.delete(call);
    this.gone.delete(call);
  }
  /** Is this tab's page, now loading, another site's than the one that asked, or one Chrome can't name? */
  leaves(tabId: number, page: string | undefined): boolean {
    const was = this.pages.get(tabId);
    return was !== undefined && (!page || page !== was);
  }
  /** The tab's page is loading: another site's, or one Chrome can't name, forgets who asked from there. */
  navigated(tabId: number, page: string | undefined): void {
    if (this.leaves(tabId, page)) this.forgetTab(tabId);
  }
  /** Did a page that has gone ask for this site's prompts, and nobody else who is still there? */
  askedByGonePage(site: string | undefined): boolean {
    if (!site) return false;
    const s = this.norm(site);
    return !this.waiting(site).length && [...this.gone.values()].includes(s);
  }
  /** Is the page that asked still the one in its tab? Unknown is no. */
  stillThere(asker: Asker): boolean {
    return !!asker.page && this.pages.get(asker.tabId) === asker.page;
  }
  /** The tab closed or went to another site: nothing waits there any more. */
  forgetTab(tabId: number): void {
    this.pages.delete(tabId);
    for (const [call, { site, asker }] of this.calls) {
      if (asker.tabId !== tabId) continue;
      this.calls.delete(call);
      this.gone.set(call, site);
    }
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
  /**
   * The other tabs of this site whose call asks what a call from this tab asks. The wallet answers both with one sheet,
   * so that sheet is theirs too when this tab goes. A payment is the same only with the same details; anything else is
   * one question for the site and the kind of call, whatever its data.
   */
  askingTheSame(tabId: number, site: string | undefined): Asker[] {
    if (!site) return [];
    const s = this.norm(site);
    const mine = new Set<string>();
    const others: [string, Asker][] = [];
    for (const [call, c] of this.calls) {
      if (c.site !== s) continue;
      if (c.asker.tabId === tabId) mine.add(question(call));
      else others.push([question(call), c.asker]);
    }
    return allAskers([others.filter(([q]) => mine.has(q)).map(([, a]) => a)]);
  }
  /** Who waits for this request from now on (its page went, and these still ask the same). */
  hand(request: object, askers: Asker[]): void {
    this.requests.set(request, askers);
  }
  /** Another tab's call waits for the same answer. */
  join(request: object, asker: Asker): void {
    this.requests.set(request, allAskers([this.requests.get(request) ?? [], [asker]]));
  }
}

/** What a call asks. Compared only between calls of one site. */
const question = (call: object): string => {
  const { action, params } = call as { action?: unknown; params?: unknown };
  const pays = action === 'createAction' || action === 'signAction';
  return `${String(action)} ${pays ? JSON.stringify(params) : ''}`;
};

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

/** The origin of an address, or '' for one with none (about:blank, a file, nothing). */
export const pageOrigin = (url: string | undefined): string => {
  try {
    const { origin } = new URL(url ?? '');
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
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

/**
 * The prompts that end with a tab's page (it closed, or shows another site): the ones on the sheet over that page, and
 * the ones not shown anywhere yet that only that tab asked for. Not one the person has in front of them in the wallet's
 * window or a panel, nor one another tab also waits for. `left` false: the same site is loading again, which takes the
 * sheet with it and nothing else.
 *
 * Asked before anything about the tab is forgotten, and by where each prompt was put, not by where it may show now: by
 * then the page is no longer there, and nothing would match.
 */
export const endsWithPage = (
  tabId: number,
  left: boolean,
  p: { placed: Surface | undefined; shown: boolean; askers: readonly Asker[] },
  sheetTab: number | undefined,
): boolean => {
  if (p.placed === 'sheet' && sheetTab === tabId) return true;
  return left && !p.shown && p.askers.length > 0 && p.askers.every((a) => a.tabId === tabId);
};
