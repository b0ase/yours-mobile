import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BAPPS } from '../bapps';
import type { IssuerInfo } from '../issuer/issuerVerify';
import { UkAppsView } from '../market/UkApps';
import { ukAppLine, ukApps } from '../market/ukAppList';
import { storeBannedWord } from '../storeBuild';
import { BchatClient, ChatApiError } from './api';
import { requestPublicRoom, takePublicRoom } from './nav';
import { classifyRoom } from './roomClass';
import { parseLinkedToken } from './linkedToken';
import { takeChatSegment } from './segmentNav';
import { normOutpoint, tokenKey } from './tokenRooms';
import { TokenTalkView } from './TokenTalk';
import { issuerIsUnknown } from './tokenTalkActions';
import { isTextOnlyRoom } from './openRooms';

/** A token's public room (chat/TokenTalk.tsx): one room per exact token id, which bit-sign makes on a tap. */

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const ID = `${'7f'.repeat(32)}_0`;

type Call = { method: string; url: string; body?: unknown };
const client = (status: number, data: unknown) => {
  const calls: Call[] = [];
  const c = new BchatClient(async (r: Call) => {
    calls.push(r);
    return { status, data };
  });
  (c as unknown as { session: unknown }).session = { token: 't', handle: 'me' };
  return { c, calls };
};

describe('opening it', () => {
  test('asks by the exact token id, never by symbol', async () => {
    const { c, calls } = client(200, { ok: true, ticker: 'T7F7F7F7F7F7F', name: 'About $VEX (7f7f7f…7f7f_0)' });
    expect(await c.openTokenPublicRoom(ID)).toEqual({ ticker: 'T7F7F7F7F7F7F', name: 'About $VEX (7f7f7f…7f7f_0)' });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toEndWith('/api/bitsign/rooms/token-public');
    expect(calls[0].body).toEqual({ key: `bsv21:${ID}` });
  });
  test('one key per token, however the id is written (bit-sign builds the same one)', async () => {
    for (const id of [
      ID,
      ID.toUpperCase(),
      ID.replace('_0', '.0'),
      ID.replace('_0', '_00'),
      ID.replace('_0', '.000'),
    ]) {
      expect(tokenKey('bsv21', id)).toBe(`bsv21:${ID}`);
      const { c, calls } = client(200, { ticker: 'T', name: null });
      await c.openTokenPublicRoom(id);
      expect(calls[0].body).toEqual({ key: `bsv21:${ID}` });
    }
    expect(normOutpoint(ID.replace('_0', '_010'))).toBe(ID.replace('_0', '_10'));
  });
  test('something that is not a token id never reaches the server', async () => {
    const { c, calls } = client(200, {});
    await expect(c.openTokenPublicRoom('$VEX')).rejects.toBeInstanceOf(ChatApiError);
    expect(calls).toHaveLength(0);
  });
  test('a server without the route says so plainly; its own reasons are shown as they are', async () => {
    await expect(client(404, '<html>').c.openTokenPublicRoom(ID)).rejects.toThrow('Public rooms are not ready yet');
    await expect(client(404, { error: 'That is not a BSV-21 token.' }).c.openTokenPublicRoom(ID)).rejects.toThrow(
      'That is not a BSV-21 token.',
    );
  });
});

