import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IssuerInfo } from '../issuer/issuerVerify';
import type { KycSummary } from '../kyc/kyc';
import { exchangeShape } from '../region/region';
import { PUBLIC_ROOM_LABEL } from '../chat/tokenTalkActions';
import { UkDirectory, UkTokenCardView } from './UkTokenCard';
import {
  CONTACT_ISSUER_LABEL,
  UK_DIRECTORY_LINE,
  UK_EXCHANGE_TABS,
  UK_MARKET_CATEGORIES,
  UNKNOWN_ISSUER_LINE,
  VERIFY_ID_LABEL,
  directoryOrder,
  fungibility,
  issuerContact,
  issuerHandle,
  itemView,
  tradeAllowed,
  type IssuerContact,
} from './ukShape';

// The UK Exchange (CEO ruling bitcoin-corp/legal/RULING-2026-12-04-BWALLETX-UK-EXCHANGE-FINAL-SHAPE.md).

const NOW = Date.parse('2026-12-09T12:00:00Z');
const kyc = (over: Partial<KycSummary> = {}): KycSummary => ({
  verified: true,
  over18: 'true',
  country: 'GB',
  level: 2,
  issuedAt: '2026-06-01T00:00:00Z',
  expiresAt: '2027-06-01T00:00:00Z',
  serialNumber: 's1',
  certifier: '02ab',
  ...over,
});
const issuer = (over: Partial<IssuerInfo> = {}): IssuerInfo => ({
  tokenId: 'abc_0',
  status: 'verified',
  identityKey: '02cd',
  handle: 'vexvoid',
  at: NOW,
  ...over,
});

describe('fungibility: one place decides', () => {
  test('1-of-1 NFTs, names and collections are non-fungible', () => {
    expect(fungibility({ kind: 'nft' })).toBe('non-fungible');
    expect(fungibility({ kind: 'name' })).toBe('non-fungible');
    expect(fungibility({ kind: 'collection' })).toBe('non-fungible');
  });
  test('tokens are fungible; tickets and editions only become non-fungible with a serial or number', () => {
    expect(fungibility({ kind: 'token' })).toBe('fungible');
    expect(fungibility({ kind: 'ticket', serial: false })).toBe('fungible');
    expect(fungibility({ kind: 'ticket', serial: true })).toBe('non-fungible');
    expect(fungibility({ kind: 'edition', numbered: false })).toBe('fungible');
    expect(fungibility({ kind: 'edition', numbered: true })).toBe('non-fungible');
  });
  test('anything with a revenue or profit share is a security question', () => {
    expect(fungibility({ kind: 'share' })).toBe('security');
  });
});

describe('itemView', () => {
  test('a fungible token in the UK: directory only, no price, no buy or sell, no market stats', () => {
    const v = itemView('uk', { kind: 'token' });
    expect(v).toEqual({ hidden: false, directory: true, prices: false, trade: false, marketStats: false });
    expect(tradeAllowed('uk', { kind: 'token' })).toBe(false);
    expect(tradeAllowed('uk', { kind: 'ticket', serial: false })).toBe(false);
  });
  test('an NFT or a name in the UK trades normally, with prices and stats', () => {
    for (const item of [{ kind: 'nft' }, { kind: 'name' }] as const) {
      expect(itemView('uk', item)).toEqual({
        hidden: false,
        directory: false,
        prices: true,
        trade: true,
        marketStats: true,
      });
      expect(tradeAllowed('uk', item)).toBe(true);
    }
  });
  test('editions, collections and serial tickets trade in the UK without floor, % change or trending', () => {
    for (const item of [
      { kind: 'edition', numbered: true },
      { kind: 'collection' },
      { kind: 'ticket', serial: true },
    ] as const) {
      const v = itemView('uk', item);
      expect(v.trade && v.prices).toBe(true);
      expect(v.marketStats).toBe(false);
    }
  });
  test('a share is not on the UK Exchange at all', () => {
    expect(itemView('uk', { kind: 'share' }).hidden).toBe(true);
  });
  test("'full' is the Exchange as it was; 'off' shows nothing", () => {
    expect(itemView('full', { kind: 'token' })).toEqual({
      hidden: false,
      directory: false,
      prices: true,
      trade: true,
      marketStats: true,
    });
    expect(itemView('off', { kind: 'nft' }).hidden).toBe(true);
    expect(tradeAllowed('off', { kind: 'nft' })).toBe(false);
  });
  test('the shape comes from the region: UK and unknown get the UK shape (fail closed)', () => {
    expect(exchangeShape('allowed', true)).toBe('full');
    expect(exchangeShape('uk', true)).toBe('uk');
    expect(exchangeShape('unknown', true)).toBe('uk');
    expect(exchangeShape('checking', true)).toBe('uk');
    expect(exchangeShape('allowed', false)).toBe('off');
  });
  // bApps and Games are back since 24 Dec 2026 (RB: "where have all our other tabs gone?"), as apps: they open the app or
  // the game, and a token of theirs opens its UkTokenCard. Vouchers open bVoucherX. None of them shows a token price.
  test('UK tabs and categories leave out swaps, launchpads, platforms, memepool, orders, tickets and contracts', () => {
    for (const t of ['swap', 'launchpad', 'launch', 'platforms', 'memepool', 'orders', 'movies'])
      expect(UK_EXCHANGE_TABS.has(t)).toBe(false);
    for (const c of ['tickets', 'contracts', 'curve', 'launchpad']) expect(UK_MARKET_CATEGORIES.has(c)).toBe(false);
    for (const c of ['vouchers', 'games', 'bapps']) expect(UK_MARKET_CATEGORIES.has(c)).toBe(true);
    expect(UK_MARKET_CATEGORIES.has('tokens')).toBe(true);
    expect(UK_MARKET_CATEGORIES.has('names')).toBe(true);
  });
});

