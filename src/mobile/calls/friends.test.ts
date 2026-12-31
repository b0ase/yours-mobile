import { beforeEach, describe, expect, test } from 'bun:test';
import { CallsClient } from './api';
import type { Http } from '../chat/api';
import { stubGlobals } from '../../testing/stubGlobals';

const store = new Map<string, string>();
// Put back when this file ends: bun runs every file in one process.
stubGlobals({
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (!net.room && k.includes('friends')) throw new Error('QuotaExceededError');
      store.set(k, v);
    },
    removeItem: (k: string) => void store.delete(k),
  },
});
const K = (c: string) => `02${c.repeat(64)}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Row = { key: string; name: string; avatar?: string | null; updated_at?: string };

/** The server, behind the real CallsClient: one list per identity. */
const db: Record<string, Map<string, Row>> = {};
const net = { down: false, full: false, expire: false, room: true, slow: (_method: string): number => 0 };
let account = K('1');
const http: Http = async ({ method, url, headers, body }) => {
  if (net.down) throw new Error('offline');
  if (url.endsWith('/session')) {
    const { identity_key } = body as { identity_key: string };
    return {
      status: 200,
      data: { token: `t:${identity_key}`, identity_key, expires_at: new Date(Date.now() + 1e7).toISOString() },
    };
  }
  const me = headers.Authorization.slice('Bearer t:'.length);
  if (net.expire) {
    net.expire = false;
    return { status: 401, data: {} };
  }
  await wait(net.slow(method));
  if (net.down) throw new Error('offline');
  const list = (db[me] ??= new Map());
  if (method === 'GET') return { status: 200, data: { friends: [...list.values()] } };
  if (method === 'POST') {
    const f = body as Row;
    if (net.full && !list.has(f.key)) return { status: 409, data: { error: 'You can save up to 500 friends.' } };
    list.set(f.key, { ...f, updated_at: new Date().toISOString() });
  } else list.delete(new URL(url).searchParams.get('key')!);
  return { status: 200, data: { ok: true } };
};
const open = () => new CallsClient(http, { identityKey: async () => account, sign: async () => '00' }, 'https://x');
let client = open();
const F = await import('./friends');
F._useClient(() => client);
const { addFriend, removeFriend, refreshFriends, getFriends, readUnsaved, readCache, friendsNews } = F;

const names = () => getFriends().map((f) => f.name);
const server = (who = K('1')) => [...(db[who]?.values() ?? [])].map((f) => f.name);
const put = (row: Row, who = K('1')) => void (db[who] ??= new Map()).set(row.key, row);
const mira = { key: K('a'), name: 'Mira' };

beforeEach(async () => {
  Object.assign(net, { down: false, full: false, expire: false, room: true, slow: () => 0 });
  for (const k in db) delete db[k];
  // Every pass from before is through, then a new device.
  await refreshFriends().catch(() => undefined);
  store.clear();
  for (const k in db) delete db[k];
  account = K('9');
  client = open();
  await refreshFriends();
  account = K('1');
  client = open();
  await refreshFriends();
});

describe('kept on this device first', () => {
  test('offline, with no session to begin with: kept, and sent when there is a connection', async () => {
    store.delete('bwallet.calls.session');
    client = open();
    net.down = true;
    expect(await addFriend(mira)).toBe('device');
    expect(names()).toEqual(['Mira']);
    await refreshFriends().catch(() => undefined);
    expect(friendsNews().waiting).toBe(1);
    net.down = false;
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server()).toEqual(['Mira']);
    expect(readUnsaved(K('1'))).toEqual({});
    expect(friendsNews().waiting).toBe(0);
  });

  test('the wallet could not start (no connection): kept all the same, and sent once it has', async () => {
    const asleep = {
      identityKey: async () => {
        throw new Error('Wallet not available');
      },
      sign: async () => '00',
    };
    client = new CallsClient(http, asleep, 'https://x', undefined, undefined, () => account);
    expect(await addFriend(mira)).toBe('device');
    await refreshFriends().catch(() => undefined);
    expect(names()).toEqual(['Mira']);
    expect(server()).toEqual([]);
    client = open();
    await refreshFriends();
    expect(server()).toEqual(['Mira']);
  });

  test('…and the wallet is still on another account: nothing is sent to that one', async () => {
    const other = { identityKey: async () => K('2'), sign: async () => '00' };
    client = new CallsClient(http, other, 'https://x', undefined, undefined, () => account);
    await addFriend(mira);
    await refreshFriends().catch(() => undefined);
    expect(server(K('2'))).toEqual([]);
    expect(readUnsaved(K('1'))).toMatchObject({ [K('a')]: { name: 'Mira' } });
  });

  test('it is on the device before anything is sent', async () => {
    net.slow = () => 40;
    await addFriend(mira);
    expect(readUnsaved(K('1'))).toMatchObject({ [K('a')]: { name: 'Mira' } });
    expect(server()).toEqual([]);
    await refreshFriends();
    expect(server()).toEqual(['Mira']);
  });

  test('no room on the device: said so, kept while the app is open, sent, and written once there is room', async () => {
    net.room = false;
    net.down = true;
    expect(await addFriend(mira)).toBe('memory');
    expect(friendsNews().unstored).toBe(1);
    await refreshFriends().catch(() => undefined);
    expect(names()).toEqual(['Mira']);
    net.room = true;
    await refreshFriends().catch(() => undefined);
    await addFriend({ key: K('b'), name: 'Tobias' });
    expect(friendsNews().unstored).toBe(0);
    expect(readCache(K('1')).map((f) => f.name)).toEqual(['Mira', 'Tobias']);
    net.down = false;
    await refreshFriends();
    expect(server().sort()).toEqual(['Mira', 'Tobias']);
  });

  test('no room, but online: saved on the server, and still shown', async () => {
    net.room = false;
    await addFriend(mira);
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server()).toEqual(['Mira']);
    expect(friendsNews().unstored).toBe(0);
  });

  test('three added offline: all three are kept', async () => {
    net.down = true;
    for (const c of ['a', 'b', 'c']) await addFriend({ key: K(c), name: c });
    expect(names()).toEqual(['a', 'b', 'c']);
    net.down = false;
    await refreshFriends();
    expect(server()).toEqual(['a', 'b', 'c']);
  });
});

describe('one at a time, in order', () => {
  test('renamed while the first save is slow: the new name stays', async () => {
    let n = 0;
    net.slow = (m) => (m === 'POST' && n++ === 0 ? 40 : 0);
    await addFriend(mira);
    await wait(5);
    await addFriend({ ...mira, name: 'Mira Jones' });
    await refreshFriends();
    expect(names()).toEqual(['Mira Jones']);
    expect(server()).toEqual(['Mira Jones']);
  });

  test('removed and added again at once: still there', async () => {
    await addFriend(mira);
    await refreshFriends();
    net.slow = (m) => (m === 'DELETE' ? 40 : 0);
    await removeFriend(K('a'));
    await wait(10);
    await addFriend(mira);
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server()).toEqual(['Mira']);
    expect(readUnsaved(K('1'))).toEqual({});
  });

  test('an old removal being sent while it is added again: still there', async () => {
    await addFriend(mira);
    await refreshFriends();
    net.down = true;
    await removeFriend(K('a'));
    await refreshFriends().catch(() => undefined);
    net.down = false;
    net.slow = (m) => (m === 'DELETE' ? 40 : 0);
    const r = refreshFriends();
    await wait(10);
    await addFriend(mira);
    await r;
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server()).toEqual(['Mira']);
  });

  test('two tabs, both offline: each one’s contact is saved, and both show both', async () => {
    const G = (await import(`./friends?tab2`)) as typeof F;
    G._useClient(() => client);
    await G.refreshFriends();
    net.down = true;
    await addFriend(mira);
    await G.addFriend({ key: K('b'), name: 'Tobias' });
    net.down = false;
    await Promise.all([refreshFriends(), G.refreshFriends()]);
    await Promise.all([refreshFriends(), G.refreshFriends()]);
    expect(names()).toEqual(['Mira', 'Tobias']);
    expect(G.getFriends().map((f) => f.name)).toEqual(['Mira', 'Tobias']);
    expect(server().sort()).toEqual(['Mira', 'Tobias']);
  });
});

describe('each account has its own', () => {
  test('the account changes and the session has run out: nothing goes to the other account', async () => {
    net.expire = true;
    const p = addFriend(mira);
    account = K('2');
    await p;
    await refreshFriends().catch(() => undefined);
    expect(server(K('2'))).toEqual([]);
    expect(names()).toEqual([]);
    expect(readUnsaved(K('1'))).toMatchObject({ [K('a')]: { name: 'Mira' } });
    account = K('1');
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server(K('1'))).toEqual(['Mira']);
    expect(server(K('2'))).toEqual([]);
  });
});

describe('the server’s list', () => {
  test('changes made on another device arrive, with this device’s own on top', async () => {
    put({ key: K('b'), name: 'Tobias' });
    put({ key: K('a'), name: 'Old name' });
    net.down = true;
    await addFriend({ key: K('a'), name: 'New name' });
    net.down = false;
    await refreshFriends();
    expect(names()).toEqual(['New name', 'Tobias']);
  });

  test('a removal made here goes to the server', async () => {
    await addFriend(mira);
    await refreshFriends();
    await removeFriend(K('a'));
    await refreshFriends();
    expect(names()).toEqual([]);
    expect(server()).toEqual([]);
  });

  test('an old removal never takes away a contact saved again since on another device', async () => {
    await addFriend(mira);
    await refreshFriends();
    net.down = true;
    await removeFriend(K('a'));
    await refreshFriends().catch(() => undefined);
    net.down = false;
    put({ ...mira, updated_at: new Date(Date.now() + 60_000).toISOString() });
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server()).toEqual(['Mira']);
    expect(readUnsaved(K('1'))).toEqual({});
  });

  test('…also when this device never heard whether its own copy arrived', async () => {
    net.down = true;
    await addFriend(mira);
    await removeFriend(K('a'));
    await refreshFriends().catch(() => undefined);
    net.down = false;
    put({ ...mira, name: 'Mira (from the other phone)' });
    await refreshFriends();
    expect(names()).toEqual(['Mira (from the other phone)']);
    expect(server()).toEqual(['Mira (from the other phone)']);
    // Said, and a second removal does it.
    expect(friendsNews().stayed).toHaveLength(1);
    await removeFriend(K('a'));
    await refreshFriends();
    expect(server()).toEqual([]);
    expect(friendsNews().stayed).toEqual([]);
  });

  test('added and removed at once, and saved on another device after that: that one stays', async () => {
    // Nothing is waited for: the first save is still on its way when the other two happen.
    await addFriend(mira);
    net.down = true;
    await removeFriend(K('a'));
    net.down = false;
    put({ ...mira, name: 'Mira (from the other phone)' });
    await refreshFriends();
    expect(names()).toEqual(['Mira (from the other phone)']);
    expect(server()).toEqual(['Mira (from the other phone)']);
  });

  test('added and removed at once: gone, here and on the server, however slow the first save is', async () => {
    for (const slow of [0, 30]) {
      net.slow = (m) => (m === 'POST' ? slow : 0);
      await addFriend(mira);
      await wait(slow / 2);
      await removeFriend(K('a'));
      await refreshFriends();
      expect(names()).toEqual([]);
      expect(server()).toEqual([]);
      expect(friendsNews().stayed).toEqual([]);
    }
  });

  test('removed and added again at once, over and over: the last edit wins', async () => {
    for (let i = 0; i < 5; i++) {
      await removeFriend(K('a'));
      await addFriend({ ...mira, name: `Mira ${i}` });
    }
    await refreshFriends();
    expect(names()).toEqual(['Mira 4']);
    expect(server()).toEqual(['Mira 4']);
  });

  test('an empty list changes nothing here until the person says so', async () => {
    for (const c of ['a', 'b', 'c']) await addFriend({ key: K(c), name: c });
    await refreshFriends();
    db[K('1')].clear();
    await refreshFriends();
    await refreshFriends();
    expect(names()).toEqual(['a', 'b', 'c']);
    expect(server()).toEqual([]);
    expect(friendsNews().missing.map((f) => f.name)).toEqual(['a', 'b', 'c']);
    F.settleMissing(true);
    await refreshFriends();
    expect(server()).toEqual(['a', 'b', 'c']);
    expect(friendsNews().missing).toEqual([]);
  });

  test('…and they go when the person says so', async () => {
    await addFriend(mira);
    await refreshFriends();
    db[K('1')].clear();
    await refreshFriends();
    F.settleMissing(false);
    await refreshFriends();
    expect(names()).toEqual([]);
    expect(server()).toEqual([]);
  });

  test('one removed on another device goes here too: said, with a way back', async () => {
    for (const c of ['a', 'b', 'c']) await addFriend({ key: K(c), name: c });
    await refreshFriends();
    db[K('1')].delete(K('b'));
    await refreshFriends();
    expect(names()).toEqual(['a', 'c']);
    expect(friendsNews().away.map((f) => f.name)).toEqual(['b']);
    F.settleAway(true);
    expect(names()).toEqual(['a', 'b', 'c']);
    await refreshFriends();
    expect(server().sort()).toEqual(['a', 'b', 'c']);
    expect(friendsNews().away).toEqual([]);
  });

  test('the server says no: kept here, and said', async () => {
    net.full = true;
    await addFriend(mira);
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(friendsNews().refused).toMatchObject([{ friend: { name: 'Mira' }, why: 'You can save up to 500 friends.' }]);
    net.full = false;
    await refreshFriends();
    expect(server()).toEqual(['Mira']);
    expect(friendsNews().refused).toEqual([]);
  });

  test('a list from an older version, with one the server never got: sent, not dropped', async () => {
    store.clear();
    put({ key: K('b'), name: 'Tobias' });
    store.set(
      `bwallet.calls.friends.${K('1')}`,
      JSON.stringify([
        { ...mira, avatar: null },
        { key: K('b'), name: 'Tobias', avatar: null },
      ]),
    );
    await refreshFriends();
    expect(names()).toEqual(['Mira', 'Tobias']);
    expect(server().sort()).toEqual(['Mira', 'Tobias']);
  });

  test('a picture the server can’t keep stays on this device', async () => {
    await addFriend({ ...mira, avatar: 'data:image/png;base64,AA' });
    await refreshFriends();
    put({ ...mira, avatar: null });
    await refreshFriends();
    expect(getFriends()[0].avatar).toBe('data:image/png;base64,AA');
  });
});
