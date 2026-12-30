import { createActionLog, withStatus } from './actionLog';
import { drawSmall } from './thumb';
import type { ActionLog, Detail, LoggedAction, MintedItem, Reader, ReadWallet, Small, SourceId } from './types';
import { detailKey } from './words';

/**
 * What the bVaultX page shows, for one account at a time. Everything lives in this object while the page is open:
 * nothing is written to storage, logged or sent. clear() empties it, and snapshot(account) answers only for the
 * account it was loaded for, so another account's rows can't be drawn, not even once.
 */
export type Snapshot = {
  /** loading: nothing to show yet · ready: some or all of it is here · wrong: the wallet isn't on this account yet. */
  phase: 'loading' | 'ready' | 'wrong';
  /** Newest first. */
  items: MintedItem[];
  /** Sources that couldn't be read. */
  failed: { id: SourceId; label: string }[];
  /** Sources still being read. */
  waiting: boolean;
  details: ReadonlyMap<string, Detail>;
  /** Small pictures for rows that are, or just were, on screen. Null: there is none to show. */
  thumbs: ReadonlyMap<string, ImageBitmap | null>;
};
export const EMPTY: Snapshot = {
  phase: 'loading',
  items: [],
  failed: [],
  waiting: true,
  details: new Map(),
  thumbs: new Map(),
};

/** Rows are held back this long so the sources arrive as one list, not one after another under the finger. */
export const SETTLE_MS = 500;
/** Rows opened at the same time. Only rows on screen are ever asked for. */
const AT_ONCE = 4;
/** Small pictures kept while the page is open (about 60 KB each), so a short scroll back doesn't draw them again. */
export const KEEP_THUMBS = 60;

export const newestFirst = (items: MintedItem[]) =>
  [...items].sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

/** Names only: an error's own words could carry something private. */
const note = (id: SourceId, e: unknown) =>
  console.warn(`[minted] ${id} couldn't be read (${e instanceof Error ? e.name : typeof e})`);

export class MintedStore {
  private account = '';
  private snap = EMPTY;
  private run = 0;
  private log: ActionLog | undefined;
  private wallet: ReadWallet | undefined;
  private queue: MintedItem[] = [];
  private busy = new Set<string>();
  private pictures: MintedItem[] = [];
  private drawing = false;
  /** Read along with a name, waiting to be drawn. Only for rows still on screen. */
  private read = new Map<string, Small | null>();
  private listeners = new Set<() => void>();

