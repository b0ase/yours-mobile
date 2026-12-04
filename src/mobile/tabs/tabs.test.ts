import { describe, expect, test } from 'bun:test';
import { MARKET_STAND_IN, opensWalletNfts, routeFor, TAB_COUNT, TAB_ORDER, tabFor, visibleTabs } from './tabs';

describe('mobile tabs', () => {
  test('bottom bar order: Wallet · Market · Apps · Feed · Chat, Apps in the centre', () => {
    expect(TAB_ORDER).toEqual(['bsv', 'market', 'browser', 'feed', 'chat']);
    expect(TAB_ORDER[2]).toBe('browser');
  });

  test('Feed is a top-level tab with its own route', () => {
    expect(tabFor('feed')).toBe('feed');
    expect(routeFor('feed')).toBe('/m/feed');
  });

  test('upstream ords opens Wallet (NFTs view)', () => {
    expect(tabFor('ords')).toBe('bsv');
    expect(routeFor('ords')).toBe('/bsv-wallet');
    expect(opensWalletNfts('ords')).toBe(true);
    expect(opensWalletNfts('bsv')).toBe(false);
  });

  test('media opens the dedicated Media page', () => {
    expect(routeFor('media')).toBe('/m/media');
    expect(opensWalletNfts('media')).toBe(false);
  });

  test('other tabs unchanged', () => {
    expect(routeFor('market')).toBe('/m/exchange');
    expect(routeFor('chat')).toBe('/m/chat');
    expect(routeFor('browser')).toBe('/browser');
    expect(tabFor('tools')).toBe('settings');
    expect(tabFor(null)).toBe('bsv');
  });

  test('always five tabs: a gate swaps the Exchange tab for Media, it never drops it', () => {
    expect(TAB_COUNT).toBe(5);
    expect(TAB_ORDER).toHaveLength(TAB_COUNT);
    expect(visibleTabs(true)).toEqual(['bsv', 'market', 'browser', 'feed', 'chat']);
    // UK (and a store build, whose order already has Media in the slot).
    expect(visibleTabs(false)).toEqual(['bsv', MARKET_STAND_IN, 'browser', 'feed', 'chat']);
    expect(visibleTabs(false, ['bsv', 'media', 'browser', 'feed', 'chat'])).toHaveLength(TAB_COUNT);
    expect(visibleTabs(false)[2]).toBe('browser');
  });

  test('Media lights its own tab only where it is on the bar', () => {
    expect(MARKET_STAND_IN).toBe('media');
    expect(tabFor('media', false)).toBe('media');
    expect(tabFor('media', true)).toBe('bsv');
    expect(routeFor('media', false)).toBe('/m/media');
  });
});
