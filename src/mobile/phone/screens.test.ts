import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  coldStartRedirect,
  LANDING,
  neighbour,
  pageForPath,
  SCREENS,
  screenById,
  screenForPath,
  screenForSelected,
  startRoute,
  stripFor,
} from './screens';

const ids = (s: { id: string }[]) => s.map((x) => x.id);

describe('phone layout screens', () => {
  test('cold start / unlock lands on the Wallet, not Home', () => {
    expect(LANDING).toBe('wallet');
    expect(screenById(LANDING)?.route).toBe('/bsv-wallet');
    // Unlock opens /bsv-wallet: it stays there.
    expect(coldStartRedirect(screenForPath('/bsv-wallet')?.id ?? null)).toBeNull();
    // Deep links / notification taps keep their target.
    expect(coldStartRedirect('feed')).toBeNull();
    expect(coldStartRedirect('chat')).toBeNull();
    expect(coldStartRedirect(null)).toBeNull();
    // The old behaviour, if the landing were Home again.
    expect(coldStartRedirect('wallet', 'home')).toBe('home');
  });

  test('bWalletX phone layout opens on Ask b, once; the store edition and later starts open on the Wallet', () => {
    expect(startRoute(true, false, false)).toBe('/m/ask-b');
    // A later unlock or an account switch.
    expect(startRoute(true, true, false)).toBe('/bsv-wallet');
    // The store edition.
    expect(startRoute(true, false, true)).toBe('/bsv-wallet');
    // Classic / wide layout.
    expect(startRoute(false, false, false)).toBe('/bsv-wallet');
  });

  test('only the phone app opens on Ask b: the extension popup and a web reload open on the Wallet (review, 11 Nov)', () => {
    const start = readFileSync(new URL('../../pages/onboarding/Start.tsx', import.meta.url), 'utf8');
    expect(start).toContain('startRoute(phoneLayoutOn() && isNative, hasLanded())');
  });

  test('strip order: Wallet · Exchange · HOME · Apps · Games · People · Feed · Chat', () => {
    expect(ids(stripFor(false, true))).toEqual([
      'wallet',
      'exchange',
      'home',
      'apps',
      'games',
      'people',
      'feed',
      'chat',
    ]);
  });

  test('store build (one app, 9 Dec 2026): Exchange like bWalletX, no Games, everything else in the same order', () => {
    expect(ids(stripFor(true, true))).toEqual(['wallet', 'exchange', 'home', 'apps', 'people', 'feed', 'chat']);
    expect(ids(stripFor(true))).toContain('exchange');
    // A store build without the Market page would hide it.
    expect(ids(stripFor(true, false))).toEqual(['wallet', 'home', 'apps', 'people', 'feed', 'chat']);
    // And a build without the Market never shows it.
    expect(ids(stripFor(false, false))).not.toContain('exchange');
  });

  test('the agent is not a strip page (it is the hold-b sheet)', () => {
    expect(ids([...SCREENS])).not.toContain('agent');
  });

  test('legacy routes land on their screens', () => {
    const strip = stripFor(false, true);
    expect(screenForPath('/bsv-wallet', strip)?.id).toBe('wallet');
    expect(screenForPath('/ord-wallet', strip)?.id).toBe('wallet');
    expect(screenForPath('/m/market', strip)?.id).toBe('exchange');
    expect(screenForPath('/browser', strip)?.id).toBe('apps');
    expect(screenForPath('/m/feed', strip)?.id).toBe('feed');
    expect(screenForPath('/m/chat/', strip)?.id).toBe('chat');
    // Chat's sub-paths are the kept Chat page too: Chat › bApps and a room's own address (chat/roomUrl.ts).
    expect(screenForPath('/m/chat/bapps', strip)?.id).toBe('chat');
    expect(screenForPath('/m/chat/bwxtest', strip)?.id).toBe('chat');
    expect(pageForPath('/m/chat/bwxtest', strip)?.id).toBe('chat');
    expect(screenForPath('/m/chatter', strip)).toBeNull();
    expect(screenForPath('/m/home', strip)?.id).toBe('home');
  });

  test('non-strip paths (settings, agent, /social, onboarding) are not pages', () => {
    for (const p of ['/m/settings', '/m/ask-b', '/m/media', '/social', '/', '/create-wallet'])
      expect(screenForPath(p)).toBeNull();
  });

  test('legacy bottom-bar ids map onto screens', () => {
    const strip = stripFor(false, true);
    expect(screenForSelected('bsv', strip)?.id).toBe('wallet');
    expect(screenForSelected('ords', strip)?.id).toBe('wallet');
    expect(screenForSelected('market', strip)?.id).toBe('exchange');
    expect(screenForSelected('browser', strip)?.id).toBe('apps');
    expect(screenForSelected('feed', strip)?.id).toBe('feed');
    expect(screenForSelected('settings', strip)).toBeNull();
    expect(screenForSelected(null, strip)).toBeNull();
    // Store build: 'market' has no page.
    expect(screenForSelected('market', stripFor(true, false))).toBeNull();
  });

  test('swipe neighbours stop at the ends', () => {
    const strip = stripFor(false, true);
    expect(neighbour('home', 1, strip)?.id).toBe('apps');
    expect(neighbour('home', -1, strip)?.id).toBe('exchange');
    expect(neighbour('wallet', -1, strip)).toBeNull();
    expect(neighbour('chat', 1, strip)).toBeNull();
    expect(neighbour('home', -1, stripFor(true, false))?.id).toBe('wallet');
  });
});
