import { describe, expect, test } from 'bun:test';
import type { ChatRoom } from './messages';
import type { RoomPage } from '../spaces/invite';
import { toPublic, toRouter } from '../url/publicUrl';
import { findLinkedRoom } from './roomLink';
import { lockedForMe, roomTokenGate } from './roomGate';
import { lookupForRoom, pickRoomForToken, type TokenRoomLookup } from './tokenRooms';
import {
  CHAT_ROUTE,
  RESERVED_CHAT_PAGES,
  gatedRoomTarget,
  guestRoomRoute,
  guestRoomView,
  historyStep,
  isRoomPublicPath,
  parseChatPath,
  roomLinkKind,
  roomMatchesRef,
  roomRefFromPath,
  roomRoute,
  roomRouteFromUrl,
  roomShareUrl,
  roomSlug,
  roomUrlAction,
  wholeToRaw,
} from './roomUrl';

const ID = '7f3a9c01-e2aa-4bbb-8ccc-123456789abc'; // clean address r_6z16qk0y (roomLink.test.ts)
const room = (ticker: string, extra: Partial<ChatRoom> = {}): ChatRoom => ({
  id: ID,
  ticker,
  name: null,
  party_count: 3,
  ...extra,
});
const open = (ticker: string, visibility: 'public' | 'invite' = 'public') =>
  room(ticker, { metadata: { kind: 'open', open: { visibility } } });
const gated = (ticker: string) =>
  room(ticker, { metadata: { tokenGate: { key: 'bsv21:abc_0', symbol: 'ABC', dec: 0, minAmountRaw: '1' } } });
const dm = room('DM123', { name: '$alice ↔ $bob', party_count: 2, list_kind: 'message' });
const board = room('BCORPBOARD', { metadata: { kind: 'company' } });

type Page = Pick<RoomPage, 'ticker' | 'roomName' | 'gate' | 'entry' | 'members'>;
const page = (p: Partial<Page> = {}): Page => ({
  ticker: 'BWXTEST',
  roomName: '$BWXTEST',
  gate: null,
  entry: { kind: 'free', line: 'Free to join' },
  members: 12,
  ...p,
});

describe('parseChatPath: rooms, the list, and Chat pages first', () => {
  test('/m/chat is the list (trailing slash too); other paths are not Chat', () => {
    expect(parseChatPath('/m/chat')).toEqual({ kind: 'list' });
    expect(parseChatPath('/m/chat/')).toEqual({ kind: 'list' });
    expect(parseChatPath('/m/feed')).toBeNull();
    expect(parseChatPath('/m/chatter')).toBeNull();
    expect(parseChatPath('/chat/bwxtest')).toBeNull();
  });
  test('a room by name, any case, as typed', () => {
    expect(parseChatPath('/m/chat/bwxtest')).toEqual({ kind: 'room', ref: 'bwxtest' });
    expect(parseChatPath('/m/chat/BWXTEST')).toEqual({ kind: 'room', ref: 'BWXTEST' });
    expect(roomRefFromPath('/m/chat/BwxTest/')).toBe('BwxTest');
  });
  test('reserved Chat pages are never rooms, in any case; deeper paths are pages', () => {
    for (const name of RESERVED_CHAT_PAGES) {
      expect(parseChatPath(`/m/chat/${name}`)).toEqual({ kind: 'page', name });
      expect(parseChatPath(`/m/chat/${name.toUpperCase()}`)).toEqual({ kind: 'page', name });
    }
    expect(parseChatPath('/m/chat/bapps/x')).toEqual({ kind: 'page', name: 'bapps' });
    expect(roomRefFromPath('/m/chat/bapps')).toBeNull();
  });
  test('a room named like a Chat page is still reachable with $', () => {
    expect(parseChatPath('/m/chat/$bapps')).toEqual({ kind: 'room', ref: 'bapps' });
    expect(parseChatPath('/m/chat/%24bapps')).toEqual({ kind: 'room', ref: 'bapps' });
    expect(parseChatPath('/m/chat/$BWXTEST')).toEqual({ kind: 'room', ref: 'BWXTEST' });
  });
  test('a private room by its clean address', () => {
    expect(roomRefFromPath('/m/chat/r_6z16qk0y')).toBe('r_6z16qk0y');
  });
});

