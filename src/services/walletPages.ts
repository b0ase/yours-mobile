/**
 * The wallet's own pages that are open now: each browser window's side panel, and the wallet windows. Known by their
 * 'extension-popup' port (services/panelPrompt.ts keepPanelPort), which goes when the page does, so this is what is
 * there and not what we remember opening. `born` is when that page was loaded.
 */
export type PagePort = { postMessage: (m: unknown) => void };
export type Page = { windowId: number; panel: boolean; born: number };

/** To a page: close yourself, unless something is going on in you. It is one step there, so nothing can start between. */
export const LEAVE = 'LEAVE';
export const LEAVE_ANSWER = 'LEAVE_ANSWER';
/** 'busy': it stays. 'going': it is closing itself. 'cant': it tried and is still here, with nothing going on. */
export type Leaving = 'busy' | 'going' | 'cant';
/** A page that hasn't answered by then may be in the middle of something. It does nothing with the question later. */
export const LEAVE_WAIT_MS = 800;

export class WalletPages<P extends PagePort = PagePort> {
  private readonly pages = new Map<P, Page>();
  private readonly watchers = new Set<() => void>();
  private readonly asked = new Map<number, (a: Leaving) => void>();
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
   * Asks the page behind this port to close itself. 'busy' also when it can't be asked, doesn't answer in time, or went
   * away while we asked. `then`: what it says after 'going', if it finds it is still there.
   */
  leave(port: P, then: (a: Leaving) => void, now: () => number = Date.now): Promise<Leaving> {
    const id = ++this.lastAsk;
    return new Promise<Leaving>((done) => {
      let answered = false;
      const first = (a: Leaving) => {
        if (answered) return a === 'going' ? undefined : (this.asked.delete(id), then(a));
        answered = true;
        if (a !== 'going') this.asked.delete(id);
        done(a);
      };
      this.asked.set(id, first);
      const none = () => {
        if (answered) return;
        this.asked.delete(id);
        answered = true;
        done('busy');
      };
      try {
        port.postMessage({ action: LEAVE, id, until: now() + LEAVE_WAIT_MS });
      } catch {
        return none();
      }
      void this.until(() => !this.pages.has(port), LEAVE_WAIT_MS).then(none);
      void this.until(() => !this.pages.has(port), LEAVE_WAIT_MS * 3).then(() => this.asked.delete(id));
    });
  }
  /** A page's answer; true when the message was one. */
  answered(m: unknown): boolean {
    const { action, id, is } = (m ?? {}) as { action?: unknown; id?: unknown; is?: unknown };
    if (action !== LEAVE_ANSWER) return false;
    if (typeof id === 'number') this.asked.get(id)?.(is === 'going' || is === 'cant' ? is : 'busy');
    return true;
  }

  private changed() {
    for (const f of [...this.watchers]) f();
  }
}
