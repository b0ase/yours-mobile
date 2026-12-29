import { describe, expect, test } from 'bun:test';
import { attachOpenWallet } from '../openWalletPage';
import { OPEN_WALLET_ACTION } from './openWalletAction';
import {
  chromeOpenWalletDeps,
  OPEN_WALLET_MAX_PER_MINUTE,
  OpenWalletLimiter,
  runOpenWallet,
  type OpenWalletChrome,
} from './openWalletSite';
import { keepPanelPort, panelWindowId } from './panelPrompt';
import { pressSense } from './pressSense';
import { WalletPages } from './walletPages';
import { WalletToggle, type ToggleWalletDeps } from './walletToggle';

const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const URL_ = 'chrome-extension://abc/index.html';

/**
 * A small Chrome, told by what a real one did (Chrome 158, 29 Dec 2026): a panel's page says it is there some 30 ms
 * after it was opened; opening an open one does nothing; closed, its page is gone a third of a second later; opened
 * again meanwhile, it stays. Opening needs the press: it fails once anything was awaited.
 */
const world = (o: { close?: boolean; panel?: boolean; load?: number; slide?: number } = {}) => {
  type Port = { postMessage: (m: unknown) => void };
  type Shown = { born: number; port?: Port; sliding?: ReturnType<typeof setTimeout>; stop?: () => void };
  const pages = new WalletPages<Port>();
  const toggle = new WalletToggle(pages);
  const limiter = new OpenWalletLimiter();
  const panels = new Map<number, Shown>();
  const windows = new Map<number, { type: string; shown?: Shown }>([
    [1, { type: 'normal' }],
    [2, { type: 'normal' }],
    [8, { type: 'app' }],
    [9, { type: 'app' }],
  ]);
  const w = {
    answering: () => undefined as unknown,
    throws: false,
    waitsInWindow: false,
    busy: false,
    silent: false,
    waits: 0,
    pressing: false,
    opens: 0,
    focused: [] as number[],
    nextId: 100,
    clock: undefined as number | undefined,
  };
  const now = () => w.clock ?? performance.timeOrigin + performance.now();
  /** The wallet's page, with the real port code. */
  const load = (s: Shown, windowId: number, panel: boolean, leave: () => void) => {
    const stop = keepPanelPort(
      () => {
        const to: ((m: unknown) => void)[] = [];
        const port: Port = { postMessage: (m) => queueMicrotask(() => !w.silent && to.forEach((f) => f(m))) };
        s.port = port;
        return {
          onMessage: { addListener: (f) => void to.push(f) },
          onDisconnect: { addListener: () => undefined },
          postMessage: (m) => {
            const r = m as { action?: string; windowId?: number; born?: number };
            if (pages.answered(m) || r.windowId === undefined) return;
            pages.add(port, { windowId: r.windowId, panel, born: r.born ?? 0 });
          },
          disconnect: () => pages.remove(port),
        };
      },
      () => undefined,
      undefined,
      undefined,
      async () => windowId,
      {
        busy: () => {
          if (w.throws) throw new Error('page trouble');
          w.answering();
          return w.busy;
        },
        close: leave,
        born: s.born,
      },
    );
    s.stop = stop;
  };
  const showPanel = (id: number) => {
    const s: Shown = { born: now() };
    panels.set(id, s);
    setTimeout(() => panels.get(id) === s && load(s, id, true, () => slideOut(id)), o.load ?? 30);
  };
  const slideOut = (id: number) => {
    const s = panels.get(id);
    if (!s || s.sliding) return;
    s.sliding = setTimeout(() => {
      panels.delete(id);
      s.stop?.();
    }, o.slide ?? 60);
  };
  const session: Record<string, unknown> = {};
  const describe_ = (id: number) => {
    const x = windows.get(id);
    return (
      x && {
        id,
        type: x.type,
        left: 0,
        top: 0,
        width: 800,
        height: 600,
        tabs: [{ url: x.type === 'popup' ? URL_ : 'https://a.com/' }],
      }
    );
  };
  const chrome = {
    runtime: {
      getURL: (p: string) => `chrome-extension://abc/${p}`,
      getManifest: () => ({}),
      getContexts: async () =>
        [...panels].flatMap(() => [
          { documentUrl: URL_ },
          { documentUrl: 'chrome-extension://abc/prompt.html?kind=bundle' },
        ]),
    },
    sidePanel:
      o.panel === false
        ? undefined
        : {
            open: async ({ windowId }: { windowId: number }) => {
              if (!w.pressing) throw new Error('sidePanel.open() may only be called in response to a user gesture');
              w.opens++;
              const s = panels.get(windowId);
              if (s?.sliding) {
                clearTimeout(s.sliding);
                s.sliding = undefined;
              } else if (!s) showPanel(windowId);
            },
            ...(o.close === false ? {} : { close: async ({ windowId }: { windowId: number }) => slideOut(windowId) }),
          },
    storage: {
      session: {
        get: async (k: string) => ({ [k]: session[k] }),
        set: async (x: object) => void Object.assign(session, x),
      },
    },
    windows: {
      get: async (id: number) => describe_(id) ?? Promise.reject(new Error('No window')),
      getAll: async () => [...windows.keys()].map(describe_),
      update: async (id: number) => void w.focused.push(id),
      create: async () => {
        await nap(10);
        const id = w.nextId++;
        const shown: Shown = { born: now() };
        windows.set(id, { type: 'popup', shown });
        setTimeout(() => windows.has(id) && load(shown, id, false, () => undefined), o.load ?? 30);
        return { id };
      },
      remove: async (id: number) => {
        windows.get(id)?.shown?.stop?.();
        windows.delete(id);
      },
    },
  };
  const deps = (): ToggleWalletDeps => ({
    ...chromeOpenWalletDeps(chrome as unknown as OpenWalletChrome, now),
    waitsInPanel: (id) => w.waits === id,
    waitsInWindow: () => w.waitsInWindow,
  });
  const press = (windowId = 1, more: object = {}, run: 'toggle' | 'open' = 'toggle') => {
    w.pressing = true;
    const req = { topFrame: true, tabId: windowId * 10, windowId, ...(windowId > 7 ? { app: true } : {}), ...more };
    const r = run === 'toggle' ? toggle.press(req, limiter, deps()) : runOpenWallet(req, limiter, deps());
    w.pressing = false;
    return r.then((x) => (x.success ? x.data : x.code));
  };
  return Object.assign(w, {
    press,
    pages,
    toggle,
    limiter,
    panelOpen: (id = 1) => panels.has(id) && !panels.get(id)!.sliding,
    byX: slideOut,
    showPanel,
    closeByHand: (id: number) => chrome.windows.remove(id),
    walletWindows: () => [...windows].filter(([, x]) => x.type === 'popup').map(([id]) => id),
    /** The worker was stopped and starts again: it knows nothing, and the pages connect in a moment. */
    restart: (after = 40) => {
      const again = new WalletPages<Port>();
      for (const [id, s] of panels)
        setTimeout(() => s.port && again.add(s.port, { windowId: id, panel: true, born: s.born }), after);
      const fresh = new WalletToggle(again);
      const real = pages.answered.bind(pages);
      pages.answered = (m) => again.answered(m) || real(m);
      return (windowId = 1) => {
        w.pressing = true;
        const r = fresh.press({ topFrame: true, tabId: windowId * 10, windowId }, limiter, deps());
        w.pressing = false;
        return r.then((x) => (x.success ? x.data : x.code));
      };
    },
  });
};
const PANEL = { opened: 'panel' };
const WINDOW = { opened: 'window' };
const CLOSED = { closed: true };