describe('Contact the issuer', () => {
  test('a KYC-verified over-18 gets the contact action with the issuer handle', () => {
    expect(issuerContact(issuer(), kyc(), NOW)).toEqual({ kind: 'contact', handle: 'vexvoid' });
    expect(issuerContact(issuer({ handle: '$VexVoid' }), kyc(), NOW)).toEqual({ kind: 'contact', handle: 'vexvoid' });
  });
  test('no issuer, an unverified issuer or no handle: no action at all', () => {
    expect(issuerContact(null, kyc(), NOW)).toEqual({ kind: 'none' });
    expect(issuerContact(issuer({ status: 'unverified' }), kyc(), NOW)).toEqual({ kind: 'none' });
    expect(issuerContact(issuer({ status: 'unknown' }), kyc(), NOW)).toEqual({ kind: 'none' });
    expect(issuerContact(issuer({ handle: null }), kyc(), NOW)).toEqual({ kind: 'none' });
    expect(issuerContact(issuer({ handle: 'not a handle!' }), kyc(), NOW)).toEqual({ kind: 'none' });
  });
  test('a first-party token opens a chat with $bcorp (CEO, 9 Dec 2026), on the same KYC and over-18 rule', () => {
    expect(issuerContact(issuer({ official: 'bCorp', handle: null }), kyc(), NOW)).toEqual({
      kind: 'contact',
      handle: 'bcorp',
    });
    expect(issuerContact(issuer({ official: 'bCorp' }), null, NOW)).toEqual({ kind: 'verify' });
    expect(issuerContact(issuer({ official: 'bCorp' }), kyc({ over18: 'false' }), NOW)).toEqual({ kind: 'none' });
    expect(issuerContact(issuer({ official: 'bCorp', status: 'unverified' }), kyc(), NOW)).toEqual({ kind: 'none' });
    expect(issuerHandle(issuer({ official: 'bCorp' }))).toBe('bcorp');
  });

  test('not verified, expired or age unknown: the neutral way to ID verification', () => {
    expect(issuerContact(issuer(), null, NOW)).toEqual({ kind: 'verify' });
    expect(issuerContact(issuer(), kyc({ expiresAt: '2026-01-01T00:00:00Z' }), NOW)).toEqual({ kind: 'verify' });
    expect(issuerContact(issuer(), kyc({ over18: 'unknown' }), NOW)).toEqual({ kind: 'verify' });
    expect(issuerContact(issuer(), kyc({ verified: false }), NOW)).toEqual({ kind: 'verify' });
  });
  test('a verified under-18: nothing (verifying again would not change it)', () => {
    expect(issuerContact(issuer(), kyc({ over18: 'false' }), NOW)).toEqual({ kind: 'none' });
  });
});

