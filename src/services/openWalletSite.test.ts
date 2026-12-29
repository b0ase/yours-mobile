import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { attachOpenWallet } from '../openWalletPage';
import {
  chromeOpenWalletDeps,
  isWalletWindowUrl,
  OPEN_WALLET_ACTION,
  OPEN_WALLET_MAX_PER_MINUTE,
  OPEN_WALLET_MIN_GAP_MS,
  OpenWalletLimiter,
  runOpenWallet,
  type OpenWalletChrome,
  type OpenWalletDeps,
} from './openWalletSite';

const TAB = { topFrame: true, tabId: 7, windowId: 3 };
const fail = () => Promise.reject(new Error('no'));

const deps = (o: Partial<OpenWalletDeps> = {}): OpenWalletDeps => ({
  now: () => 1_000_000,
  ...o,
});

describe('window.CWI.openWallet (page side)', () => {
  test('sends only the action, never what the page passes', async () => {
    const target: Record<string, unknown> = {};
    const transport = mock(async () => ({ opened: 'panel' }));
    attachOpenWallet(target, transport);
    await (target.openWallet as (x?: unknown) => Promise<unknown>)({ url: 'https://evil.example', route: '/send' });
    expect(transport).toHaveBeenCalledWith(OPEN_WALLET_ACTION, {});
  });
});

