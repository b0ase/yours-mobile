/**
 * The wallet's own pages that are open now: each browser window's side panel, and the wallet windows. Known by their
 * 'extension-popup' port (services/panelPrompt.ts keepPanelPort), which goes when the page does, so this is what is
 * there and not what we remember opening. `born` is when that page was loaded.
 */
export type PagePort = { postMessage: (m: unknown) => void };
export type Page = { windowId: number; panel: boolean; born: number };

export const ARE_YOU_BUSY = 'ARE_YOU_BUSY';
export const BUSY_ANSWER = 'BUSY_ANSWER';
export const CLOSE_YOURSELF = 'CLOSE_YOURSELF';
/** A page that doesn't answer in this time may be in the middle of something: it counts as busy. */
export const BUSY_WAIT_MS = 800;

export class WalletPages<P extends PagePort = PagePort> {
  private readonly pages = new Map<P, Page>();
  private readonly watchers = new Set<() => void>();
  private readonly asked = new Map<number, (busy: boolean) => void>();
  private lastAsk = 0;
  /** A page has said it is there. */
  onAdd?: (page: Page) => void;

  add(port: P, page: Page) {
    this.pages.set(port, page);
    this.onAdd?.(page);
    this.changed();
  }
  remove(port: P) {
    if (this.pages.delete(port)) this.changed();
  }
  in(windowId: number, panel: boolean): [P, Page][] {
    return [...this.pages].filter(([, p]) => p.windowId === windowId && p.panel === panel);
  }
  panels(): Page[] {
    return [...this.pages.values()].filter((p) => p.panel);
  }

  /** True once `test` holds; false when it still doesn't after `ms`. */
  until(test: () => boolean, ms: number): Promise<boolean> {
    if (test()) return Promise.resolve(true);
    return new Promise((done) => {
      const end = (r: boolean) => {
        clearTimeout(timer);
        this.watchers.delete(look);
        done(r);
      };
      const look = () => void (test() && end(true));
      const timer = setTimeout(() => end(false), ms);
      this.watchers.add(look);
    });
  }

  /**
   * May any of these be in the middle of a payment, an approval or a call? False only when there is a page and every one
   * answered that it isn't. No page, no answer, or a page that went away while we asked: it may be.
   */
  async busy(ports: P[]): Promise<boolean> {
    if (!ports.length) return true;
    const each = ports.map(async (port) => {
      const id = ++this.lastAsk;
      const answer = new Promise<boolean>((done) => this.asked.set(id, done));
      try {
        port.postMessage({ action: ARE_YOU_BUSY, id });
      } catch {
        this.asked.delete(id);
        return true;
      }
      const none = this.until(() => !this.pages.has(port), BUSY_WAIT_MS).then(() => true);
      return Promise.race([answer, none]).finally(() => this.asked.delete(id));
    });
    return (await Promise.all(each)).some(Boolean);
  }
  /** A page's answer; true when the message was one. */
  answered(m: unknown): boolean {
    const { action, id, busy } = (m ?? {}) as { action?: unknown; id?: unknown; busy?: unknown };
    if (action !== BUSY_ANSWER) return false;
    if (typeof id === 'number') this.asked.get(id)?.(busy !== false);
    return true;
  }

  private changed() {
    for (const f of [...this.watchers]) f();
  }
}