describe('UkTokenCardView', () => {
  const render = (contact: IssuerContact | null, over: Partial<Parameters<typeof UkTokenCardView>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(UkTokenCardView, {
        tokenId: 'abc_0',
        ticker: 'VEX',
        icon: null,
        contact,
        onContact: () => undefined,
        onVerify: () => undefined,
        onRoom: () => undefined,
        ...over,
      }),
    );
  test('no price, Buy, Sell or offer on any variant', () => {
    for (const c of [null, { kind: 'none' }, { kind: 'verify' }, { kind: 'contact', handle: 'vexvoid' }] as const) {
      const html = render(c);
      expect(html).toContain('$VEX');
      expect(html).toContain('title="abc_0"');
      expect(html).toContain('Copy token ID');
      expect(html).toContain(PUBLIC_ROOM_LABEL);
      expect(html).toContain('Directory listing.');
      expect(html).not.toMatch(/\bBuy\b|\bSell\b|\boffer\b|\$\d|sats|Floor|24h|%/);
    }
  });
  test('"Message issuer" only for the contact case; "Verify your ID" only for verify', () => {
    expect(render({ kind: 'contact', handle: 'vexvoid' })).toContain(CONTACT_ISSUER_LABEL);
    expect(render({ kind: 'contact', handle: 'vexvoid' })).not.toContain(VERIFY_ID_LABEL);
    expect(render({ kind: 'verify' })).toContain(VERIFY_ID_LABEL);
    expect(render({ kind: 'verify' })).not.toContain(CONTACT_ISSUER_LABEL);
    for (const c of [null, { kind: 'none' }] as const) {
      expect(render(c)).not.toContain(CONTACT_ISSUER_LABEL);
      expect(render(c)).not.toContain(VERIFY_ID_LABEL);
    }
  });
  test('an issuer we cannot name: one plain line by the room button, and no "Unverified issuer" badge', () => {
    const badge = createElement('i', null, 'Unverified issuer');
    const html = render({ kind: 'none' }, { issuerUnknown: true, issuerBadge: badge });
    expect(html).toContain(UNKNOWN_ISSUER_LINE);
    expect(html.indexOf(UNKNOWN_ISSUER_LINE)).toBeLessThan(html.indexOf(PUBLIC_ROOM_LABEL));
    expect(html).not.toContain('Unverified issuer');
    expect(render({ kind: 'verify' }, { issuerBadge: createElement('i', null, 'Issued by $vex') })).toContain('$vex');
  });
  test('the full id is not printed; it is a title and a tap copies it', () => {
    const id = `${'7f'.repeat(32)}_0`;
    const html = render({ kind: 'none' }, { tokenId: id });
    expect(html).toContain('Token ID');
    expect(html.split(id)).toHaveLength(2);
  });
  test('every button is at least 44px tall', () => {
    const html = render({ kind: 'contact', handle: 'vexvoid' }, { onBack: () => undefined });
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBe(4);
    for (const b of buttons) expect(b).toMatch(/min-h-11|h-11/);
  });
  test('the directory line names no price or trade action', () => {
    expect(UK_DIRECTORY_LINE).not.toMatch(/\bBuy\b|\bSell\b|offer/);
  });
});

describe('UkDirectory rows', () => {
  const rows = [
    { id: `${'a'.repeat(64)}_0`, title: '$VEX', icon: null },
    { id: `${'b'.repeat(64)}_0`, title: '$@', icon: null },
  ];
  const html = (issuerAction?: (id: string) => ReturnType<typeof createElement>) =>
    renderToStaticMarkup(
      createElement(UkDirectory, { rows, onOpen: () => undefined, onRoom: () => undefined, issuerAction }),
    );
  test('each row has its own 44px public room button, beside the row button and never inside it', () => {
    const h = html();
    expect(h).toContain('aria-label="Public room about $VEX"');
    expect(h).toContain('aria-label="Public room about $@"');
    expect(h).toMatch(/aria-label="Public room about \$VEX"[^>]*h-11 w-11/);
    expect(h).not.toMatch(/<button(?:(?!<\/button>).)*<button/s);
    expect(h).not.toMatch(/\bBuy\b|\bSell\b|\boffer\b|sats|Floor|24h|%/i);
  });
  test('the issuer button shows only where the page passes one', () => {
    expect(html()).not.toContain('issuer-here');
    expect(html(() => createElement('i', null, 'issuer-here')).split('issuer-here')).toHaveLength(3);
  });
});

test('the directory is alphabetical, ignoring a leading $', () => {
  const rows = [{ title: '$ZED' }, { title: 'alpha' }, { title: '$Beta' }, { title: '$10X' }, { title: '$2X' }];
  expect(directoryOrder(rows).map((r) => r.title)).toEqual(['$2X', '$10X', 'alpha', '$Beta', '$ZED']);
});
