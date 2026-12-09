import { describe, expect, test } from 'bun:test';
import {
  ASK_B_ROUTE,
  ASK_B_TAB,
  MARKET_STAND_IN,
  opensWalletNfts,
  routeFor,
  TAB_COUNT,
  TAB_ORDER,
  tabFor,
  visibleTabs,
} from './tabs';
import { exchangeShape, exchangeTabShown, type RegionStatus } from '../region/region';
import { readFileSync } from 'fs';

describe('mobile tabs', () => {
  test('bottom bar order: Wallet · Exchange · b · Feed · Chat, the b (Ask b) in the centre', () => {
    expect(TAB_ORDER).toEqual(['bsv', 'market', 'askb', 'feed', 'chat']);
    expect(TAB_ORDER[2]).toBe(ASK_B_TAB);
    expect(TAB_ORDER).not.toContain('browser');
  });

  test('the centre b opens Ask b', () => {
    expect(ASK_B_ROUTE).toBe('/m/ask-b');
    expect(routeFor('askb')).toBe('/m/ask-b');
    expect(tabFor('askb')).toBe('askb');
  });

  test('Apps is off the bar, but old browser ids still open the Apps page and light no bar tab', () => {
    expect(routeFor('browser')).toBe('/browser');
    expect(tabFor('browser')).toBe('browser');
    expect(visibleTabs(true)).not.toContain(tabFor('browser'));
  });

  test('the bar draws our gold b for the centre tab, not a lucide icon', () => {
    const bar = readFileSync(new URL('./BottomMenu.tsx', import.meta.url), 'utf8');
    expect(bar).toMatch(/askb: \{ label: 'Ask b', icon: LayoutGrid, glyph: true \}/);
    expect(bar).toContain('glyph={t.glyph ? <BTabGlyph selected={active === t.id} /> : undefined}');
    const glyph = readFileSync(new URL('./BTabGlyph.tsx', import.meta.url), 'utf8');
    expect(glyph).toContain("'M45 12V44.5A33 33 0 1 1 27 72V30L45 12ZM60 57A15 15 0 1 0 60.01 57Z'");
  });

  test('five tabs, Wallet · Exchange · b · Feed · Chat, in every region (the UK gets the UK shape inside)', () => {
    for (const s of ['allowed', 'uk', 'unknown', 'checking'] as RegionStatus[]) {
      const shown = exchangeTabShown(exchangeShape(s));
      expect(shown).toBe(true);
      expect(visibleTabs(shown)).toEqual(['bsv', 'market', 'askb', 'feed', 'chat']);
      expect(tabFor('market', shown)).toBe('market');
      expect(routeFor('market', shown)).toBe('/m/exchange');
    }
  });

  test('a build without the Exchange (store editions): Wallet · Media · b · Feed · Chat', () => {
    for (const s of ['allowed', 'uk', 'unknown', 'checking'] as RegionStatus[]) {
      const shown = exchangeTabShown(exchangeShape(s, false));
      expect(shown).toBe(false);
      expect(visibleTabs(shown)).toEqual(['bsv', 'media', 'askb', 'feed', 'chat']);
      expect(routeFor('market', shown)).toBe('/bsv-wallet');
    }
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

  test('always five tabs: no Exchange swaps its tab for Media, it never drops it', () => {
    expect(TAB_COUNT).toBe(5);
    expect(TAB_ORDER).toHaveLength(TAB_COUNT);
    expect(visibleTabs(true)).toEqual(['bsv', 'market', 'askb', 'feed', 'chat']);
    // A store build, whose order already has Media in the slot.
    expect(visibleTabs(false)).toEqual(['bsv', MARKET_STAND_IN, 'askb', 'feed', 'chat']);
    expect(visibleTabs(false, ['bsv', 'media', 'askb', 'feed', 'chat'])).toHaveLength(TAB_COUNT);
    expect(visibleTabs(false)[2]).toBe('askb');
  });

  test('Media lights its own tab only where it is on the bar', () => {
    expect(MARKET_STAND_IN).toBe('media');
    expect(tabFor('media', false)).toBe('media');
    expect(tabFor('media', true)).toBe('bsv');
    expect(routeFor('media', false)).toBe('/m/media');
  });
});
