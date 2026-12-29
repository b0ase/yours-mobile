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
 * a new one. `at`: the same of whatever asked, a frame too.
 */
export type Asker = { tabId: number; windowId: number; app?: boolean; page?: string; doc?: string; at?: string };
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
  /** Which askers have gone: a tab up to a moment, and pages by Chrome's id. A request keeps naming them otherwise. */
  private asked = 0;
  private readonly order = new WeakMap<Asker, number>();
  private readonly goneTabs = new Map<number, number>();
  private readonly gonePages = new Set<string>();
  constructor(private readonly norm: (site: string) => string = (s) => s) {}

  begin(call: object, site: string, asker: Asker): void {
    const s = this.norm(site);
    this.order.set(asker, ++this.asked);
    this.calls.set(call, { site: s, asker });
    this.last.set(s, asker);
    this.pages.set(asker.tabId, asker.page ?? '');
  }
  end(call: object): void {
    this.calls.delete(call);
    this.gone.delete(call);
  }
  private hasGone(a: Asker): boolean {
    const at = this.order.get(a);
    return (
      (at !== undefined && at <= (this.goneTabs.get(a.tabId) ?? 0)) ||
      [a.doc, a.at].some((d) => d !== undefined && this.gonePages.has(d))
    );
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
  /** Does a call wait here from a page this tab showed before the one that asks now (`doc`)? */
  loadedAgain(tabId: number, doc: string): boolean {
    return [...this.calls.values()].some(({ asker }) => asker.tabId === tabId && wentBefore(asker, doc));
  }
  /** The tab shows a newer page of the same site (`now`): what an older one asked has nobody left. */
  forgetOlder(tabId: number, now: string): void {
    for (const [call, { site, asker }] of this.calls) {
      if (asker.tabId !== tabId || !wentBefore(asker, now)) continue;
      if (asker.doc) this.gonePages.add(asker.doc);
      this.calls.delete(call);
      this.gone.set(call, site);
    }
  }
  /**
   * The tab's page loaded again: what the old page asked has nobody left. `doc`: the old page (Asker.doc). A call from a
   * frame names no page, and goes with it.
   */
  forgetPage(tabId: number, doc: string | undefined): void {
    if (doc) this.gonePages.add(doc);
    for (const [call, { site, asker }] of this.calls) {
      if (asker.tabId !== tabId || (asker.doc !== undefined && asker.doc !== doc)) continue;
      this.calls.delete(call);
      this.gone.set(call, site);
    }
  }
  /** That very page or frame has gone (Asker.at). */
  forgetDocument(at: string): void {
    this.gonePages.add(at);
    for (const [call, { site, asker }] of this.calls) {
      if (asker.at !== at) continue;
      this.calls.delete(call);
      this.gone.set(call, site);
    }
  }
  /** The tab closed or went to another site: nothing waits there any more. */
  forgetTab(tabId: number): void {
    this.goneTabs.set(tabId, this.asked);
    this.pages.delete(tabId);
    for (const [call, { site, asker }] of this.calls) {
      if (asker.tabId !== tabId) continue;
      this.calls.delete(call);
      this.gone.set(call, site);
    }
    for (const [site, asker] of this.last) if (asker.tabId === tabId) this.last.delete(site);
  }
  /** Every tab with a call waiting, of one site or of all. */
  waiting(site?: string, by: (call: object) => boolean = () => true): Asker[] {
    const s = site === undefined ? undefined : this.norm(site);
    const tabs = new Map<number, Asker>();
    for (const [call, c] of this.calls)
      if ((s === undefined || c.site === s) && by(call)) tabs.set(c.asker.tabId, c.asker);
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
   * entry itself, not its ID: the same question from the same site has the same ID every time it is asked. A page that
   * has gone since is no longer one of them.
   */
  askersOf(request: object | undefined, site: string | undefined, by?: (call: object) => boolean): Asker[] {
    const known = request && this.requests.get(request);
    if (known) return known.filter((a) => !this.hasGone(a));
    if (!site) return [];
    const now = this.whoCanAsk(site, by);
    const last = this.last.get(this.norm(site));
    const askers = now.length ? now : last ? [last] : [];
    if (request) this.requests.set(request, askers);
    return askers;
  }
  /** The tabs with a call waiting that can have asked: a payment only comes from a call that pays (lineCalls.ts). */
  whoCanAsk(site: string, by?: (call: object) => boolean): Asker[] {
    const could = by ? this.waiting(site, by) : [];
    return could.length ? could : this.waiting(site);
  }
  /**
   * Is this tab's call the very question one of these tabs asks? Then the wallet answers both with one sheet. Something
   * with a lasting effect (`exact`) is the same only with the same details.
   */
  sameQuestion(call: object, askers: readonly Asker[], exact: boolean): boolean {
    const mine = this.calls.get(call);
    const tabs = new Set(askers.map((a) => a.tabId));
    return (
      !!mine &&
      [...this.calls].some(
        ([c, { site, asker }]) =>
          c !== call && site === mine.site && tabs.has(asker.tabId) && question(c, exact) === question(call, exact),
      )
    );
  }
  /** This request was made by that very call. */
  askedBy(request: object, call: object): void {
    const c = this.calls.get(call);
    if (c) this.requests.set(request, [c.asker]);
  }
  /** Another tab's call waits for the same answer. */
  join(request: object, asker: Asker): void {
    this.requests.set(request, allAskers([this.requests.get(request) ?? [], [asker]]));
  }
}

/** What a call asks. Compared only between calls of one site. */
const question = (call: object, exact: boolean): string => {
  const { action, params } = call as { action?: unknown; params?: unknown };
  return `${String(action)} ${exact ? JSON.stringify(params) : ''}`;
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

/** Asked by a page that is no longer the one in its tab (`now`). A frame's call names no page: unknown is no. */
const wentBefore = (a: Asker, now: string | undefined): boolean => !!now && !!a.doc && a.doc !== now;

/**
 * Does this request end with a tab's page? `went.left`: it closed, or shows another site. Otherwise the same site has
 * loaded again; `went.now` is its new page when that one has asked something, and then we know who the old one was.
 * `went.at`: only that page or frame, and the sheet over it is another matter.
 *
 *  - What the sheet over that page shows: always.
 *  - Something with a lasting effect (`lasting`: a payment, a signature, a swap…): whenever that page may have asked it.
 *    It is never handed to another tab.
 *  - A plain permission question: when only that page asked it. Another tab that waits for the same answer keeps it.
 *
 * Wherever it is shown, also when the person is looking at it: nobody is left to hear the answer.
 *
 * A call from another page that ends with it is asked again from the start (background.ts `askAgain`), so it gets a sheet
 * of its own. That is why ending one too many is safe here, and moving one never is.
 *
 * Asked before anything about the tab is forgotten, and by where each prompt was put, not by where it may show now: by
 * then the page is no longer there, and nothing would match.
 */
export const endsWithPage = (
  tabId: number,
  went: { left: boolean; now?: string; at?: string },
  p: { placed: Surface | undefined; lasting: boolean; askers: readonly Asker[] },
  sheetTab: number | undefined,
): boolean => {
  if (p.placed === 'sheet' && sheetTab === tabId && !went.at) return true;
  const gone = (a: Asker) =>
    a.tabId === tabId && (went.left || wentBefore(a, went.now) || (!!went.at && a.at === went.at));
  return p.lasting ? p.askers.some(gone) : p.askers.length > 0 && p.askers.every(gone);
};