describe('the side panel', () => {
  test('a press opens it, the next closes it, and so on', async () => {
    const w = world();
    for (let n = 0; n < 3; n++) {
      expect(await w.press()).toEqual(PANEL);
      await nap(120);
      expect(w.panelOpen()).toBe(true);
      expect(await w.press()).toEqual(CLOSED);
      await nap(120);
      expect(w.panelOpen()).toBe(false);
    }
  });

  test('without toggle it only ever opens', async () => {
    const w = world();
    await w.press();
    await nap(2_050); // the pause between two plain opens
    expect(await w.press(1, {}, 'open')).toEqual(PANEL);
    await nap(120);
    expect(w.panelOpen()).toBe(true);
  });

  test('a quick second press closes it: before its page has loaded, while the first is being answered, and just after', async () => {
    for (const gap of [0, 1, 15, 45, 150]) {
      const w = world();
      const first = w.press();
      if (gap) await nap(gap);
      const second = w.press();
      expect([gap, await first, await second]).toEqual([gap, PANEL, CLOSED]);
      await nap(150);
      expect(w.panelOpen()).toBe(false);
    }
  });

  test('pressed again while it slides out: it stays open', async () => {
    const w = world();
    await w.press();
    await nap(80);
    expect(await w.press()).toEqual(CLOSED);
    await nap(10);
    expect(await w.press()).toEqual(PANEL);
    await nap(150);
    expect(w.panelOpen()).toBe(true);
    expect(await w.press()).toEqual(CLOSED);
  });

  test('closed with Chrome’s own ✕, then pressed: it opens', async () => {
    const w = world();
    await w.press();
    await nap(80);
    w.byX(1);
    await nap(100);
    expect(await w.press()).toEqual(PANEL);
    await nap(80);
    expect(w.panelOpen()).toBe(true);
  });

  test('opened from the toolbar, not by a site: the press closes it', async () => {
    const w = world();
    w.showPanel(1);
    await nap(80);
    expect(await w.press()).toEqual(CLOSED);
  });

  test('each browser window has its own: a press never closes the other one', async () => {
    const w = world();
    await w.press(1);
    await nap(80);
    const asked = performance.now();
    expect(await w.press(2)).toEqual(PANEL);
    expect(performance.now() - asked).toBeLessThan(500); // an approval drawn in the other one isn't a panel to wait for
    await nap(80);
    expect([w.panelOpen(1), w.panelOpen(2)]).toEqual([true, true]);
    expect(await w.press(2)).toEqual(CLOSED);
    await nap(100);
    expect([w.panelOpen(1), w.panelOpen(2)]).toEqual([true, false]);
  });

  test('the worker was asleep: it waits for the open panels to say where they are', async () => {
    const w = world();
    await w.press(1);
    await nap(80);
    const press = w.restart();
    expect(await press(2)).toEqual(PANEL); // another window's was open, not this one's
    expect(w.panelOpen(1)).toBe(true);
    expect(await w.restart()(1)).toEqual(CLOSED);
    await nap(100);
    expect(w.panelOpen(1)).toBe(false);
  });

  test('Chrome before 141 can’t close it: its own page does', async () => {
    const w = world({ close: false });
    await w.press();
    await nap(80);
    expect(await w.press()).toEqual(CLOSED);
    expect(w.panelOpen()).toBe(false);
    const q = world({ close: false });
    void q.press();
    expect(await q.press()).toEqual(CLOSED);
    expect(q.panelOpen()).toBe(false);
  });
});