describe('roomRoute / roomShareUrl: who gets an address', () => {
  test('an open public room: /chat/<name> in lower case, and a Copy link', () => {
    expect(roomLinkKind(open('BWXTEST'))).toBe('public');
    expect(roomRoute(open('BWXTEST'))).toBe('/m/chat/bwxtest');
    expect(roomShareUrl(open('BWXTEST'))).toBe('https://web.bwalletx.com/chat/bwxtest');
  });
  test('a holders room (token gate, or opened from a token row before its metadata loads) is public', () => {
    expect(roomShareUrl(gated('BWXTEST'))).toBe('https://web.bwalletx.com/chat/bwxtest');
    expect(roomShareUrl(room('BWXTEST', { metadata: null }), true)).toBe('https://web.bwalletx.com/chat/bwxtest');
  });
  test('a public room and a holders room of the same project each get their own address', () => {
    expect(roomShareUrl(open('BWXTEST'))).not.toBe(roomShareUrl(gated('BWXTESTHOLDERS')));
    expect(roomShareUrl(gated('BWXTESTHOLDERS'))).toBe('https://web.bwalletx.com/chat/bwxtestholders');
  });
  test('a room named like a Chat page gets the $ form', () => {
    expect(roomSlug('BAPPS')).toBe('$bapps');
    expect(roomRoute(open('BAPPS'))).toBe('/m/chat/$bapps');
    expect(roomShareUrl(open('BAPPS'))).toBe('https://web.bwalletx.com/chat/$bapps');
    expect(roomRefFromPath(roomRoute(open('BAPPS'))!)).toBe('bapps');
  });
  test('private rooms: their clean address (not the name) and no Copy link', () => {
    expect(roomLinkKind(open('SECRET', 'invite'))).toBe('private');
    expect(roomRoute(open('SECRET', 'invite'))).toBe('/m/chat/r_6z16qk0y');
    expect(roomShareUrl(open('SECRET', 'invite'))).toBeNull();
    expect(roomRoute(board)).toBe('/m/chat/r_6z16qk0y');
    expect(roomShareUrl(board)).toBeNull();
    // A stub with no real id has no address at all.
    expect(roomRoute({ ...board, id: 'BCORPBOARD' })).toBeNull();
  });
  test('1:1s never get an address', () => {
    expect(roomLinkKind(dm)).toBe('none');
    expect(roomRoute(dm)).toBeNull();
    expect(roomShareUrl(dm)).toBeNull();
    expect(roomRoute(room('X', { metadata: { kind: 'direct' } }))).toBeNull();
  });
  test('the room on show matches its address in any form', () => {
    expect(roomMatchesRef(open('BWXTEST'), 'bwxtest')).toBe(true);
    expect(roomMatchesRef(open('BWXTEST'), 'BWXTEST')).toBe(true);
    expect(roomMatchesRef(board, 'r_6z16qk0y')).toBe(true);
    expect(roomMatchesRef(open('BWXTEST'), 'other')).toBe(false);
    expect(roomMatchesRef(open('BWXTEST'), null)).toBe(false);
  });
});

describe('the web address bar (url/publicUrl.ts) and the web build', () => {
  test('/m/chat/<room> ↔ /chat/<room>, /m/chat/bapps unchanged', () => {
    expect(toPublic('/m/chat/bwxtest', '')).toBe('/chat/bwxtest');
    expect(toRouter('/chat/bwxtest', '')).toBe('/m/chat/bwxtest');
    expect(toRouter('/chat/BWXTEST', '')).toBe('/m/chat/BWXTEST');
    expect(toPublic('/m/chat/$bapps', '')).toBe('/chat/$bapps');
    expect(toRouter('/chat/$bapps', '')).toBe('/m/chat/$bapps');
    expect(toPublic('/m/chat/bapps', '?room=BRADIO')).toBe('/chat/bapps?room=BRADIO');
    expect(toRouter('/chat/bapps', '')).toBe('/m/chat/bapps');
  });
  test('isRoomPublicPath: rooms only, not the list or Chat pages', () => {
    expect(isRoomPublicPath('/chat/bwxtest')).toBe(true);
    expect(isRoomPublicPath('/chat/bwxtest?x=1')).toBe(true);
    expect(isRoomPublicPath('/chat')).toBe(false);
    expect(isRoomPublicPath('/chat/bapps')).toBe(false);
    expect(isRoomPublicPath('/wallet')).toBe(false);
  });
  test('the guest start route for /chat/<room>', () => {
    expect(guestRoomRoute('/chat/BWXTEST')).toBe('/m/chat/bwxtest');
    expect(guestRoomRoute('/chat/bwxtest/')).toBe('/m/chat/bwxtest');
    expect(guestRoomRoute('/chat/$bapps')).toBe('/m/chat/$bapps');
    expect(guestRoomRoute('/chat/r_6z16qk0y')).toBe('/m/chat/r_6z16qk0y');
    expect(guestRoomRoute('/chat')).toBeNull();
    expect(guestRoomRoute('/chat/bapps')).toBeNull();
    expect(guestRoomRoute('/names')).toBeNull();
  });
});

