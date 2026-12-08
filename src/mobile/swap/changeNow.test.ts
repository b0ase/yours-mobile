import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  CHANGENOW_SWAP_URL,
  SWAP_CARD_ROUTE,
  SWAP_DISCLAIMER,
  SWAP_LINK_TITLE,
  isOldExtensionSwapLink,
  isOldSwapLink,
} from './changeNow';
import { toRouter } from '../url/publicUrl';

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

describe('Swap is a plain link to ChangeNOW (8 Dec 2026)', () => {
  test("the link is ChangeNOW's own exchange page with the coin pair only: no partner, affiliate or referral id", () => {
    const u = new URL(CHANGENOW_SWAP_URL);
    expect(u.protocol).toBe('https:');
    expect(u.host).toBe('changenow.io');
    expect(u.pathname).toBe('/exchange');
    expect([...u.searchParams.keys()].sort()).toEqual(['from', 'to']);
    expect(u.searchParams.get('to')).toBe('bsv');
    expect(CHANGENOW_SWAP_URL).not.toMatch(/link_id|ref|partner|affiliate|api_key|address|recipient/i);
  });

  test('the card opens that fixed URL and never adds the address or anything else to it', () => {
    const card = src('./SwapLinkCard.tsx');
    expect(card).toContain('openDappBrowser(CHANGENOW_SWAP_URL)');
    expect(card).not.toMatch(/CHANGENOW_SWAP_URL\s*\+|`\$\{CHANGENOW_SWAP_URL\}|new URL\(CHANGENOW_SWAP_URL/);
    // No in-app swap: no proxy, no quotes, no tracking.
    expect(card).not.toMatch(/bitsign\/swaps|fetch\(|localStorage/);
  });

  test('the card says what it is, offers the copy action and the separate-service line', () => {
    expect(SWAP_LINK_TITLE).toBe('Swap other coins into BSV on ChangeNOW');
    expect(SWAP_DISCLAIMER).toBe('ChangeNOW is a separate service. bWalletX doesn’t run, check or earn from swaps.');
    const card = src('./SwapLinkCard.tsx');
    expect(card).toContain('SWAP_COPY_LABEL');
    expect(card).toContain('{SWAP_DISCLAIMER}');
  });

  test('nothing in the app calls the old swap proxy any more', () => {
    for (const f of ['../wallet/BuyBsv.tsx', '../exchange/ExchangePage.tsx', '../onboarding/funnel/FunnelSheets.tsx'])
      expect(src(f)).not.toMatch(/bitsign\/swaps|swapApi|SwapFlow/);
  });
});

describe('old swap links open the card, reading nothing from them', () => {
  const Q = 'from=usdt&network=trx&amount=25&then=bsvex:%24FOO';
  test('universal link and app scheme are recognised, with or without a query', () => {
    expect(isOldSwapLink(`https://www.bwallet.space/swap?${Q}`)).toBe(true);
    expect(isOldSwapLink('https://bwallet.space/swap')).toBe(true);
    expect(isOldSwapLink(`bwalletx://swap?${Q}`)).toBe(true);
    expect(isOldSwapLink('bwalletx:///swap')).toBe(true);
  });
  test('anything else is not a swap link', () => {
    expect(isOldSwapLink('https://evil.example/swap')).toBe(false);
    expect(isOldSwapLink('http://www.bwallet.space/swap')).toBe(false);
    expect(isOldSwapLink('https://www.bwallet.space/swapx')).toBe(false);
    expect(isOldSwapLink('bwalletx://pay?x=1')).toBe(false);
    expect(isOldSwapLink('not a url')).toBe(false);
    expect(isOldSwapLink(null)).toBe(false);
    expect(isOldSwapLink(`https://www.bwallet.space/swap?${'a'.repeat(3000)}`)).toBe(false);
  });
  test('extension hash form', () => {
    expect(isOldExtensionSwapLink('/index.html', `#/swap?${Q}`)).toBe(true);
    expect(isOldExtensionSwapLink('/popup.html', '#/swap')).toBe(true);
    expect(isOldExtensionSwapLink('/index.html', '#/swapx')).toBe(false);
    expect(isOldExtensionSwapLink('/exchange', '#/swap')).toBe(false);
  });
  test('the host goes to the card route only; web /swap drops the query', () => {
    expect(SWAP_CARD_ROUTE).toBe('/m/exchange/swap');
    expect(src('./OldSwapLinkHost.tsx')).toContain('navigate(SWAP_CARD_ROUTE)');
    expect(toRouter('/swap', `?${Q}`)).toBe('/m/exchange/swap');
    expect(toRouter('/exchange/swap', '')).toBe('/m/exchange/swap');
  });
});