describe('the hand-off to Chat', () => {
  afterEach(() => void (takePublicRoom(), takeChatSegment()));
  test('is taken once, on the Chatrooms page', () => {
    requestPublicRoom(ID);
    expect(takeChatSegment()).toBe('rooms');
    expect(takePublicRoom()).toBe(ID);
    expect(takePublicRoom()).toBeNull();
  });
  test('Chat opens it as an open room: no token entry, so no trading button in its header', () => {
    const page = src('../tabs/ChatPage.tsx');
    const take = page.slice(
      page.indexOf('const id = takePublicRoom();'),
      page.indexOf('// A tapped push notification (src'),
    );
    expect(take).toContain('client.openTokenPublicRoom(id)');
    expect(take).toContain('openOpenRoom(stubRoom(r.ticker, r.name, { metadata }))');
    // The header's Market button needs a token entry and a visitor outside the UK; openOpenRoom sets entry: null.
    expect(page).toContain("MARKET_ENABLED && market && open.entry?.key.startsWith('bsv21:')");
    expect(page).toContain('setOpen({ room, entry: null, joinSpace, draft });');
  });
  test('it is text only: no attach, edit, reaction or Space buttons; every other room keeps them', () => {
    expect(isTextOnlyRoom({ metadata: { kind: 'open', publicToken: { key: `bsv21:${ID}` } } })).toBe(true);
    expect(isTextOnlyRoom({ metadata: { kind: 'open' } })).toBe(false);
    expect(isTextOnlyRoom({ metadata: { kind: 'token-gate', tokenGate: { key: `bsv21:${ID}` } } })).toBe(false);
    const page = src('../tabs/ChatPage.tsx');
    expect(page).toContain('uploads={!mustPay(charge) && !textOnly}');
    expect(page).toContain('isPrivateB(acting) || isEphemeral(acting) || textOnly');
    expect(page).toMatch(/onEdit=\{\s*!textOnly &&/);
    expect(page.match(/!textOnly && \(BSPACES_ENABLED \|\| roomSpacesAllowed\(room\)\)/g)).toHaveLength(2);
  });
  test('its metadata reads as a public room, with no linked-token (trading) chip', () => {
    const metadata = {
      kind: 'open',
      open: { visibility: 'public', closed_at: null },
      policy: { join_mode: 'open', discoverable: true },
      publicToken: { key: `bsv21:${ID}`, id: ID, symbol: 'VEX' },
    };
    expect(classifyRoom({ name: 'About $VEX (7f7f7f…7f7f_0)', party_count: 2, metadata })).toEqual({
      kind: 'room',
      visibility: 'public',
      symbol: null,
    });
    expect(parseLinkedToken(metadata)).toBeNull();
    expect(src('./LinkedTokenChip.tsx')).toContain('if (!MARKET_ENABLED || !market || !token) return null;');
  });
});

describe('the token page', () => {
  const noop = () => undefined;
  const view = (over: Partial<Parameters<typeof TokenTalkView>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(TokenTalkView, {
        contact: { kind: 'none' },
        issuerUnknown: false,
        onRoom: noop,
        onContact: noop,
        onVerify: noop,
        ...over,
      }),
    );
  test('always offers the public room, and never calls it the issuer’s or official', () => {
    for (const h of [view(), view({ issuerUnknown: true }), view({ contact: null })]) {
      expect(h).toContain('Open the public room');
      expect(h).not.toMatch(/issuer’s room|official|verified room|\boffer\b/i);
    }
  });
  test('the holders room comes with it only when passed', () => {
    expect(view({ holdersRoom: createElement('b', null, 'holders') })).toContain('holders');
  });
  test('"can’t tell" is for a finished check, not one still loading', () => {
    const info = (status: IssuerInfo['status']) => ({ tokenId: ID, status, at: 0 }) as IssuerInfo;
    expect(issuerIsUnknown(null)).toBe(false);
    expect(issuerIsUnknown(info('verified'))).toBe(false);
    expect(issuerIsUnknown(info('unverified'))).toBe(true);
    expect(issuerIsUnknown(info('unknown'))).toBe(true);
  });
  test('it is on the token page in every region, and each kind of row has the icon', () => {
    const market = src('../market/MarketPage.tsx');
    expect(market).toContain("{room.ref.kind === 'bsv21' && !ticketPage && <TokenTalk tokenId={room.ref.id} />}");
    expect(market.match(/\{roomIcon\(r\)\}/g)).toHaveLength(3);
    expect(src('../exchange/TradeView.tsx')).toContain('<TokenTalk tokenId={id} />');
    expect(src('../exchange/TokenBoard.tsx')).toContain('<PublicRoomIcon');
    expect(src('../games/GamesMarket.tsx')).toContain('<PublicRoomIcon');
  });
});

describe('Market tiles', () => {
  const market = src('../market/MarketPage.tsx');
  test('Vouchers opens bVoucherX, and is not in a store build', () => {
    expect(src('../market/vouchersUrl.ts')).toContain("export const VOUCHERS_URL = 'https://bvoucherx.com/market';");
    // The wide Market has it too, beside Games and bApps.
    const wide = src('../exchange/ExchangePage.tsx');
    expect(wide).toMatch(/\.\.\.\(MARKET_ENABLED \? \[\{ id: 'vouchers', label: 'Vouchers', url: VOUCHERS_URL/);
    expect(wide).toContain("view.tab === 'games' && (");
    expect(wide).toContain("view.tab === 'bapps' && <UkApps />");
    expect(market).toMatch(/\.\.\.\(MARKET_ENABLED \? \[\{ id: 'vouchers'/);
    expect(market).toContain('if (c.url) return void openDappBrowser(c.url);');
  });
  test('UK Games shows the games and token names, with no floor', () => {
    expect(market).toContain('uk={uk} />');
    const games = src('../games/GamesMarket.tsx');
    expect(games).toMatch(/\{uk \? null : isDirectoryOnly/);
    expect(games).toContain('uk ? directoryOrder(gameTokens) : gameTokens');
  });
  test('UK bApps are apps only: no $name, price, "not launched", restricted app or trading line', () => {
    const apps = ukApps();
    expect(apps.length).toBeGreaterThan(10);
    expect(apps.some((a) => a.privateOnly || a.restricted)).toBe(false);
    expect(ukApps(BAPPS).map((a) => a.name)).not.toContain('bSharesX');
    expect(apps.map((a) => a.name)).not.toContain('bExchange');
    for (const a of apps) expect(storeBannedWord(ukAppLine(a))).toBeNull();
    const h = renderToStaticMarkup(createElement(UkAppsView, { apps, onOpen: () => undefined }));
    expect(h).not.toMatch(/\$b|Not launched|Floor|sats|\bBuy\b|\bSell\b/);
  });
});