describe('what it never closes', () => {
  test('an approval waiting in it, or a payment or a call going on: it stays, and the site hears “opened”', async () => {
    for (const set of [{ waits: 1 }, { busy: true }, { silent: true }]) {
      for (const close of [true, false]) {
        const w = world({ close });
        await w.press();
        await nap(80);
        Object.assign(w, set);
        expect(await w.press()).toEqual(PANEL);
        await nap(120);
        expect(w.panelOpen()).toBe(true);
        Object.assign(w, { waits: 0, busy: false, silent: false });
        expect(await w.press()).toEqual(CLOSED);
      }
    }
  });
  test('an approval that waits in another window’s panel is not in this one', async () => {
    const w = world();
    await w.press();
    await nap(80);
    w.waits = 2;
    expect(await w.press()).toEqual(CLOSED);
  });
  test('an approval the panel was just opened for, with its page still loading', async () => {
    const w = world();
    const first = w.press();
    w.waits = 1;
    expect([await first, await w.press()]).toEqual([PANEL, PANEL]);
    await nap(120);
    expect(w.panelOpen()).toBe(true);
  });
  test('a frame closes nothing, and no window from Chrome means no closing', async () => {
    const w = world();
    await w.press();
    await nap(80);
    expect(await w.press(1, { topFrame: false })).toBe('FRAME');
    expect(await w.press(1, { windowId: undefined, tabId: undefined })).toEqual(WINDOW);
    expect(w.panelOpen()).toBe(true);
  });
});

