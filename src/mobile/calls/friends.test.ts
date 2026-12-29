import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Friend } from './api';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const K = (c: string) => `02${c.repeat(64)}`;
const server = { list: [] as Friend[], down: false, me: K('1') };
const offline = () => {
  if (server.down) throw new Error('offline');
};
const client = {
  get identityKey() {
    return server.me;
  },
  friends: async () => {
    offline();
    return server.list.map((f) => ({ ...f }));
  },
  saveFriend: async (f: Friend) => {
    offline();
    server.list = [...server.list.filter((x) => x.key !== f.key), f];
  },
  removeFriend: async (k: string) => {
    offline();
    server.list = server.list.filter((x) => x.key !== k);
  },
};
const real = await import('./store');
mock.module('./store', () => ({ ...real, getCallsClient: () => client }));
const { addFriend, removeFriend, refreshFriends, getFriends, readUnsaved } = await import('./friends');

const names = () => getFriends().map((f) => f.name);

describe('a contact is never lost', () => {
  beforeEach(async () => {
    store.clear();
    Object.assign(server, { list: [], down: false, me: K('9') });
    await refreshFriends();
    server.me = K('1');
    await refreshFriends();
  });

  test('one that could not be saved stays in the list, and is saved at the next refresh', async () => {
    server.down = true;
    await expect(addFriend({ key: K('a'), name: 'Mira' })).rejects.toThrow('offline');
    expect(names()).toEqual(['Mira']);
    server.down = false;
    // The refresh that used to wipe it.
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
    expect(server.list.map((f) => f.name)).toEqual(['Mira']);
    expect(readUnsaved(K('1'))).toEqual({});
  });

  test('still there when saving keeps failing but the list loads', async () => {
    const save = client.saveFriend;
    client.saveFriend = async () => {
      throw new Error('500');
    };
    try {
      await addFriend({ key: K('a'), name: 'Mira' }).catch(() => undefined);
      await refreshFriends();
      expect(names()).toEqual(['Mira']);
    } finally {
      client.saveFriend = save;
    }
  });

  test('one removed while offline does not come back, and is removed on the server later', async () => {
    await addFriend({ key: K('a'), name: 'Mira' });
    server.down = true;
    await removeFriend(K('a')).catch(() => undefined);
    server.down = false;
    await refreshFriends();
    expect(names()).toEqual([]);
    expect(server.list).toEqual([]);
  });

  test('changes made on another device arrive, with this device’s own on top', async () => {
    server.list = [
      { key: K('b'), name: 'Tobias', avatar: null },
      { key: K('a'), name: 'Old name', avatar: null },
    ];
    server.down = true;
    await addFriend({ key: K('a'), name: 'New name' }).catch(() => undefined);
    server.down = false;
    await refreshFriends();
    expect(names()).toEqual(['New name', 'Tobias']);
  });

  test('an unsaved contact stays with its own account', async () => {
    server.down = true;
    await addFriend({ key: K('a'), name: 'Mira' }).catch(() => undefined);
    server.down = false;
    server.me = K('2');
    await refreshFriends();
    expect(names()).toEqual([]);
    expect(server.list).toEqual([]);
    server.me = K('1');
    await refreshFriends();
    expect(names()).toEqual(['Mira']);
  });
});
