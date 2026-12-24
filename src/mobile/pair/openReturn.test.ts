/**
 * iPhone, 24 Dec 2026: after "Yes, sign in" the site opened inside the wallet's dApp browser, signed out, instead of in
 * Safari, because window.open is routed there (dappBrowser.ts routeWindowOpen). The return must use the native opener.
 */
import { beforeEach, expect, test } from 'bun:test';
import { keepGlobals } from '../../testing/stubGlobals';
import type { ReturnPlatform } from '../../pair/returnTo';
import { openReturn } from './openReturn';

keepGlobals('window');
const plan = { ret: 'https://site.example/', rid: 'AAAAAAAAAAAAAAAAAAAAAA' };
const URL_BACK = `https://site.example/#bwx=ok&rid=${plan.rid}`;
let windowOpen: string[] = [];
let native: string[] = [];
const opener = {
  openInBrowser: async ({ url }: { url: string }) => void native.push(url),
  openIntentUri: async ({ uri }: { uri: string }) => void native.push(uri),
};
const go = (platform: ReturnPlatform, b?: 'safari' | 'chrome') =>
  openReturn({ ...plan, ...(b && { b }) }, undefined, platform, opener);
beforeEach(() => {
  windowOpen = [];
  native = [];
  Object.assign(globalThis, { window: { open: (u: string) => void windowOpen.push(u) } });
});

test('iPhone, Safari or unknown browser: the native opener, never window.open', async () => {
  await go('ios', 'safari');
  await go('ios');
  expect(native).toEqual([URL_BACK, URL_BACK]);
  expect(windowOpen).toEqual([]);
});

test('iPhone, Chrome: its own scheme, which window.open hands to the system', async () => {
  await go('ios', 'chrome');
  expect(windowOpen).toEqual([URL_BACK.replace('https://', 'googlechromes://')]);
});

test('Android: always an intent, with no package for a browser we do not know', async () => {
  await go('android', 'chrome');
  await go('android');
  expect(native[0]).toContain('package=com.android.chrome');
  expect(native[1]).toBe(`${URL_BACK.replace('https://', 'intent://')}#Intent;scheme=https;end`);
  expect(windowOpen).toEqual([]);
});

test('web wallet: a new tab', async () => {
  await go('web');
  expect(windowOpen).toEqual([URL_BACK]);
});

test('no browser opened: rejects, so the sheet can say so', async () => {
  const none = { ...opener, openInBrowser: () => Promise.reject(new Error('no')) };
  expect(openReturn(plan, undefined, 'ios', none)).rejects.toThrow('no');
});