describe('roomUrlAction: what /chat/<room> does for a signed-in viewer', () => {
  test('a member goes straight in (open room, private room, holders room, 1:1 via DMs)', () => {
    expect(roomUrlAction('bwxtest', open('BWXTEST'), null, true)).toEqual({ kind: 'open' });
    expect(roomUrlAction('r_6z16qk0y', board, null, true)).toEqual({ kind: 'open' });
    expect(roomUrlAction('bwxtest', gated('BWXTEST'), null, true)).toEqual({
      kind: 'token-room',
      room: gated('BWXTEST'),
      gate: { key: 'bsv21:abc_0', symbol: 'ABC', dec: 0, minRaw: '1' },
    });
    expect(roomUrlAction('dm123', dm, null, true)).toEqual({ kind: 'dm', ticker: 'DM123' });
  });
  test('a non-member of an open public room joins it', () => {
    expect(roomUrlAction('bwxtest', null, page(), true)).toEqual({
      kind: 'join',
      ticker: 'BWXTEST',
      name: '$BWXTEST',
      members: 12,
    });
  });
  test('a gated room I am not in: that room, against its own gate (opens if held, else its lock)', () => {
    const g = page({ gate: { key: 'bsv21:abc_0', kind: 'bsv21', id: 'abc_0', symbol: 'ABC' } });
    expect(roomUrlAction('bwxtest', null, g, true)).toEqual({
      kind: 'gated',
      ticker: 'BWXTEST',
      name: '$BWXTEST',
      members: 12,
      key: 'bsv21:abc_0',
      symbol: 'ABC',
      min: null,
    });
    // Store edition: no token rooms, its note instead.
    expect(roomUrlAction('bwxtest', null, g, false)).toEqual({ kind: 'gated-note' });
  });
  test('a listed members-only room: bChatX explains', () => {
    expect(roomUrlAction('bwxtest', null, page({ entry: { kind: 'members', line: 'Members only' } }), true)).toEqual({
      kind: 'door',
      path: '/r/BWXTEST',
    });
  });
  test('unknown room, private room I am not in, or a ref no one could have been given: "No room called X"', () => {
    expect(roomUrlAction('nosuchroom', null, null, true)).toEqual({ kind: 'missing' });
    // Even if something answered for a private address, it never opens for a non-member.
    expect(roomUrlAction('r_6z16qk0y', null, page(), true)).toEqual({ kind: 'missing' });
    expect(roomUrlAction('<script>', null, page(), true)).toEqual({ kind: 'missing' });
  });
});

describe('guestRoomView: no open wallet (web)', () => {
  test('the room name and the way in, never messages', () => {
    expect(guestRoomView('bwxtest', undefined)).toEqual({ kind: 'lookup' });
    expect(guestRoomView('bwxtest', page())).toEqual({
      kind: 'room',
      name: '$BWXTEST',
      entry: 'Free to join',
      members: '12 members',
    });
    expect(guestRoomView('bwxtest', page({ members: 1 }))).toMatchObject({ members: '1 member' });
    expect(guestRoomView('bwxtest', page({ members: null }))).toMatchObject({ members: '' });
  });
  test('unknown and private addresses read the same', () => {
    expect(guestRoomView('nosuchroom', null)).toEqual({ kind: 'missing', name: 'nosuchroom' });
    // A private address is never looked up, so it never shows a name either.
    expect(guestRoomView('r_6z16qk0y', undefined)).toEqual({ kind: 'missing', name: 'r_6z16qk0y' });
    expect(guestRoomView('r_6z16qk0y', page())).toEqual({ kind: 'missing', name: 'r_6z16qk0y' });
  });
});

