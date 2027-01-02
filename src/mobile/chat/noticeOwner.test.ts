import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { miniDom } from '../../testing/miniDom';
import { LEGACY_SESSION_KEY, setChatAccount } from './chatAccount';
import { ChatApiError } from './api';
import { openTappedRoom } from './roomTap';
import { onNoticeForAnother } from './noticeOwner';
import { keepRoomRequest, requestRoomByTicker, takeRoomDoc, takeRoomTicker } from './segmentNav';

let dom: ReturnType<typeof miniDom>;
let said: string[] = [];
let off = () => {};
beforeAll(() => {
  dom = miniDom();
  off = onNoticeForAnother((w) => said.push(w));
});
afterEach(() => {
  setChatAccount(null);
  takeRoomTicker(false);
  said = [];
});
afterAll(async () => {
  off();
  await dom.restore();
});
const signedIn = (account: string, handle: string) =>
  localStorage.setItem(`${LEGACY_SESSION_KEY}:${account}`, JSON.stringify({ token: 't', handle }));

test('a notice kept for the next sign-in opens under the account it was for', () => {
  signedIn('acct-1', 'sam');
  setChatAccount('acct-1');
  requestRoomByTicker('BUILD', false, 'doc-1');
  expect(takeRoomTicker(false)).toBe('BUILD');
  // The session was refused: put back, and the sign-in takes it again.
  localStorage.clear();
  keepRoomRequest('BUILD', false);
  expect(takeRoomTicker(false)).toBe('BUILD');
  expect(takeRoomDoc('BUILD')).toBe('doc-1');
  expect(said).toEqual([]);
});

test('under another account it doesn’t open, and says whose it is', () => {
  signedIn('acct-1', 'sam');
  setChatAccount('acct-1');
  requestRoomByTicker('BUILD', false, 'doc-1');
  takeRoomTicker(false);
  setChatAccount('acct-2');
  keepRoomRequest('BUILD', false);
  expect(takeRoomTicker(false)).toBeNull();
  expect(said).toEqual(['That notice is for your $sam account. Switch to it to open it.']);
  expect(takeRoomDoc('BUILD')).toBeNull();
  // Once is enough.
  setChatAccount('acct-1');
  expect(takeRoomTicker(false)).toBeNull();
});

test('its document is not offered in another account’s room of the same name', () => {
  setChatAccount('acct-1');
  requestRoomByTicker('BUILD', false, 'doc-1');
  expect(takeRoomTicker(false)).toBe('BUILD');
  setChatAccount('acct-2');
  expect(takeRoomDoc('BUILD')).toBeNull();
});

test('the account changes while the room is being looked up: nothing opens, and it says whose it is', async () => {
  for (const answer of ['found', 'not in the list', 'refused'] as const) {
    said = [];
    signedIn('acct-1', 'sam');
    setChatAccount('acct-1');
    requestRoomByTicker('BUILD', false);
    const ticker = takeRoomTicker(false)!;
    const did: string[] = [];
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    const looking = openTappedRoom(
      { ticker, dm: false },
      {
        cached: () => null,
        load: async () => {
          await held;
          if (answer === 'refused') throw new ChatApiError('Unauthorized', 401);
          return answer === 'found' ? [{ id: '1', ticker, name: null }] : [];
        },
        open: () => did.push('open'),
        pass: () => did.push('pass'),
        keep: () => did.push('keep'),
        authLost: () => did.push('authLost'),
        drop: () => did.push('drop'),
        still: () => true,
      },
    );
    setChatAccount('acct-2');
    go();
    await looking;
    expect(did).toEqual(['drop']);
    expect(said).toEqual(['That notice is for your $sam account. Switch to it to open it.']);
  }
});

test('tapped before any account was open: it belongs to the one that opens', () => {
  requestRoomByTicker('BUILD', false);
  setChatAccount('acct-2');
  expect(takeRoomTicker(false)).toBe('BUILD');
});
