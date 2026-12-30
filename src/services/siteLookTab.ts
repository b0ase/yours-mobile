import { originatorForOrigin } from './originKey';

/**
 * The look of a connected site whose page hasn't said anything to the wallet (RB, 30 Dec 2026: bofficex.com said
 * "Connected" and the side panel stayed gold).
 *
 * A page is announced when it calls the wallet (content.ts siteThemeConnected). One that remembers the key and shows
 * "Connected" by itself never does, and a worker Chrome has stopped forgets the ones that did. So when nothing is known
 * of the tab in front, its address is asked of Chrome. Either way its site is worn only while the wallet itself says that
 * site is connected (services/connectedSites.ts isConnectedNow), asked again each time: a page announces itself with any
 * call at all, one from a site that was never let in too (security read of PR 805). Then the page's content script is asked
 * to announce it, for the pack its page names. The page can't tell: it all happens in the extension's own world.
 */
export const SITE_LOOK_ASK_ACTION = 'BWX_SITE_LOOK_ASK';
/** What was on may stay this long while the wallet looks; then the person's own is put back until it knows. */
export const LOOK_WAIT_MS = 300;
/** The page's own word, for the pack it names, is waited for this long. It is used when it comes. */
export const ASK_WAIT_MS = 100;

export type TabSite = { origin: string; path: string; site: string };

/** The site of a tab, from Chrome's own address for it. Secure pages only. */
export const siteOfTab = (url: string | undefined): TabSite | null => {
  try {
    const u = new URL(url ?? '');
    if (u.protocol !== 'https:') return null;
    const { originator } = originatorForOrigin(u.origin);
    return originator ? { origin: u.origin, path: u.pathname, site: originator } : null;
  } catch {
    return null;
  }
};

const originOf = (url: string | undefined): string | null => {
  try {
    return new URL(url ?? '').origin;
  } catch {
    return null;
  }
};
/** The site of a page that announced itself: this computer's own http pages may, as they may use the wallet. */
const siteOfPage = (p: { origin: string; path: string | null }): TabSite | null => {
  const { originator } = originatorForOrigin(p.origin);
  return originator ? { origin: p.origin, path: p.path ?? '/', site: originator } : null;
};

export type FrontTab = { id?: number; url?: string } | undefined;
export type Look<P> = { theme: P | null; origin: string | null; path: string | null };

export type SiteLookDeps<P> = {
  front: () => Promise<FrontTab>;
  /** Somebody would see it: with no wallet page open nothing is looked up. */
  watched: () => boolean;
  connected: (site: string) => Promise<boolean>;
  ask: (tabId: number) => Promise<unknown>;
  show: (look: Look<P>) => void;
  waitMs?: number;
  askMs?: number;
};

const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<undefined>((go) => (timer = setTimeout(() => go(undefined), ms)))]).finally(() =>
    clearTimeout(timer),
  );
};

/** What the wallet's open pages wear for the tab in front. */
export class SiteLook<P> {
  private readonly tabs = new Map<number, { theme: P | null; origin: string; path: string | null }>();
  /** Asked by us: only these may answer that they were. */
  private readonly asked = new Set<number>();
  /** Signed out: not looked up until the page loads again or calls the wallet. */
  private readonly out = new Set<number>();
  private shown: Look<P> | undefined;
  private force = false;
  private turn = 0;
  /** The site the last lookup said yes to, for the account that is open. */
  private sure: string | null = null;
  constructor(private readonly d: SiteLookDeps<P>) {}

  originOf(tabId: number): string | undefined {
    return this.tabs.get(tabId)?.origin;
  }

  /** A page said so itself: it called the wallet, or (`asked`) we had asked it. */
  announced(tabId: number, look: { theme: P | null; origin: string; path: string | null }, asked: boolean): void {
    if (asked && (!this.asked.has(tabId) || this.out.has(tabId))) return;
    if (!asked) {
      this.asked.delete(tabId);
      this.out.delete(tabId);
    }
    this.tabs.set(tabId, look);
    void this.push();
  }

  /** The same site, at another address or loaded again. */
  moved(tabId: number, path: string): void {
    const t = this.tabs.get(tabId);
    if (t) this.tabs.set(tabId, { ...t, path });
    void this.push();
  }

  /** Another page, or no page. */
  left(tabId: number): void {
    this.tabs.delete(tabId);
    this.asked.delete(tabId);
    this.out.delete(tabId);
    void this.push();
  }

  /** Another account is open: nothing is sure for it yet. */
  otherAccount(): void {
    this.sure = null;
    void this.push();
  }

  signedOut(tabId: number): void {
    this.left(tabId);
    this.out.add(tabId);
  }

  /**
   * Looks at the tab in front and tells the wallet's pages, if it is news to them (`force`: a page has just opened).
   * Only the latest call may answer: one that was still looking when the person changed tab says nothing.
   */
  async push(force = false, askAgain = false): Promise<void> {
    this.force ||= force;
    const mine = ++this.turn;
    const t = await this.d.front();
    if (mine !== this.turn) return;
    const id = t?.id;
    const known = id === undefined || this.out.has(id) ? undefined : this.tabs.get(id);
    const here =
      id === undefined || this.out.has(id) || !this.d.watched() ? null : known ? siteOfPage(known) : siteOfTab(t?.url);
    if (!here) return this.tell(null);

    // Announced or not, a site is worn only while it is connected: a page announces itself with any call it makes.
    const looking = this.lookUp(id!, here, !known || askAgain);
    const quick = await within(looking, this.d.waitMs ?? LOOK_WAIT_MS);
    if (mine !== this.turn) return;
    if (quick === undefined && !(this.sure === here.origin && this.shown?.origin === here.origin)) this.tell(null);
    const yes = quick ?? (await looking);
    if (mine !== this.turn) return;
    this.sure = yes ? here.origin : null;
    if (!yes) return this.tell(null);
    // Chrome may have moved on before it told us so.
    const now = await this.d.front();
    if (mine !== this.turn || now?.id !== id || originOf(now?.url) !== here.origin) return;
    const said = this.tabs.get(id!);
    this.tell(said?.origin === here.origin ? said : { theme: null, origin: here.origin, path: here.path });
  }

  private async lookUp(id: number, here: TabSite, ask: boolean): Promise<boolean> {
    if (!(await this.d.connected(here.site).catch(() => false))) return false;
    if (ask && !this.out.has(id)) {
      this.asked.add(id);
      await within(
        this.d.ask(id).catch(() => undefined),
        this.d.askMs ?? ASK_WAIT_MS,
      );
    }
    return true;
  }

  private tell(look: Look<P> | null): void {
    const l = { theme: look?.theme ?? null, origin: look?.origin ?? null, path: look?.path ?? null };
    const s = this.shown;
    if (!this.force && s && s.theme === l.theme && s.origin === l.origin && s.path === l.path) return;
    this.force = false;
    this.shown = l;
    this.d.show(l);
  }
}