describe('historyStep: the browser Back closes a room', () => {
  test('opening a room pushes an entry', () => {
    expect(historyStep('/chat', '/chat/bwxtest', null)).toBe('push');
    expect(historyStep('/wallet', '/chat/bwxtest', null)).toBe('push');
  });
  test('leaving it for where it was opened from goes back; anywhere else replaces', () => {
    expect(historyStep('/chat/bwxtest', '/chat', { bwxRoom: true, from: '/chat' })).toBe('back');
    expect(historyStep('/chat/bwxtest', '/wallet', { bwxRoom: true, from: '/chat' })).toBe('replace');
    // Opened straight from a link (no entry of ours): replace.
    expect(historyStep('/chat/bwxtest', '/chat', null)).toBe('replace');
  });
  test('room to room, and every other move, replaces', () => {
    expect(historyStep('/chat/a', '/chat/b', { bwxRoom: true, from: '/chat' })).toBe('replace');
    expect(historyStep('/wallet', '/chat', null)).toBe('replace');
    expect(historyStep('/chat', '/chat/bapps', null)).toBe('replace');
  });
});

describe('roomRouteFromUrl: phone links and the scanner', () => {
  test('web.bwalletx.com/chat/<room> opens the room in the app', () => {
    expect(roomRouteFromUrl('https://web.bwalletx.com/chat/bwxtest')).toBe('/m/chat/bwxtest');
    expect(roomRouteFromUrl('https://web.bwalletx.com/chat/BWXTEST?x=1')).toBe('/m/chat/bwxtest');
    expect(roomRouteFromUrl('https://desktop.bwalletx.com/chat/$bapps')).toBe('/m/chat/$bapps');
  });
  test('anything else is not a room address', () => {
    expect(roomRouteFromUrl('https://web.bwalletx.com/chat')).toBeNull();
    expect(roomRouteFromUrl('https://web.bwalletx.com/chat/bapps')).toBeNull();
    expect(roomRouteFromUrl('http://web.bwalletx.com/chat/bwxtest')).toBeNull();
    expect(roomRouteFromUrl('https://evil.example/chat/bwxtest')).toBeNull();
    expect(roomRouteFromUrl('https://u:p@web.bwalletx.com/chat/bwxtest')).toBeNull();
    expect(roomRouteFromUrl('https://www.bchatx.com/r/BWXTEST')).toBeNull();
    expect(roomRouteFromUrl('not a url')).toBeNull();
    expect(roomRouteFromUrl(null)).toBeNull();
  });
  test('the list route is what Back returns to', () => {
    expect(CHAT_ROUTE).toBe('/m/chat');
  });
});

