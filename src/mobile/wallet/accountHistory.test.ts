import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  AccountSwitched,
  forKey,
  forSameAccount,
  freshHistory,
  historyAddresses,
  historyFor,
  historyReducer,
  loadHistoryInto,
  notReadyText,
  type HistoryAction,
  type HistoryState,
  type Unsent,
} from './accountHistory';
import type { LoadedHistory } from './historyCache';
import type { HistoryRow } from './txHistory';
import type { Progress } from './txHistoryFetch';

const rowsOf = (who: string) => [{ txid: `${who}1`, note: who } as HistoryRow];

/** The History screen without React: the reducer, the loader and what is drawn, for whichever account is selected. */
const screen = (cache: Record<string, LoadedHistory> = {}) => {
  let selected = 'A';
  let open = 'A';
  let switches = 0;
  let drawnFor = 'A';
  let runs = 0;
  const read = (k: string) => cache[k] ?? null;
  let held: HistoryState = freshHistory('A', read);
  const dispatch = (a: HistoryAction) => {
    held = historyReducer(held, a);
  };
  const waiting: {
    key: string;
    ok: (rows: HistoryRow[]) => void;
    fail: (e: Error) => void;
    progress: (p: Progress) => void;
    unsent: (u: Unsent) => void;
  }[] = [];
  const store = {
    getAndSetStorage: async () => undefined,
    getCurrentAccountObject: () => ({ account: { addresses: { identityAddress: selected } } }),
  };
  const load = (manual = false) => {
    const key = drawnFor;
    const run = ++runs;
    return loadHistoryInto({
      key,
      run,
      manual,
      dispatch,
      latest: () => runs === run,
      read,
      write: (k, v) => {
        cache[k] = v;
      },
      now: () => 1,
      load: (on) =>
        forSameAccount(
          { store, addresses: [key], openAccount: async () => open, changes: () => switches },
          () => new Promise<HistoryRow[]>((ok, fail) => waiting.push({ key, ok, fail, ...on })),
        ),
    });
  };
  const shown = () => historyFor(held, drawnFor, read);
  return {
    cache,
    waiting,
    load,
    shown,
    who: () => shown().data?.rows.map((r) => r.note) ?? null,
    /** The switch, made in another tab. */
    select: (k: string) => {
      selected = k;
      open = k;
      switches++;
    },
    /** This page draws again and sees it (before its effect starts the load). */
    draw: () => {
      drawnFor = selected;
    },
  };
};
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('History after the account is switched elsewhere', () => {
  test('switched while open: nothing of the old account is there to show or save, then the new rows', async () => {
    const s = screen();
    void s.load();
    s.waiting[0].ok(rowsOf('A'));
    await settle();
    expect(s.who()).toEqual(['A']);
    s.select('B');
    s.draw();
    expect(s.who()).toBeNull(); // the very first drawing, before the load has begun
    expect(notReadyText(s.shown())).toMatch(/still loading/);
    void s.load();
    expect(s.who()).toBeNull();
    s.waiting[1].ok(rowsOf('B'));
    await settle();
    expect(s.who()).toEqual(['B']);
    expect(notReadyText(s.shown())).toBe('');
    expect(Object.fromEntries(Object.entries(s.cache).map(([k, v]) => [k, v.rows[0].note]))).toEqual({
      A: 'A',
      B: 'B',
    });
  });
  test('the new account fails to load: still nothing, and it says so', async () => {
    const s = screen();
    void s.load();
    s.waiting[0].ok(rowsOf('A'));
    await settle();
    s.select('B');
    s.draw();
    void s.load();
    s.waiting[1].fail(new Error('offline'));
    await settle();
    expect(s.who()).toBeNull();
    expect(s.shown().error).toBe("Couldn't refresh history: offline");
    expect(notReadyText(s.shown())).toMatch(/didn’t load, so there is nothing to save/);
    s.select('A');
    s.draw();
    expect([s.who(), s.shown().error]).toEqual([['A'], '']); // the first account's own copy, without B's error
  });
  test('a late answer for the old account is dropped, with its progress and its banner', async () => {
    const s = screen();
    void s.load();
    s.select('B');
    s.draw();
    void s.load();
    s.waiting[0].progress({ phase: 'Old', done: 5, total: 9 });
    s.waiting[0].unsent({ count: 9, sats: 9 });
    s.waiting[0].ok(rowsOf('A'));
    await settle();
    expect([s.who(), s.shown().unsent, s.shown().progress?.phase, s.cache.A]).toEqual([
      null,
      null,
      'Starting',
      undefined,
    ]);
    s.waiting[1].ok(rowsOf('B'));
    await settle();
    expect(s.who()).toEqual(['B']);
  });
  test('switched, but this page hasn’t drawn again yet: what was read across the switch isn’t used or kept', async () => {
    const s = screen();
    void s.load();
    s.select('B');
    s.waiting[0].ok(rowsOf('A with B’s names'));
    await settle();
    expect([s.who(), s.cache.A, s.shown().error, s.shown().progress]).toEqual([
      null,
      undefined,
      "Couldn't refresh history: The wallet had another account open while this was loading. Try again.",
      null,
    ]);
  });
  test('there and back quickly: the last load decides, in whatever order the answers come', async () => {
    const s = screen();
    void s.load();
    for (const k of ['B', 'A', 'B', 'A']) {
      s.select(k);
      s.draw();
      void s.load();
    }
    expect(s.waiting.map((w) => w.key)).toEqual(['A', 'B', 'A', 'B', 'A']);
    for (const i of [3, 0, 1]) s.waiting[i].ok(rowsOf(`old ${s.waiting[i].key}`));
    s.waiting[2].fail(new Error('late'));
    await settle();
    expect([s.who(), s.shown().error]).toEqual([null, '']);
    s.waiting[4].ok(rowsOf('A'));
    await settle();
    expect(s.who()).toEqual(['A']);
    expect(Object.keys(s.cache)).toEqual(['A']);
  });
  test('a kept copy of the right account shows at once and refreshes quietly; a press on Refresh shows progress', async () => {
    const s = screen({ B: { rows: rowsOf('B kept'), at: 0 } });
    s.select('B');
    s.draw();
    expect(s.who()).toEqual(['B kept']);
    void s.load();
    s.waiting[0].progress({ phase: 'x', done: 1, total: 2 });
    expect([s.shown().progress, s.shown().refreshing, s.who()]).toEqual([null, false, ['B kept']]);
    void s.load(true);
    expect([s.shown().progress?.phase, s.shown().refreshing]).toEqual(['Starting', true]);
    s.waiting[1].fail(new Error('no'));
    await settle();
    expect([s.shown().refreshing, s.who(), notReadyText(s.shown())]).toEqual([false, ['B kept'], '']);
  });
});

