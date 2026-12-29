import { createActionLog, withStatus } from './actionLog';
import type { ActionLog, Detail, LoggedAction, MintedItem, Reader, ReadWallet, SourceId } from './types';

/**
 * What the Minted page shows, for one account at a time. Everything lives in this object while the page is open:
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
};
export const EMPTY: Snapshot = { phase: 'loading', items: [], failed: [], waiting: true, details: new Map() };

/** Rows are held back this long so the sources arrive as one list, not one after another under the finger. */
export const SETTLE_MS = 500;
/** Rows opened at the same time. Only rows on screen are ever asked for. */
const AT_ONCE = 4;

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
  private listeners = new Set<() => void>();

  constructor(
    private readers: readonly Reader[],
    /** True when the wallet is on this account. Right after a switch it can still be on the one before. */
    private isAccount: (account: string) => Promise<boolean>,
    private settleMs = SETTLE_MS,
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
    this.snap = EMPTY;
    this.listeners.forEach((l) => l());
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
  }

  /** The rows on screen now. Anything asked for before and no longer on screen is dropped from the queue. */
  want(items: MintedItem[]) {
    this.queue = items.filter((i) => !this.snap.details.has(detailKey(i)) && !this.busy.has(detailKey(i)));
    this.pump();
  }

  private pump() {
    while (this.busy.size < AT_ONCE && this.queue.length) void this.open(this.queue.shift()!);
  }

  private async open(item: MintedItem) {
    const { wallet, log, account } = this;
    const reader = this.readers.find((r) => r.id === item.source);
    if (!wallet || !log || !reader) return;
    const key = detailKey(item);
    this.busy.add(key);
    let d: Detail = {};
    try {
      d = (await reader.detail?.(wallet, item, log)) ?? {};
    } catch (e) {
      note(item.source, e);
    }
    if (account !== this.account || wallet !== this.wallet) return;
    this.busy.delete(key);
    this.set({ details: new Map(this.snap.details).set(key, d) });
    this.pump();
  }
}

/** A new version of a document is a new thing to read. */
export const detailKey = (i: MintedItem) => `${i.key}@${i.txid}`;
