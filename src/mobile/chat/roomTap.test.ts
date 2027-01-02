import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { ChatApiError } from './api';
import { findDms, mergeContacts, filterContacts, notBlocked, typedPerson } from './contacts';
import type { ChatRoom } from './messages';
import { findTappedRoom, openTappedRoom } from './roomTap';
import { keepRoomRequest, passRoomRequest, requestRoomByTicker, takeRoomDoc, takeRoomTicker } from './segmentNav';

const dm: ChatRoom = {
  id: '1',
  ticker: 'DM-AB',
  name: '$me ↔ $alice',
  list_kind: 'message',
  party_count: 2,
} as ChatRoom;
const group: ChatRoom = { id: '2', ticker: 'BUILD', name: 'Builders', list_kind: 'room', party_count: 9 } as ChatRoom;
const offline = () => new Error('Load failed');

/** One tap with a list that answers in the given order (an Error = that load failed). */
const tap = async (
  ticker: string,
  asDm: boolean,
  loads: (ChatRoom[] | Error)[],
  { cached = null, still = () => true }: { cached?: ChatRoom[] | null; still?: () => boolean } = {},
) => {
  const did: string[] = [];
  await openTappedRoom(
    { ticker, dm: asDm },
    {
      cached: () => cached,
      load: async (fresh) => {
        did.push(fresh ? 'load fresh' : 'load');
        const r = loads.shift() ?? offline();
        if (r instanceof Error) throw r;
        return r;
      },
      open: (r) => did.push(`open ${r ? r.name : 'by ticker'}`),
      pass: (t, d) => did.push(`pass ${t} to ${d ? 'DMs' : 'rooms'}`),
      keep: (t, d) => did.push(`keep ${t} for ${d ? 'DMs' : 'rooms'}`),
      authLost: () => did.push('sign in again'),
      still,
    },
  );
  return did;
};

describe('a tapped room or DM', () => {
  test('cold start: the first load fails, the second finds it', async () => {
    expect(await tap('DM-AB', true, [offline(), [dm]])).toEqual(['load', 'load fresh', `open ${dm.name}`]);
    expect(await tap('BUILD', false, [offline(), [group]])).toEqual(['load', 'load fresh', 'open Builders']);
  });
  test('the list cannot be loaded at all: it still opens, by its ticker', async () => {
    expect(await tap('DM-AB', true, [offline(), offline()])).toEqual(['load', 'load fresh', 'open by ticker']);
  });
  test('a room I am no longer in: the list answers without it, and the server has the last word', async () => {
    expect(
      await tap('GONE', false, [
        [dm, group],
        [dm, group],
      ]),
    ).toEqual(['load', 'load fresh', 'open by ticker']);
  });
  test('a list already here opens it at once, also offline', async () => {
    expect(await tap('dm-ab', true, [], { cached: [group, dm] })).toEqual([`open ${dm.name}`]);
  });
  test('the wallet’s own list decides DM or room, whatever the notification said', async () => {
    expect(await tap('DM-AB', false, [[dm]])).toEqual(['load', 'pass DM-AB to DMs']);
    expect(await tap('BUILD', true, [[group]])).toEqual(['load', 'pass BUILD to rooms']);
  });
  test('a refused session keeps the tap for after the sign-in', async () => {
    expect(await tap('DM-AB', true, [new ChatApiError('Unauthorized', 401)])).toEqual([
      'load',
      'keep DM-AB for DMs',
      'sign in again',
    ]);
  });
  test('a newer tap wins', async () => {
    expect(await tap('DM-AB', true, [[dm]], { still: () => false })).toEqual(['load']);
  });
  test('any other refusal is a failed load, not a lost session', async () => {
    expect(await findTappedRoom('DM-AB', null, async () => Promise.reject(new ChatApiError('Busy', 503)))).toBeNull();
  });
});

describe('handing a tap to the other page', () => {
  test('keeps the document it asked for, and never replaces a newer tap', () => {
    requestRoomByTicker('DEAL', false, 'doc-1');
    expect(takeRoomTicker(true)).toBeNull();
    expect(takeRoomTicker(false)).toBe('DEAL');
    passRoomRequest('DEAL', true);
    expect(takeRoomTicker(true)).toBe('DEAL');
    expect(takeRoomDoc('DEAL')).toBe('doc-1');
    requestRoomByTicker('NEW', false);
    passRoomRequest('OLD', true);
    keepRoomRequest('OLD', true);
    expect(takeRoomTicker(true)).toBeNull();
    expect(takeRoomTicker(false)).toBe('NEW');
  });
});