  constructor(
    private readers: readonly Reader[],
    /** True when the wallet is on this account. Right after a switch it can still be on the one before. */
    private isAccount: (account: string) => Promise<boolean>,
    private settleMs = SETTLE_MS,
    private draw: (s: Small) => Promise<ImageBitmap | null> = drawSmall,
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  snapshot = (account: string): Snapshot => (account && account === this.account ? this.snap : EMPTY);

  private set(patch: Partial<Snapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((l) => l());
  }

  /** Forgets everything: a lock, another account, leaving the page. */
  clear() {
    this.run++;
    this.account = '';
    this.wallet = undefined;
    this.log = undefined;
    this.queue = [];
    this.busy.clear();
    this.pictures = [];
    this.read.clear();
    const drawn = this.snap.thumbs;
    this.snap = EMPTY;
    this.listeners.forEach((l) => l());
    for (const t of drawn.values()) t?.close();
  }

  /** Reads every source. Called again for the same account it refreshes in place: names already opened stay. */
  async load(wallet: ReadWallet, account: string): Promise<void> {
    if (account !== this.account) this.clear();
    if (!account) return;
    const run = ++this.run;
    const live = () => run === this.run;
    const again = this.account === account && this.snap.phase === 'ready';
    this.account = account;
    this.wallet = wallet;
    const log = createActionLog(wallet);
    this.log = log;
    if (!(await this.isAccount(account).catch(() => false))) {
      if (live()) this.set({ ...EMPTY, phase: 'wrong', waiting: false });
      return;
    }
    if (!live()) return;
    const got = new Map<SourceId, MintedItem[]>();
    const failed: Snapshot['failed'] = [];
    let known: Map<string, LoggedAction> | null = null;
    const publish = (waiting: boolean) =>
      this.set({
        phase: 'ready',
        items: newestFirst(withStatus([...got.values()].flat(), known)),
        failed: [...failed],
        waiting,
      });
    let early = false;
    // A refresh keeps the list that is there until the new one is complete.
    const timer = again
      ? undefined
      : setTimeout(() => {
          early = true;
          if (live() && got.size) publish(true);
        }, this.settleMs);
    await Promise.all(
      this.readers.map(async (r) => {
        try {
          const items = await r.list(wallet, log);
          got.set(r.id, items);
        } catch (e) {
          note(r.id, e);
          failed.push({ id: r.id, label: r.label });
        }
        if (early && live()) publish(true);
      }),
    );
    if ([...got.values()].some((g) => g.length)) known = await log.all().catch(() => null);
    clearTimeout(timer);
    // The account is asked again at the end: rows are only shown if the wallet was on it the whole time.
    const same = await this.isAccount(account).catch(() => false);
    if (!live()) return;
    if (same) publish(false);
    else this.set({ ...EMPTY, phase: 'wrong', waiting: false });
    this.pump();
  }

  /** The rows on screen now. Anything asked for before and no longer on screen is dropped from the queue. */
  want(items: MintedItem[]) {
    this.queue = items.filter((i) => !this.snap.details.has(detailKey(i)) && !this.busy.has(detailKey(i)));
    this.pictures = items.filter((i) => i.kind === 'picture' || i.kind === 'video');
    const onScreen = new Set(this.pictures.map((i) => i.key));
    for (const k of this.read.keys()) if (!onScreen.has(k)) this.read.delete(k);
    this.pump();
  }

  private pump() {
    while (this.busy.size < AT_ONCE && this.queue.length) void this.open(this.queue.shift()!);
    // Pictures wait for the list and for every name on screen, and are drawn one at a time.
    if (!this.drawing && !this.busy.size && !this.snap.waiting) void this.drawNext();
  }

  private async drawNext() {
    const { wallet, log, account } = this;
    const item = this.pictures.find((i) => !this.snap.thumbs.has(i.key));
    const reader = item && this.readers.find((r) => r.id === item.source);
    if (!wallet || !log || !item) return;
    this.drawing = true;
    let t: ImageBitmap | null = null;
    try {
      // Lets a tap or a scroll in between two pictures.
      await new Promise((r) => setTimeout(r, 0));
      const read = this.read.get(item.key);
      this.read.delete(item.key);
      const more = () => reader?.small?.(wallet, item, log, this.snap.details.get(detailKey(item)));
      const small = account !== this.account ? null : read !== undefined ? read : await more();
      t = small ? await this.draw(small) : null;
    } catch {
      // The row keeps its icon.
    }
    this.drawing = false;
    if (account !== this.account || wallet !== this.wallet) {
      t?.close();
      return this.pump();
    }
    const thumbs = new Map(this.snap.thumbs).set(item.key, t);
    const onScreen = new Set(this.pictures.map((p) => p.key));
    const drawn = [...thumbs].filter(([, v]) => v);
    const gone = drawn.filter(([k]) => !onScreen.has(k)).slice(0, Math.max(0, drawn.length - KEEP_THUMBS));
    for (const [k] of gone) thumbs.delete(k);
    this.set({ thumbs });
    for (const [, v] of gone) v?.close();
    this.pump();
  }

  private async open(item: MintedItem) {
    const { wallet, log, account } = this;
    const reader = this.readers.find((r) => r.id === item.source);
    if (!wallet || !log || !reader) return;
    const key = detailKey(item);
    this.busy.add(key);
    let d: Awaited<ReturnType<NonNullable<Reader['detail']>>> = {};
    try {
      d = (await reader.detail?.(wallet, item, log)) ?? {};
    } catch (e) {
      note(item.source, e);
    }
    if (account !== this.account || wallet !== this.wallet) return;
    this.busy.delete(key);
    const { small, ...detail } = d;
    if (small !== undefined && this.pictures.some((p) => p.key === item.key)) this.read.set(item.key, small);
    this.set({ details: new Map(this.snap.details).set(key, detail) });
    this.pump();
  }
}