describe('an installed app’s window', () => {
  test('its wallet window opens and closes with the button', async () => {
    const w = world();
    expect(await w.press(8)).toEqual(WINDOW);
    await nap(80);
    expect(w.walletWindows()).toEqual([100]);
    expect(await w.press(8)).toEqual(CLOSED);
    expect(w.walletWindows()).toEqual([]);
    expect(await w.press(8)).toEqual(WINDOW);
    expect(w.walletWindows()).toEqual([101]);
    expect(w.opens).toBe(0); // never the side panel
  });
  test('two presses at once: one window, and it closes', async () => {
    const w = world();
    expect(await Promise.all([w.press(8), w.press(8)])).toEqual([WINDOW, CLOSED] as never);
    expect(w.walletWindows()).toEqual([]);
  });
  test('closed by the person meanwhile: a new one', async () => {
    const w = world();
    await w.press(8);
    await nap(50);
    const [id] = w.walletWindows();
    await w.closeByHand(id);
    expect(await w.press(8)).toEqual(WINDOW);
    expect(w.walletWindows()).toEqual([101]);
  });
  test('one that was opened for another app is shown, not closed', async () => {
    const w = world();
    await w.press(8);
    await nap(50);
    expect(await w.press(9)).toEqual(WINDOW);
    expect(await w.press(9)).toEqual(WINDOW);
    expect([w.walletWindows(), w.focused]).toEqual([[100], [100, 100]]);
    expect(await w.press(8)).toEqual(CLOSED);
  });
  test('a payment or a call in it: it comes to the front', async () => {
    const w = world();
    await w.press(8);
    await nap(80);
    w.busy = true;
    expect(await w.press(8)).toEqual(WINDOW);
    expect([w.walletWindows(), w.focused]).toEqual([[100], [100]]);
  });
});

describe('only a clear “nothing is going on” closes it', () => {
  /** Opened long enough ago to be loaded; then this happens to it, and it is asked again when it is all right. */
  const both = [
    ['the panel', 1, PANEL],
    ['an app’s wallet window', 8, WINDOW],
  ] as const;
  for (const [what, id, OPEN] of both) {
    const still = (w: ReturnType<typeof world>) => (id === 1 ? w.panelOpen() : w.walletWindows().length === 1);
    test(`${what}: its page is in trouble`, async () => {
      const w = world();
      await w.press(id);
      await nap(80);
      w.throws = true;
      expect(await w.press(id)).toEqual(OPEN);
      expect(still(w)).toBe(true);
      w.throws = false;
      expect(await w.press(id)).toEqual(CLOSED);
    });
    test(`${what}: an approval comes in between the page’s answer and the close`, async () => {
      const w = world();
      await w.press(id);
      await nap(80);
      w.answering = () => Object.assign(w, id === 1 ? { waits: 1 } : { waitsInWindow: true });
      expect(await w.press(id)).toEqual(OPEN);
      await nap(100);
      expect(still(w)).toBe(true);
    });
    test(`${what}: its page goes away while it is asked`, async () => {
      const w = world();
      await w.press(id);
      await nap(80);
      w.silent = true;
      const p = w.press(id);
      await nap(10);
      for (const [port] of w.pages.in(id === 1 ? 1 : 100, id === 1)) w.pages.remove(port);
      expect(await p).toEqual(OPEN);
      expect(still(w)).toBe(true);
    });
  }
  test('an app’s wallet window whose page never says it is there: shown, not closed', async () => {
    const w = world({ load: 1e6 });
    await w.press(8);
    expect(await w.press(8)).toEqual(WINDOW);
    expect([w.walletWindows(), w.focused]).toEqual([[100], [100]]);
  });
  test('…and one that is slow to load: closed once it has answered', async () => {
    const w = world({ load: 900 });
    await w.press(8);
    expect(await w.press(8)).toEqual(CLOSED);
  });
  test('a panel whose page never says it is there: only the press just after ours closes it', async () => {
    const w = world({ load: 1e6 });
    await w.press();
    expect(await w.press()).toEqual(CLOSED); // it was opened a moment ago by this button
    await nap(100);
    await w.press();
    await nap(1_050);
    expect(await w.press()).toEqual(PANEL);
    expect(w.panelOpen()).toBe(true);
  });
  test('a browser with no side panel: its window opens and closes, and knows where it is', async () => {
    const w = world({ panel: false });
    expect(await w.press(1)).toEqual(WINDOW);
    await nap(80);
    w.busy = true;
    expect(await w.press(1)).toEqual(WINDOW);
    w.busy = false;
    expect(await w.press(1)).toEqual(CLOSED);

    const g = globalThis as { chrome?: unknown };
    const was = g.chrome;
    try {
      g.chrome = { windows: { getCurrent: async () => ({ id: 12 }) } };
      expect(await panelWindowId()).toBe(12);
      for (const none of [{ windows: {} }, {}, undefined]) {
        g.chrome = none;
        expect(await panelWindowId()).toBeUndefined();
      }
    } finally {
      g.chrome = was;
    }
  });
});

