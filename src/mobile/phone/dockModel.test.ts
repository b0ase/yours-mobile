import { describe, expect, test } from 'bun:test';
import {
  addable,
  addToDock,
  cleanDock,
  DEFAULT_DOCK,
  defaultDock,
  DOCK_MAX,
  isDefaultDock,
  resetDock,
  OLD_DEFAULT_DOCK,
  moveInDock,
  normaliseDock,
  removeFromDock,
  savedDockFrom,
  serialiseDock,
  shownDockFor,
  splitDock,
  swapGatedSlots,
  type DockItem,
} from './dockModel';
import { stripFor } from './screens';

const app = (n: number): DockItem => ({ kind: 'app', url: `https://app${n}.example`, name: `App ${n}` });

describe('phone dock model', () => {
  test('default: Wallet · Exchange · (b) · Feed · Chat, Wallet leftmost (the safeguard: Send/Receive is on Wallet)', () => {
    expect(normaliseDock(null, false)).toEqual(defaultDock(false));
    expect(DEFAULT_DOCK[0]).toEqual({ kind: 'screen', id: 'wallet' });
    const { left, right } = splitDock(defaultDock(false));
    expect(left).toEqual([
      { kind: 'screen', id: 'wallet' },
      { kind: 'screen', id: 'exchange' },
    ]);
    expect(right).toEqual([
      { kind: 'screen', id: 'feed' },
      { kind: 'screen', id: 'chat' },
    ]);
  });

  test('store default (one app, 9 Dec 2026): Wallet · Exchange · (b) · Feed · Chat, the same as bWalletX', () => {
    const d = normaliseDock(null, true);
    expect(d).toEqual([
      { kind: 'screen', id: 'wallet' },
      { kind: 'screen', id: 'exchange' },
      { kind: 'screen', id: 'feed' },
      { kind: 'screen', id: 'chat' },
    ]);
    expect(d).toEqual(normaliseDock(null, false));
  });

  test('migration: a saved dock equal to the old default becomes the new default', () => {
    const saved = serialiseDock([...OLD_DEFAULT_DOCK]);
    expect(normaliseDock(saved, false)).toEqual(defaultDock(false));
    expect(normaliseDock(saved, true)).toEqual(defaultDock(true));
  });

  test('migration: a customised dock is never touched', () => {
    const reordered = [OLD_DEFAULT_DOCK[1], OLD_DEFAULT_DOCK[0], OLD_DEFAULT_DOCK[2], OLD_DEFAULT_DOCK[3]];
    expect(normaliseDock(serialiseDock(reordered), false)).toEqual(reordered);
    const plusApp = [...OLD_DEFAULT_DOCK, app(1)];
    expect(normaliseDock(serialiseDock(plusApp), false)).toEqual(plusApp);
    const fewer = OLD_DEFAULT_DOCK.slice(0, 3);
    expect(normaliseDock(serialiseDock(fewer), false)).toEqual(fewer);
  });

  test('corrupt or wrong-version JSON falls back to the default', () => {
    expect(normaliseDock('{nope', false)).toEqual([...DEFAULT_DOCK]);
    expect(normaliseDock('{"v":2,"items":[]}', false)).toEqual([...DEFAULT_DOCK]);
    expect(normaliseDock('null', false)).toEqual([...DEFAULT_DOCK]);
  });

  test('an empty saved dock stays empty', () => {
    expect(normaliseDock(serialiseDock([]), false)).toEqual([]);
  });

  test('round-trips through storage', () => {
    const items: DockItem[] = [{ kind: 'screen', id: 'games' }, app(1)];
    expect(normaliseDock(serialiseDock(items), false)).toEqual(items);
  });

  test('unknown and duplicate items are dropped', () => {
    const raw = [
      { kind: 'screen', id: 'wallet' },
      { kind: 'screen', id: 'wallet' },
      { kind: 'screen', id: 'agent' },
      { kind: 'action', id: 'scan' },
      { kind: 'app', url: 'javascript:alert(1)', name: 'x' },
      app(1),
      app(1),
      42,
      null,
    ];
    expect(cleanDock(raw, false)).toEqual([{ kind: 'screen', id: 'wallet' }, app(1)]);
  });

  test('cap: four slots (plus the fixed b); the 5th is refused', () => {
    const many = Array.from({ length: 20 }, (_, i) => app(i));
    // An old saved dock (up to 12) is kept, never trimmed to 4.
    expect(cleanDock(many, false)).toHaveLength(12);
    const full = many.slice(0, DOCK_MAX);
    const r = addToDock(full, app(99), false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('full');
    expect(r.items).toHaveLength(DOCK_MAX);
  });

  test('add, remove, move', () => {
    let items = removeFromDock(defaultDock(false), { kind: 'screen', id: 'chat' });
    const a = addToDock(items, { kind: 'screen', id: 'games' }, false);
    expect(a.ok).toBe(true);
    items = a.items;
    expect(items.at(-1)).toEqual({ kind: 'screen', id: 'games' });
    expect(addToDock(items, { kind: 'screen', id: 'games' }, false).ok).toBe(false);
    items = moveInDock(items, items.length - 1, 0);
    expect(items[0]).toEqual({ kind: 'screen', id: 'games' });
    for (const i of [...items]) items = removeFromDock(items, i);
    expect(items).toEqual([]);
  });

  test('a full default dock refuses a fifth item', () => {
    const r = addToDock(defaultDock(false), { kind: 'screen', id: 'games' }, false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('full');
  });

  test('store build: Exchange stays in a saved dock and can be added (one app); Games is swapped and blocked', () => {
    const saved = serialiseDock([
      { kind: 'screen', id: 'exchange' },
      { kind: 'screen', id: 'wallet' },
    ]);
    expect(normaliseDock(saved, true)).toEqual([
      { kind: 'screen', id: 'exchange' },
      { kind: 'screen', id: 'wallet' },
    ]);
    expect(addToDock([], { kind: 'screen', id: 'exchange' }, true).ok).toBe(true);
    const games = serialiseDock([
      { kind: 'screen', id: 'games' },
      { kind: 'screen', id: 'wallet' },
    ]);
    expect(normaliseDock(games, true)).not.toContainEqual({ kind: 'screen', id: 'games' });
    expect(normaliseDock(games, true)).toHaveLength(2);
    const r = addToDock([], { kind: 'screen', id: 'games' }, true);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('blocked');
  });

  test('add sheet offers only what is not in the dock, from the build strip', () => {
    const choices = addable(defaultDock(true), stripFor(true, false));
    expect(choices).not.toContainEqual({ kind: 'screen', id: 'wallet' });
    expect(choices).not.toContainEqual({ kind: 'screen', id: 'exchange' });
    // A store build has no Games screen (storeBuild.ts GAMES_ENABLED); bWalletX offers it.
    expect(choices).not.toContainEqual({ kind: 'screen', id: 'games' });
    expect(choices).toContainEqual({ kind: 'screen', id: 'people' });
    expect(addable(defaultDock(false), stripFor(false, true))).toContainEqual({ kind: 'screen', id: 'games' });
    expect(addable([], stripFor(false, true))).toContainEqual({ kind: 'action', id: 'sendReceive' });
  });

  test('reset: an emptied dock comes back as the default; isDefaultDock says when there is nothing to reset', () => {
    let items = defaultDock(false);
    for (const i of defaultDock(false)) items = removeFromDock(items, i);
    expect(items).toEqual([]);
    expect(isDefaultDock(items, false)).toBe(false);
    expect(resetDock(false)).toEqual(defaultDock(false));
    expect(isDefaultDock(resetDock(false), false)).toBe(true);
    expect(isDefaultDock(moveInDock(defaultDock(false), 0, 1), false)).toBe(false);
    expect(resetDock(true)).toEqual(defaultDock(true));
    expect(isDefaultDock(resetDock(true), true)).toBe(true);
  });

  describe('always five slots: four tiles around the b (owner rule)', () => {
    const exchange: DockItem = { kind: 'screen', id: 'exchange' };
    const apps: DockItem = { kind: 'screen', id: 'apps' };
    const people: DockItem = { kind: 'screen', id: 'people' };

    test('default, store and UK docks all hold four tiles', () => {
      expect(defaultDock(false)).toHaveLength(DOCK_MAX);
      expect(normaliseDock(null, true)).toHaveLength(DOCK_MAX);
      expect(shownDockFor(defaultDock(false), true, false)).toHaveLength(DOCK_MAX);
      expect(shownDockFor(defaultDock(false), false, false)).toHaveLength(DOCK_MAX);
      expect(shownDockFor(defaultDock(true), false, true)).toHaveLength(DOCK_MAX);
    });

    // The UK has the Exchange tab again (UK shape inside; PhoneShell passes useExchangeTab), so marketOk is false only
    // for a build without the Market page. The model still swaps, never drops.
    test('no Exchange tab: Apps takes the Exchange slot, in place', () => {
      expect(shownDockFor(defaultDock(false), false, false)).toEqual([
        { kind: 'screen', id: 'wallet' },
        apps,
        { kind: 'screen', id: 'feed' },
        { kind: 'screen', id: 'chat' },
      ]);
      expect(splitDock(shownDockFor(defaultDock(false), false, false)).left).toEqual([
        { kind: 'screen', id: 'wallet' },
        apps,
      ]);
      // Allowed: the saved dock as it is.
      expect(shownDockFor(defaultDock(false), true, false)).toEqual(defaultDock(false));
    });

    test('UK: a dock that already has Apps gets the next stand-in instead, never a duplicate', () => {
      const saved: DockItem[] = [exchange, { kind: 'screen', id: 'wallet' }, apps, { kind: 'screen', id: 'chat' }];
      const shown = shownDockFor(saved, false, false);
      expect(shown).toEqual([people, { kind: 'screen', id: 'wallet' }, apps, { kind: 'screen', id: 'chat' }]);
      expect(new Set(shown.map((i) => JSON.stringify(i))).size).toBe(shown.length);
    });

    test('UK: rearranging the shown dock saves Exchange back in its slot, not the stand-in', () => {
      const saved = defaultDock(false);
      const shown = shownDockFor(saved, false, false);
      const moved = moveInDock(shown, 1, 3);
      expect(savedDockFrom(moved, saved, false, false)).toEqual([
        { kind: 'screen', id: 'wallet' },
        { kind: 'screen', id: 'feed' },
        { kind: 'screen', id: 'chat' },
        exchange,
      ]);
      // Allowed visitor: edits are saved as made.
      expect(savedDockFrom(moveInDock(saved, 1, 3), saved, true, false)).toEqual(moveInDock(saved, 1, 3));
    });

    test('a store build cannot get Games as a stand-in, and allowed items are untouched', () => {
      const all = (i: DockItem) => !(i.kind === 'screen' && (i.id === 'exchange' || i.id === 'games'));
      const items: DockItem[] = [exchange, apps, people, { kind: 'screen', id: 'home' }];
      expect(swapGatedSlots(items, all)).toEqual([
        { kind: 'screen', id: 'feed' },
        apps,
        people,
        { kind: 'screen', id: 'home' },
      ]);
      expect(swapGatedSlots(defaultDock(false), () => true)).toEqual(defaultDock(false));
    });

    test('the shell shows the swapped dock and saves edits through savedDockFrom', async () => {
      const src = await Bun.file(new URL('./PhoneShell.tsx', import.meta.url)).text();
      expect(src).toContain('shownDockFor(dock, marketOk)');
      expect(src).toContain('setDock(savedDockFrom(next, dock, marketOk))');
      expect(src).not.toMatch(/dock\.filter\(\(i\) => !\(i\.kind === 'screen' && i\.id === 'exchange'\)\)/);
    });
  });
});