describe("a link opens exactly the room it names: one project, a public room and two holders' rooms", () => {
  // $FROG: a public room, plus two holders' rooms gated on the same token under different names and minimums.
  const KEY = 'bsv21:frog_0';
  const gate = (minAmountRaw: string) => ({ tokenGate: { key: KEY, symbol: 'FROG', dec: 2, minAmountRaw } });
  const publicRoom = room('FROG', {
    id: '11111111-0000-4000-8000-000000000001',
    metadata: { kind: 'open', open: { visibility: 'public' } },
  });
  const vip = room('FROGVIP', {
    id: '11111111-0000-4000-8000-000000000002',
    created_at: '2026-01-01T00:00:00Z',
    metadata: gate('100'),
  });
  const whales = room('FROGWHALES', {
    id: '11111111-0000-4000-8000-000000000003',
    created_at: '2026-06-01T00:00:00Z',
    metadata: gate('100000'),
  });
  const mine = [publicRoom, vip, whales];
  const frogPage = (ticker: string, roomName: string, amount: string): Page =>
    page({
      ticker,
      roomName,
      gate: { key: KEY, kind: 'bsv21', id: 'frog_0', symbol: 'FROG' },
      entry: { kind: 'token', symbol: 'FROG', amount, mode: 'hold', usd: null, line: `Hold ${amount} $FROG` },
      members: 4,
    });

  test('each room has its own address', () => {
    expect(roomShareUrl(publicRoom)).toBe('https://web.bwalletx.com/chat/frog');
    expect(roomShareUrl(vip)).toBe('https://web.bwalletx.com/chat/frogvip');
    expect(roomShareUrl(whales)).toBe('https://web.bwalletx.com/chat/frogwhales');
  });

  test('a member: the named room with its own gate, not the room the token picks', () => {
    // The token's pick would be the older VIP room; the link names WHALES.
    expect(pickRoomForToken([vip, whales])?.ticker).toBe('FROGVIP');
    const act = roomUrlAction('frogwhales', findLinkedRoom(mine, 'frogwhales'), null, true);
    expect(act).toEqual({
      kind: 'token-room',
      room: whales,
      gate: { key: KEY, symbol: 'FROG', dec: 2, minRaw: '100000' },
    });
    const vipAct = roomUrlAction('FROGVIP', findLinkedRoom(mine, 'FROGVIP'), null, true);
    expect(vipAct.kind === 'token-room' && vipAct.room.ticker).toBe('FROGVIP');
    expect(roomUrlAction('frog', findLinkedRoom(mine, 'frog'), null, true)).toEqual({ kind: 'open' });
  });

  test('not a member: the named room, its own minimum, its own lock', () => {
    const look: TokenRoomLookup = {
      key: KEY,
      room: { ticker: 'FROGVIP', name: 'Frog VIP', members: 9 },
      gate: { key: KEY, symbol: 'FROG', dec: 2, minRaw: '100' },
      heldRaw: '5000', // 50 FROG
      youAreIssuer: true, // issuer of the VIP room (the lookup's room), not of WHALES
    };
    const whalesAct = roomUrlAction('frogwhales', null, frogPage('FROGWHALES', 'Frog Whales', '1000'), true);
    expect(whalesAct).toMatchObject({
      kind: 'gated',
      ticker: 'FROGWHALES',
      name: 'Frog Whales',
      key: KEY,
      min: '1000',
    });
    if (whalesAct.kind !== 'gated') throw new Error('gated');
    const w = gatedRoomTarget(whalesAct, look.gate);
    expect(w.room.ticker).toBe('FROGWHALES');
    expect(w.gate).toEqual({ key: KEY, symbol: 'FROG', dec: 2, minRaw: '100000' });
    expect(roomTokenGate(w.room.metadata)).toEqual(w.gate);
    // 50 FROG is below WHALES' 1,000, and the VIP lookup's issuer facts don't carry over to WHALES.
    expect(lockedForMe(w.room, 'alice', look.heldRaw, lookupForRoom(look, 'FROGWHALES'))).toEqual(w.gate);

    const vipAct = roomUrlAction('frogvip', null, frogPage('FROGVIP', 'Frog VIP', '1'), true);
    if (vipAct.kind !== 'gated') throw new Error('gated');
    const v = gatedRoomTarget(vipAct, look.gate);
    expect(v.room.ticker).toBe('FROGVIP');
    expect(v.gate.minRaw).toBe('100');
    expect(lockedForMe(v.room, 'alice', look.heldRaw, lookupForRoom(look, 'FROGVIP'))).toBeNull();

    // The public room for the same project: just join it.
    expect(roomUrlAction('frog', null, page({ ticker: 'FROG', roomName: 'Frog' }), true)).toMatchObject({
      kind: 'join',
      ticker: 'FROG',
    });
  });

  test('whole-token minimums to raw', () => {
    expect(wholeToRaw('1000', 2)).toBe('100000');
    expect(wholeToRaw('2.5', 3)).toBe('2500');
    expect(wholeToRaw('1', 0)).toBe('1');
    expect(wholeToRaw('0.001', 2)).toBeNull();
    expect(wholeToRaw('0', 2)).toBeNull();
    expect(wholeToRaw('lots', 2)).toBeNull();
  });
});