describe('how often', () => {
  test('only openings count, closing always works, and the limit a minute stays', async () => {
    const w = world();
    let t = performance.timeOrigin + performance.now();
    w.clock = t;
    const step = async () => {
      w.clock = t += 1_000;
      const r = await w.press();
      await nap(75);
      return r;
    };
    for (let n = 0; n < OPEN_WALLET_MAX_PER_MINUTE; n++) {
      expect(await step()).toEqual(PANEL);
      expect(await step()).toEqual(CLOSED);
    }
    expect(await step()).toBe('RATE_LIMITED');
    expect(w.panelOpen()).toBe(false);
    w.showPanel(1);
    await nap(75);
    expect(await step()).toEqual(CLOSED); // it never keeps the wallet open
  });
});

describe('the page and the press', () => {
  test('only `toggle: true` is passed on, and nothing else', async () => {
    const sent: unknown[] = [];
    const t: Record<string, unknown> = {};
    attachOpenWallet(t, async (a, p) => void sent.push([a, p]));
    const open = t.openWallet as (o?: unknown) => Promise<unknown>;
    for (const o of [undefined, {}, { toggle: 1 }, { toggle: 'true' }, { toggle: true, url: 'x', windowId: 3 }])
      await open(o);
    expect(sent).toEqual([{}, {}, {}, {}, { toggle: true }].map((p) => [OPEN_WALLET_ACTION, p]));
  });

  test('each real press is good for one toggle; what a page makes up is none', () => {
    const on = new Map<string, (e: Event) => void>();
    const p = pressSense({
      addEventListener: (t, f, o) => {
        expect(o.capture).toBe(true); // before the page's own listeners
        on.set(t, f);
      },
    });
    const fire = (t: string, e: object = {}) => on.get(t)!({ isTrusted: true, ...e } as Event);
    expect(p.take()).toBe(false);
    fire('pointerdown');
    fire('click');
    expect([p.take(), p.take()]).toEqual([true, false]);
    fire('pointerdown');
    expect(p.take()).toBe(true); // a button that acts on the way down
    fire('click');
    expect(p.take()).toBe(false); // …its click is the same press
    fire('keydown');
    fire('click');
    expect(p.take()).toBe(true);
    for (let n = 0; n < 3; n++) {
      fire('keydown', { repeat: true });
      fire('click');
      expect(p.take()).toBe(false); // Enter held down
    }
    fire('click');
    expect(p.take()).toBe(true); // a screen reader's click has no pointer or key
    for (const t of ['pointerdown', 'keydown', 'click']) fire(t, { isTrusted: false });
    expect(p.take()).toBe(false);
  });
});

describe('what counts as going on in the wallet’s page', () => {
  test('a sheet, a payment and the moment after it; not a message the page signs by itself', async () => {
    const { keepOpen, trackPayments, pageBusy } = await import('./keepOpen');
    let at = Date.now() + 60_000;
    expect(pageBusy(at)).toBe(false);
    const done = keepOpen();
    expect(pageBusy(at)).toBe(true);
    done();
    expect(pageBusy(at)).toBe(false);

    let end = () => {};
    const slow = () => new Promise<string>((r) => (end = () => r('ok')));
    const w = trackPayments(
      { createAction: slow, signAction: slow, createSignature: (_: unknown) => slow() },
      () => at,
    );
    const digest = { hashToDirectlySign: [1] };
    for (const [ask, busy] of [
      [() => w.createAction(), true],
      [() => w.signAction(), true],
      [() => w.createSignature({ ...digest, protocolID: [2, 'escrow'] }), true],
      [() => w.createSignature({ ...digest, protocolID: [1, 'message signing'] }), false],
      [() => w.createSignature({ data: [1], protocolID: [2, 'escrow'] }), false],
    ] as const) {
      at += 60_000;
      const p = ask();
      expect(pageBusy(at)).toBe(busy);
      end();
      expect(await p).toBe('ok');
      expect([pageBusy(at + 2_900), pageBusy(at + 3_100)]).toEqual([busy, false]);
    }
    const failing = trackPayments({ createAction: async () => Promise.reject(new Error('no')) }, () => at);
    at += 60_000;
    await failing.createAction().catch(() => undefined);
    expect(pageBusy(at + 3_100)).toBe(false);
    at = 0;
    await trackPayments({ createAction: async () => 1 }, () => at).createAction();
  });
});
