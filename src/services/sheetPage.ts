/**
 * Is the page under an approval sheet still there? (PR 773)
 *
 * Chrome says "loading" for a tab when its page loads again, but also when the page only changes its own address
 * (pushState, a #link) and when a frame inside it moves. Only the first takes the sheet away. So the page is asked
 * whether it still has this sheet: our content script answers for its own document, and a document that has gone, or a
 * new one, can't say yes.
 *
 * Asked again while the tab is loading: at first the old page is still there to answer.
 */
export const SHEET_THERE_ACTION = 'BWX_INPAGE_SHEET_THERE';
export const SHEET_RECHECK_MS = 400;

export type SheetPageDeps = {
  /** The sheet that is up, if any. */
  sheet: () => { tabId: number; token: string } | undefined;
  /** What the tab's top page says about it. Rejects when nothing there can answer. */
  ask: (tabId: number, token: string) => Promise<unknown>;
  loading: (tabId: number) => Promise<boolean>;
  gone: (tabId: number) => void;
  later?: (fn: () => void, ms: number) => unknown;
};

export class SheetPage {
  private checking: string | undefined;
  private again = false;
  constructor(private readonly deps: SheetPageDeps) {}

  /** The tab said something is loading, or has loaded. */
  async check(tabId: number): Promise<void> {
    const sheet = this.deps.sheet();
    if (sheet?.tabId !== tabId) return;
    const { token } = sheet;
    if (this.checking === token) {
      this.again = true; // the answer on its way may be older than this
      return;
    }
    this.checking = token;
    this.again = false;
    const there = await this.deps.ask(tabId, token).then(
      (r) => (r as { there?: unknown } | undefined)?.there === true,
      () => false,
    );
    const loading = there && (await this.deps.loading(tabId).catch(() => false));
    if (this.checking === token) this.checking = undefined;
    if (this.deps.sheet()?.token !== token) return;
    if (!there) this.deps.gone(tabId);
    else if (loading || this.again) (this.deps.later ?? setTimeout)(() => void this.check(tabId), SHEET_RECHECK_MS);
  }
}