describe('runOpenWallet', () => {
  test('opens the side panel on the site tab, called before anything is awaited (it needs the tap)', async () => {
    const openSidePanel = mock(async () => undefined);
    const createWalletWindow = mock(async () => 9);
    const p = runOpenWallet(TAB, new OpenWalletLimiter(), deps({ openSidePanel, createWalletWindow }));
    expect(openSidePanel).toHaveBeenCalledWith({ tabId: 7, windowId: 3 });
    expect(await p).toEqual({ success: true, data: { opened: 'panel' } });
    expect(createWalletWindow).not.toHaveBeenCalled();
  });

  test('panel refused (no tap Chrome accepts): the popup, where the build has one', async () => {
    const openActionPopup = mock(async () => undefined);
    const r = await runOpenWallet(TAB, new OpenWalletLimiter(), deps({ openSidePanel: fail, openActionPopup }));
    expect(r).toEqual({ success: true, data: { opened: 'popup' } });
  });

  test('a panel call that throws at once still falls through', async () => {
    const r = await runOpenWallet(
      TAB,
      new OpenWalletLimiter(),
      deps({
        openSidePanel: () => {
          throw new Error('sync');
        },
        createWalletWindow: async () => 4,
      }),
    );
    expect(r).toEqual({ success: true, data: { opened: 'window' } });
  });

  test('focuses a wallet window that is already open instead of stacking another', async () => {
    const focusWindow = mock(async () => undefined);
    const createWalletWindow = mock(async () => 9);
    const r = await runOpenWallet(
      TAB,
      new OpenWalletLimiter(),
      deps({
        openSidePanel: fail,
        openActionPopup: fail,
        findWalletWindow: async () => 5,
        focusWindow,
        createWalletWindow,
      }),
    );
    expect(r).toEqual({ success: true, data: { opened: 'window' } });
    expect(focusWindow).toHaveBeenCalledWith(5);
    expect(createWalletWindow).not.toHaveBeenCalled();
  });

  test('the open window closed in the meantime: opens a new one', async () => {
    const createWalletWindow = mock(async () => 9);
    const r = await runOpenWallet(
      TAB,
      new OpenWalletLimiter(),
      deps({ findWalletWindow: async () => 5, focusWindow: fail, createWalletWindow }),
    );
    expect(r).toEqual({ success: true, data: { opened: 'window' } });
    expect(createWalletWindow).toHaveBeenCalledTimes(1);
  });

  test('no tab from Chrome: skips the panel, opens the window', async () => {
    const openSidePanel = mock(async () => undefined);
    const r = await runOpenWallet(
      { topFrame: true },
      new OpenWalletLimiter(),
      deps({ openSidePanel, createWalletWindow: async () => 2 }),
    );
    expect(openSidePanel).not.toHaveBeenCalled();
    expect(r).toMatchObject({ success: true, data: { opened: 'window' } });
  });

  test('an installed app: no side panel (it would open behind the app), a window beside it', async () => {
    const openSidePanel = mock(async () => undefined);
    const openActionPopup = mock(async () => undefined);
    const createWalletWindow = mock(async () => 9);
    const r = await runOpenWallet(
      { ...TAB, app: true },
      new OpenWalletLimiter(),
      deps({ openSidePanel, openActionPopup, createWalletWindow }),
    );
    expect(r).toEqual({ success: true, data: { opened: 'window' } });
    expect(openSidePanel).not.toHaveBeenCalled();
    expect(openActionPopup).not.toHaveBeenCalled();
    expect(createWalletWindow).toHaveBeenCalledWith(3, 3); // beside it, and noted as opened for it
  });

  test('an app the page could not tell us about: the panel is asked for first (the tap), then the window opens too', async () => {
    const order: string[] = [];
    const openSidePanel = mock(async () => void order.push('panel'));
    const isAppWindow = mock(async () => (order.push('asked'), true));
    const createWalletWindow = mock(async () => (order.push('window'), 9));
    const all = { openSidePanel, isAppWindow, createWalletWindow };
    const p = runOpenWallet(TAB, new OpenWalletLimiter(), deps(all));
    expect(order).toEqual(['panel']);
    expect(await p).toEqual({ success: true, data: { opened: 'window' } });
    expect(order).toEqual(['panel', 'asked', 'window']);
    expect(createWalletWindow).toHaveBeenCalledWith(3, 3); // beside it, and noted as opened for it
  });

  test('a frame is refused and opens nothing', async () => {
    const openSidePanel = mock(async () => undefined);
    const createWalletWindow = mock(async () => 1);
    const r = await runOpenWallet(
      { ...TAB, topFrame: false },
      new OpenWalletLimiter(),
      deps({ openSidePanel, createWalletWindow }),
    );
    expect(r).toMatchObject({ success: false, code: 'FRAME' });
    expect(openSidePanel).not.toHaveBeenCalled();
    expect(createWalletWindow).not.toHaveBeenCalled();
  });

  test('phone / web wallet (no panel, no windows): fails so the site uses its own link', async () => {
    expect(await runOpenWallet(TAB, new OpenWalletLimiter(), deps())).toMatchObject({
      success: false,
      code: 'UNAVAILABLE',
    });
  });

  test('a window that did not open is an error, not a throw', async () => {
    expect(
      await runOpenWallet(TAB, new OpenWalletLimiter(), deps({ createWalletWindow: async () => undefined })),
    ).toMatchObject({ success: false, code: 'ERROR' });
    expect(await runOpenWallet(TAB, new OpenWalletLimiter(), deps({ createWalletWindow: fail }))).toMatchObject({
      success: false,
      code: 'ERROR',
    });
  });

  test('rate-limited: a page cannot open a stream of windows', async () => {
    let t = 0;
    const createWalletWindow = mock(async () => 1);
    const limiter = new OpenWalletLimiter();
    const d = deps({ now: () => t, createWalletWindow });
    expect(await runOpenWallet(TAB, limiter, d)).toMatchObject({ success: true });
    t = OPEN_WALLET_MIN_GAP_MS - 1;
    expect(await runOpenWallet(TAB, limiter, d)).toMatchObject({ success: false, code: 'RATE_LIMITED' });
    expect(createWalletWindow).toHaveBeenCalledTimes(1);
  });
});

describe('OpenWalletLimiter', () => {
  test('one open per gap, at most the per-minute cap, then free again after a minute', () => {
    const l = new OpenWalletLimiter();
    let t = 0;
    let allowed = 0;
    for (; t < 60_000; t += OPEN_WALLET_MIN_GAP_MS) if (l.take(t)) allowed++;
    expect(allowed).toBe(OPEN_WALLET_MAX_PER_MINUTE);
    expect(l.take(60_000 + 60_000)).toBe(true);
  });
  test('a refused try does not push the next allowed time back', () => {
    const l = new OpenWalletLimiter(2_000, 6);
    expect(l.take(0)).toBe(true);
    expect(l.take(1_000)).toBe(false);
    expect(l.take(2_000)).toBe(true);
  });
});

