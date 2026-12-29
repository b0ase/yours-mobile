import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { inAppWindow, placesBeside } from './appWindow';
import { cwiMessage } from './cwiForward';
import { chromeOpenWalletDeps, OPEN_WALLET_WINDOW, type OpenWalletChrome } from './openWalletSite';

const showing = (mode: string) => (q: string) => ({ matches: q === `(display-mode: ${mode})` });
const APP = { left: 100, top: 40, width: 1000, height: 800 };

describe('inAppWindow', () => {
  test('an installed app, not a browser tab or a full-screen video', () => {
    for (const m of ['standalone', 'minimal-ui', 'window-controls-overlay']) expect(inAppWindow(showing(m))).toBe(true);
    for (const m of ['browser', 'fullscreen']) expect(inAppWindow(showing(m))).toBe(false);
    expect(inAppWindow(undefined)).toBe(false);
    expect(
      inAppWindow(() => {
        throw new Error('no');
      }),
    ).toBe(false);
  });

  test('sent with the call only when it is an app, whatever the page puts in its own parameters', () => {
    const nav = {} as Navigator;
    expect(cwiMessage('a', { app: true }, 'x.com', nav)).toEqual({
      action: 'a',
      params: { app: true },
      originator: 'x.com',
    });
    expect(cwiMessage('a', {}, 'x.com', nav, true)).toMatchObject({ app: true });
  });
});

describe('where the wallet opens', () => {
  const w = OPEN_WALLET_WINDOW.width;
  const chromeWith = (create: NonNullable<OpenWalletChrome['windows']>['create'], get = async () => APP) =>
    chromeOpenWalletDeps({
      runtime: { getURL: (p: string) => `chrome-extension://id/${p}` },
      windows: { create, get },
    } as unknown as OpenWalletChrome);

  test('beside the app, else over its right edge', () => {
    const [a, b] = placesBeside(APP, w, 600);
    expect(a).toEqual({ left: 1100, top: 40, width: w, height: 800 });
    expect(b).toEqual({ left: 1100 - w, top: 40, width: w, height: 800 });
    expect(placesBeside(undefined, w, 600)).toEqual([]);
    expect(placesBeside({ left: 1 }, w, 600)).toEqual([]);
  });

  test('Chrome refuses a place off the screen: the next one is tried, and last Chrome chooses', async () => {
    const at: (number | undefined)[] = [];
    const create = mock(async (o: { left?: number }) => {
      at.push(o.left);
      if (o.left !== undefined) throw new Error('Invalid value for bounds');
      return { id: 5 };
    });
    expect(await chromeWith(create as never).createWalletWindow!(3)).toBe(5);
    expect(at).toEqual([1100, 1100 - w, undefined]);
  });

  test('from a browser tab the place is left to Chrome, as before', async () => {
    const create = mock(async () => ({ id: 5 }));
    await chromeWith(create as never).createWalletWindow!();
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls as unknown as [{ left?: number }][])[0][0].left).toBeUndefined();
  });
});

test('approvals for an installed app never go to the side panel', () => {
  const b = readFileSync(resolve(__dirname, '..', 'background.ts'), 'utf8');
  expect(b.indexOf("if (tab.app) throw new Error('No side panel in an installed app');")).toBeGreaterThan(0);
  expect(b).toContain("const fromApp = kind !== 'usbCheck' && !!tabForPrompt(kind, requestID)?.app;");
});