describe('search in DMs', () => {
  const carol = { ...dm, id: '3', ticker: 'DM-AC', name: '$me ↔ $c4rol' } as ChatRoom;
  const people = mergeContacts(
    [
      { id: 'a', handle: 'c4rol', email: null, name: 'Carol Jones' },
      { id: 'b', handle: 'dave', email: null, name: 'Dave' },
    ],
    [{ key: '02'.padEnd(66, 'a'), name: 'Mum', avatar: null }],
    [],
    'me',
  );
  const names = (q: string) => findDms([dm, carol], q, 'me', people).map((r) => r.ticker);

  test('by handle, by full name of ours, and by the name in the address book', () => {
    expect(names('ali')).toEqual(['DM-AB']);
    expect(names('$Alice')).toEqual(['DM-AB']);
    expect(names('alice@bwalletx.com')).toEqual(['DM-AB']);
    expect(names('jones')).toEqual(['DM-AC']);
    expect(names('zzz')).toEqual([]);
    expect(names('  ')).toEqual(['DM-AB', 'DM-AC']);
  });
  test('a name at another service never finds somebody else with the same first part', () => {
    expect(names('alice@handcash.io')).toEqual([]);
  });
  test('people: by name and by full name of ours', () => {
    expect(filterContacts(people, 'mu').map((c) => c.name)).toEqual(['Mum']);
    expect(filterContacts(people, 'dave@bwalletx.com').map((c) => c.handle)).toEqual(['dave']);
  });
  test('people I blocked are not found, by handle or by their name of ours', () => {
    const blocked = { name: (h: string) => h === 'dave' || h === 'erin', key: () => false };
    const erin = { ...people[0], id: 'e', handle: null, name: 'Erin', paymail: 'erin@bwalletx.com' };
    const elsewhere = { ...erin, id: 'f', paymail: 'erin@handcash.io' };
    expect(notBlocked([erin, elsewhere], blocked).map((c) => c.id)).toEqual(['f']);
    expect(notBlocked(people, blocked).map((c) => c.name)).not.toContain('Dave');
    const page = readFileSync(resolve(import.meta.dir, 'DmsPage.tsx'), 'utf8');
    expect(page).toMatch(/filterContacts\(offered, find\)/);
    expect(page).toMatch(/typedName && !isBlocked\(typedName\)/);
  });
  test('a full name nobody listed has offers to message that person; part of a name does not', () => {
    expect(typedPerson('$erin', 'me', [dm], people)).toBe('erin');
    expect(typedPerson('Erin@bwalletx.com', 'me', [dm], people)).toBe('erin');
    expect(typedPerson('erin', 'me', [dm], people)).toBeNull();
    expect(typedPerson('erin@handcash.io', 'me', [dm], people)).toBeNull();
    expect(typedPerson('$alice', 'me', [dm], people)).toBeNull();
    expect(typedPerson('$dave', 'me', [dm], people)).toBeNull();
    expect(typedPerson('$me', 'me', [dm], people)).toBeNull();
  });
});

describe('the pages use it', () => {
  const src = (f: string) => readFileSync(resolve(import.meta.dir, f), 'utf8');
  test('both Chat pages open taps through openTappedRoom, and a failed first load offers Try again', () => {
    const chat = src('../tabs/ChatPage.tsx');
    const dms = src('DmsPage.tsx');
    expect(chat).toMatch(/openTappedRoom\(\s*\{ ticker: pushTicker, dm: false \}/);
    expect(dms).toMatch(/openTappedRoom\(\s*\{ ticker: t, dm: true \}/);
    expect(chat).toMatch(/CANT_OPEN[\s\S]{0,400}setAttempt\([\s\S]{0,200}Try again/);
    expect(chat).toMatch(/viewerIsAdmin, me, attempt\]/);
  });
  test('a tap for the room or DM already on show leaves it, and its draft, alone', () => {
    expect(src('../tabs/ChatPage.tsx')).toMatch(
      /setChannelTicker\(null\);[\s\S]{0,120}if \(openRef\.current\?\.room\.ticker\.toUpperCase\(\) !== t\) setPushTicker/,
    );
    expect(src('DmsPage.tsx')).toMatch(/cur\?\.ticker\.toUpperCase\(\) === t \? cur :/);
    // A document the tap names is offered in the open room too.
    expect(src('PendingDocBanner.tsx')).toMatch(/onRoomTicker\(\(\) => \{\s*const d = takeRoomDoc\(room\.ticker\)/);
  });
  test('a tap for another DM starts a fresh conversation', () => {
    expect(src('../tabs/ChatPage.tsx')).toMatch(/const DmConversation[\s\S]{0,120}key=\{p\.room\.ticker\}/);
  });
});
