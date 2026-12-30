import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { showWalletFor, watchAppTabs, type AppIconChrome } from './appIcon';
import type { OpenWalletDeps } from './openWalletSite';

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Windows by id, and the per-tab panel settings as Chrome keeps them. */
const browser = (types: Record<number, string>, tabs: Record<number, number[]> = {}) => {
  const options = new Map<number, { enabled: boolean; path?: string }>();
  let created = (_t: { id?: number; windowId?: number }) => undefined as void;
  let attached = (_id: number, _i: { newWindowId: number }) => undefined as void;
  const c: AppIconChrome = {
    sidePanel: {
      setOptions: async ({ tabId, ...o }) => void options.set(tabId, o),
      getOptions: async ({ tabId }) => options.get(tabId) ?? { enabled: true },
    },
    windows: {
      get: async (id) => {
        if (!types[id]) throw new Error('No window');
        return { type: types[id] };
      },
      // An old Chrome that ignores the filter: every window comes back.
      getAll: async () =>
        Object.keys(types).map((id) => ({ type: types[+id], tabs: (tabs[+id] ?? []).map((t) => ({ id: t })) })),
    },
    tabs: {
      onCreated: { addListener: (f) => void (created = f) },
      onAttached: { addListener: (f) => void (attached = f) },
    },
  };
  return {
    c,
    options,
    created: (id: number, windowId: number) => (created({ id, windowId }), tick()),
    attached: (id: number, newWindowId: number) => (attached(id, { newWindowId }), tick()),
  };
};

describe('the icon in an installed app’s window', () => {
  test('the panel is off for the tabs of app windows only: open already, and new ones', async () => {
    const b = browser({ 1: 'normal', 2: 'app', 3: 'popup' }, { 1: [10, 11], 2: [20], 3: [30] });
    await watchAppTabs(b.c, 'index.html');
    expect([...b.options]).toEqual([[20, { enabled: false }]]);
    await b.created(21, 2);
    await b.created(12, 1);
    await b.created(31, 3);
    await b.created(99, 9); // its window has gone
    expect([...b.options.keys()]).toEqual([20, 21]);
  });

  test('a tab that moves out of the app gets its panel back, and one that moves in loses it', async () => {
    const b = browser({ 1: 'normal', 2: 'app' }, { 2: [20] });
    await watchAppTabs(b.c, 'index.html');
    await b.attached(20, 1);
    expect(b.options.get(20)).toEqual({ enabled: true, path: 'index.html' });
    await b.attached(10, 2);
    expect(b.options.get(10)).toEqual({ enabled: false });
    await b.attached(11, 1); // from one ordinary window to another: not touched
    expect(b.options.has(11)).toBe(false);
  });

  test('no side panel (the phones, the web wallet): nothing is listened to or asked', async () => {
    const onCreated = { addListener: mock(() => undefined) };
    await watchAppTabs({ tabs: { onCreated }, windows: { get: async () => ({ type: 'app' }) } }, 'index.html');
    expect(onCreated.addListener).not.toHaveBeenCalled();
  });
});

describe('showing the wallet for a tab', () => {
  const deps = (app: boolean, o: { refuses?: boolean; open?: number } = {}) => {
    const order: string[] = [];
    const d: OpenWalletDeps = {
      now: () => 0,
      openSidePanel: async () => {
        order.push('panel');
        if (o.refuses ?? app) throw new Error('No active side panel for tabId');
      },
      isAppWindow: async () => app,
      findWalletWindow: async () => o.open,
      focusWindow: async (id) => order.push(`front ${id}`),
      createWalletWindow: async (beside) => {
        order.push(`window beside ${beside}`);
        return 7;
      },
    };
    return { d, order };
  };
  const tab = { id: 20, windowId: 2 };

  test('from an app: its own window beside it, or the open one to the front', async () => {
    const a = deps(true);
    expect(await showWalletFor(tab, a.d)).toBe(true);
    expect(a.order).toEqual(['panel', 'window beside 2']);
    const b = deps(true, { open: 5 });
    expect(await showWalletFor(tab, b.d)).toBe(true);
    expect(b.order).toEqual(['panel', 'front 5']);
  });

  test('from an ordinary window: the panel, asked for before anything is awaited', async () => {
    const a = deps(false);
    const shown = showWalletFor(tab, a.d);
    expect(a.order).toEqual(['panel']);
    expect(await shown).toBe(true);
  });

  test('a link with no press: an ordinary window says so (the notice), an app’s windows are limited', async () => {
    const a = deps(false, { refuses: true });
    expect(await showWalletFor(tab, a.d)).toBe(false);
    expect(a.order).toEqual(['panel']);
    const b = deps(true);
    expect(await showWalletFor(tab, b.d, () => false)).toBe(false);
    expect(b.order).toEqual(['panel']);
  });
});

describe('where it is wired', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('Chrome’s own toggle stays on for every other window', () => {
    expect(src('../../vite.brand.ts')).toContain('setPanelBehavior({ openPanelOnActionClick: true })');
    expect(src('../background.ts')).not.toContain('setPanelBehavior');
  });
  test('only with a side panel, and the links use the same way', () => {
    const b = src('../background.ts');
    expect(b).toMatch(/if \(hasSidePanel\(\)\) \{\s*void watchAppTabs\([^;]*;\s*chrome\.action\?\.onClicked/);
    expect(b.match(/void showForLink\(tabId, tab\.windowId\)/g)?.length).toBe(2);
    expect(b).not.toMatch(/sp\.open\(\{ tabId, windowId: tab\.windowId \}\)/);
  });
});
