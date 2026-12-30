import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { currentAccentId, switchToAccountAccent, wearingConnectedSiteTheme } from './accent';
import { GLOBAL_OFF_KEY, setSiteThemeAllowed } from './connectSiteTheme';
import { holdOwnLook, ownLookHeld } from './ownLook';
import { OWN_LOOK_ROUTES, OWN_LOOK_SCREENS, PLAIN_ROUTES } from './ownLookScreens';
import { wearSiteTab } from './siteLook';

const SRC = new URL('../../', import.meta.url).pathname;
const src = (f: string) => readFileSync(SRC + f, 'utf8');

// A site this device has connected, and one it hasn't.
const kept = new Map<string, string>([['bwx.connectTheme.connected', '["shop.example"]']]);
const had = (globalThis as { localStorage?: unknown }).localStorage;
const withStore = async (f: () => Promise<void>) => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    },
  });
  try {
    await f();
  } finally {
    await wearSiteTab({ theme: null, origin: null, path: null });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: had });
  }
};
const site = (theme: string, origin = 'https://shop.example') => ({ theme, origin, path: '/' });
const worn = () => (wearingConnectedSiteTheme() ? currentAccentId() : 'own');
const settle = () => new Promise((r) => setTimeout(r, 5));
const held: (() => void)[] = [];
afterEach(() => held.splice(0).forEach((f) => f()));

describe('no site’s look while a screen has a secret on it', () => {
  test('off at once, whatever is said meanwhile, and back when it closes', () =>
    withStore(async () => {
      switchToAccountAccent('one');
      await wearSiteTab(site('nautical'));
      expect(worn()).toBe('nautical');
      const close = holdOwnLook();
      expect(worn()).toBe('own'); // nothing is waited for
      await wearSiteTab(site('forest'));
      switchToAccountAccent('one'); // a wallet card mounting late
      switchToAccountAccent('two');
      await settle();
      expect(worn()).toBe('own');
      close();
      await settle();
      expect(worn()).toBe('forest');
    }));
  test('a look that was on its way when it opened never lands', () =>
    withStore(async () => {
      const coming = wearSiteTab(site('nautical'));
      held.push(holdOwnLook());
      await coming;
      await settle();
      expect(worn()).toBe('own');
    }));
  test('one screen after another: never in between', () =>
    withStore(async () => {
      await wearSiteTab(site('nautical'));
      const first = holdOwnLook();
      first();
      const second = holdOwnLook();
      expect(worn()).toBe('own');
      await settle();
      expect(worn()).toBe('own');
      first(); // letting go twice counts once
      expect(ownLookHeld()).toBe(true);
      second();
      await settle();
      expect(worn()).toBe('nautical');
    }));
});

describe('a pack a page names needs the same leave as a theme file', () => {
  test('never connected, switched off for the site, or switched off: not worn', () =>
    withStore(async () => {
      await wearSiteTab(site('nautical', 'https://stranger.example'));
      expect(worn()).toBe('own');
      await wearSiteTab({ theme: 'nautical', origin: null, path: null });
      expect(worn()).toBe('own');
      setSiteThemeAllowed('https://shop.example', false);
      await wearSiteTab(site('nautical'));
      expect(worn()).toBe('own');
      setSiteThemeAllowed('https://shop.example', true);
      kept.set(GLOBAL_OFF_KEY, 'true');
      await wearSiteTab(site('nautical'));
      expect(worn()).toBe('own');
      kept.delete(GLOBAL_OFF_KEY);
      await wearSiteTab(site('nautical'));
      expect(worn()).toBe('nautical');
    }));
  test('another account’s own theme goes on, then the site in front over it', () =>
    withStore(async () => {
      switchToAccountAccent('one');
      await wearSiteTab(site('nautical'));
      switchToAccountAccent('three');
      await settle();
      expect(worn()).toBe('nautical');
    }));
});

describe('every screen with a secret on it is listed, and holds the look', () => {
  test('each one listed does', () => {
    for (const { file, by } of OWN_LOOK_SCREENS) {
      src(file); // still there
      expect([file, /\buseOwnLook\(|<OwnLook \/>/.test(src(by ?? file))]).toEqual([file, true]);
    }
  });

  /** Files with such a word in them that show or take no secret themselves. */
  const NOT_SCREENS: Record<string, string> = {
    'components/Input.tsx': 'the plain text box',
    'mobile/origins/OriginsScreen.tsx': 'reads the words, shows none; its sweep is HdSweepScreen',
  };
  test('a field for a password, words or a key, or a page that reads them, is on the list', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter(
      (f) => f.endsWith('.tsx') && !/\.(test|fixture)\./.test(f),
    );
    const SECRET = [
      /type=(["']password["']|\{[^}]*['"]password['"])/,
      /placeholder=.*(password|passphrase|\bwords\b|recovery code|private key|your secret)/i,
      /\bretrieveKeys\(|\brevealSeed\(/,
    ];
    const found = files.filter((f) => SECRET.some((r) => r.test(src(f))));
    expect(found.length).toBeGreaterThan(15); // the search itself still works
    const listed = new Set([...OWN_LOOK_SCREENS.map((s) => s.file), ...Object.keys(NOT_SCREENS)]);
    expect(found.filter((f) => !listed.has(f))).toEqual([]);
  });

  test('every route says which it is', () => {
    const paths = (f: string, base = '') => [...src(f).matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => base + m[1]);
    const routes = [...paths('App.tsx').filter((r) => r !== '/m/*'), ...paths('mobile/tabs/MobileRoutes.tsx', '/m/')];
    expect(routes.length).toBeGreaterThan(60);
    expect(routes.filter((r) => !(r in OWN_LOOK_ROUTES) && !PLAIN_ROUTES.includes(r))).toEqual([]);
    const listed = new Set(OWN_LOOK_SCREENS.map((s) => s.file));
    for (const [r, f] of Object.entries(OWN_LOOK_ROUTES)) expect([r, listed.has(f)]).toEqual([r, true]);
  });

  test('every Settings page says which it is', () => {
    const s = src('pages/Settings.tsx');
    const names = (from: string, to: string) =>
      [...s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from))).matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    const PLAIN =
      'main manage-accounts account-list edit-account identity storage permissions streaming envelopes troubleshooting'.split(
        ' ',
      );
    const PLAIN_ASKED = ['inscribe-avatar', 'save-profile'];
    const secret = names('const SECRET_PAGES', ']);');
    expect(names('export type SettingsPage', ';').sort()).toEqual([...secret, ...PLAIN].sort());
    expect(names('type DecisionType', ';').sort()).toEqual(
      [...names('const SECRET_DECISIONS', ']);'), ...PLAIN_ASKED].sort(),
    );
  });
});