describe('rows held for another account', () => {
  test('forKey and historyAddresses', () => {
    expect(forKey({ key: 'A', value: 1 }, 'A')).toBe(1);
    expect(forKey({ key: 'A', value: 1 }, 'B')).toBeNull();
    expect(forKey(null, 'A')).toBeNull();
    expect(historyAddresses({ bsvAddress: 'x', ordAddress: 'x', identityAddress: 'y' })).toEqual(['x', 'y']);
    expect(historyAddresses(undefined)).toEqual([]);
  });
  /** A page, and a wallet switched behind it: `seen` is this page's own copy of the selection, up to 5 s old. */
  const behind = () => {
    const w = { saved: 'A', seen: 'A', open: 'A', switches: 0 };
    const deps = {
      store: {
        getAndSetStorage: async () => {
          w.seen = w.saved;
        },
        getCurrentAccountObject: () => ({ account: { addresses: { identityAddress: w.seen } } }),
      },
      addresses: ['A'],
      openAccount: async () => w.open,
      changes: () => w.switches,
    };
    return { w, deps };
  };
  const refused = (p: Promise<unknown>) => p.then(() => false).catch((e: unknown) => e instanceof AccountSwitched);
  test('forSameAccount: the selection is read again after loading, not remembered', async () => {
    const { w, deps } = behind();
    expect(await forSameAccount(deps, async () => 'rows')).toBe('rows');
    expect(
      await refused(
        forSameAccount(deps, async () => {
          w.saved = 'B';
        }),
      ),
    ).toBe(true);
  });
  test('forSameAccount: saved but not opened yet, or opened but not saved: the open wallet decides', async () => {
    const { w, deps } = behind();
    w.open = 'B';
    let read = false;
    expect(
      await refused(
        forSameAccount(deps, async (same) => {
          await same();
          read = true;
        }),
      ),
    ).toBe(true);
    expect(read).toBe(false);
    w.open = 'A';
    expect(
      await refused(
        forSameAccount(deps, async () => {
          w.open = 'B';
        }),
      ),
    ).toBe(true);
  });
  test('forSameAccount: there and back between two checks is still a switch', async () => {
    const { w, deps } = behind();
    expect(
      await refused(
        forSameAccount(deps, async (same) => {
          await same();
          w.switches += 2; // B, read from, and A again before anybody asks
          await same();
        }),
      ),
    ).toBe(true);
  });
  test('every screen that loads a history checks the account, and holds the rows with its key', () => {
    const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    for (const f of [
      './HistoryScreen.tsx',
      './BCal.tsx',
      '../friends/FriendsPage.tsx',
      '../portfolio/PortfolioScreen.tsx',
    ]) {
      const s = src(f);
      const calls = s.match(/loadHistoryRows\(/g) ?? [];
      const checked = s.match(/forSameAccount\([\s\S]{0,160}?loadHistoryRows\(/g) ?? [];
      expect([f, checked.length]).toEqual([f, calls.length]);
      expect(s).toMatch(/forKey\(|historyFor\(/);
      expect(s).toMatch(/openAccount,?\s*\},\s*\(sameAccount\) =>/);
    }
    expect(src('./HistoryScreen.tsx')).toContain('historyFor(held, key, readCache)');
  });
});