describe('chromeOpenWalletDeps', () => {
  const base = (o: Partial<OpenWalletChrome> = {}, popup?: string): OpenWalletChrome => ({
    runtime: {
      getURL: (p) => `chrome-extension://abc/${p}`,
      getManifest: () => ({ action: popup ? { default_popup: popup } : {} }),
    },
    ...o,
  });

  test('only the wallet main page, no query, phone-shaped and focused', async () => {
    const create = mock(async () => ({ id: 11 }));
    const d = chromeOpenWalletDeps(base({ windows: { create } }));
    expect(await d.createWalletWindow!()).toBe(11);
    expect(create).toHaveBeenCalledWith({
      url: 'chrome-extension://abc/index.html',
      type: 'popup',
      width: 420,
      height: 760,
      focused: true,
    });
  });

  test('the toolbar popup is used only where the manifest has one (bWalletX has the side panel instead)', () => {
    const openPopup = async () => undefined;
    expect(chromeOpenWalletDeps(base({ action: { openPopup } })).openActionPopup).toBeUndefined();
    expect(chromeOpenWalletDeps(base({ action: { openPopup } }, 'index.html')).openActionPopup).toBeDefined();
  });

  test('finds the wallet window, never a prompt, setup or Calls window', async () => {
    const getAll = async () => [
      { id: 1, type: 'popup', tabs: [{ url: 'chrome-extension://abc/prompt.html?kind=x' }] },
      { id: 2, type: 'popup', tabs: [{ url: 'chrome-extension://abc/index.html?setupFor=a.com' }] },
      { id: 3, type: 'popup', tabs: [{ url: 'chrome-extension://abc/index.html?route=%2Fm%2Fcalls' }] },
      { id: 4, type: 'normal', tabs: [{ url: 'chrome-extension://abc/index.html' }] },
      { id: 5, type: 'popup', tabs: [{ url: 'chrome-extension://abc/index.html' }] },
    ];
    expect(await chromeOpenWalletDeps(base({ windows: { getAll } })).findWalletWindow!()).toBe(5);
    expect(
      await chromeOpenWalletDeps(base({ windows: { getAll: async () => [] } })).findWalletWindow!(),
    ).toBeUndefined();
  });

  test('phone / web shims: nothing to open with', () => {
    const d = chromeOpenWalletDeps(base());
    expect(d.openSidePanel).toBeUndefined();
    expect(d.openActionPopup).toBeUndefined();
    expect(d.createWalletWindow).toBeUndefined();
  });

  test('isWalletWindowUrl', () => {
    const u = 'chrome-extension://abc/index.html';
    expect(isWalletWindowUrl(u, u)).toBe(true);
    expect(isWalletWindowUrl(`${u}#/m/wallet`, u)).toBe(true);
    expect(isWalletWindowUrl(`${u}?setupFor=`, u)).toBe(false);
    expect(isWalletWindowUrl(undefined, u)).toBe(false);
  });
});

describe('wiring', () => {
  const src = (p: string) => readFileSync(resolve(import.meta.dir, '..', p), 'utf8');
  test('content script forwards it only from a tap in the top frame', () => {
    const c = src('content.ts');
    expect(c).toContain('isOpenWalletAction(type)))');
    expect(c).toMatch(/isOpenWalletAction\(type\) &&\s*\(!IS_TOP_FRAME \|\| !\(navigator/);
  });
  test('both page wallets expose openWallet', () => {
    expect(src('brand/cwi.ts')).toContain('attachOpenWallet(CWI');
    expect(src('cwi.ts')).toContain('attachOpenWallet(CWI');
  });
  test('background: refused for extension pages, sender from Chrome, before the framed-site check', () => {
    const b = src('background.ts');
    const at = b.indexOf('if (isOpenWalletAction(message?.action))');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(b.indexOf('const frame = framePolicy(sender);'));
    const call = b.slice(at, at + 900);
    for (const line of [
      'topFrame: sender.frameId === 0,',
      'tabId: sender.tab?.id,',
      'windowId: sender.tab?.windowId,',
      'app: message.app === true,',
    ])
      expect(call).toContain(line);
  });
});
