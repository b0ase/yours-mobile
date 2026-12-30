import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import type { Http } from '../chat/api';
import { CallsClient, walletCallSigner } from './api';
import { atOnce, whoIs } from './callLook';
import { shortKey } from './machine';
import { noName, openName, sealName, type FriendRow } from './sealedName';

/** Each device has its own storage and its own copy of the app; the account, and so its keys, can be the same. */
type Device = { disk: Map<string, string>; F: typeof import('./friends'); client: CallsClient; key: PrivateKey };
let disk = new Map<string, string>();
const real = (globalThis as { localStorage?: unknown }).localStorage;
afterAll(() => void ((globalThis as { localStorage?: unknown }).localStorage = real));
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => void disk.set(k, v),
  removeItem: (k: string) => void disk.delete(k),
};
const account = PrivateKey.fromRandom();
const ME = account.toPublicKey().toString();
const K = (c: string) => `02${c.repeat(64)}`;
const [mum, tobias] = [K('a'), K('b')];

/** The server (bit-sign api/bitsign/wallet-calls/friends). `kind`: before the change, with it but not turned on, or on. */
const server = { rows: new Map<string, FriendRow>(), kind: 'on' as 'before' | 'ready' | 'on', down: false, t: 0 };
const sentBodies: Record<string, unknown>[] = [];
let between: (() => void) | null = null;
const http: Http = async ({ method, url, body }) => {
  if (server.down) throw new Error('offline');
  if (url.endsWith('/session'))
    return {
      status: 200,
      data: { token: 't', identity_key: ME, expires_at: new Date(Date.now() + 1e7).toISOString() },
    };
  const { rows, kind } = server;
  if (method === 'GET')
    return {
      status: 200,
      data: {
        friends: [...rows.values()].map(({ sealed_name, ...r }) => (kind === 'before' ? r : { ...r, sealed_name })),
        ...(kind !== 'before' && { sealed_names: kind === 'on' }),
      },
    };
  if (method === 'DELETE') return { status: 200, data: { ok: rows.delete(new URL(url).searchParams.get('key')!) } };
  const b = body as { key: string; name?: string; avatar?: string; sealed_name?: string; if_name?: string };
  sentBodies.push(b);
  const was = rows.get(b.key);
  const seals = kind !== 'before' && !!b.sealed_name;
  if (seals && b.if_name !== undefined) {
    between?.();
    const now = rows.get(b.key);
    const changed = now?.name === b.if_name;
    if (changed) rows.set(b.key, { ...now!, name: noName(b.key), sealed_name: b.sealed_name });
    return { status: 200, data: { ok: true, sealed_name: true, changed } };
  }
  if (!seals && !b.name) return { status: 400, data: { error: 'name is required' } };
  rows.set(b.key, {
    key: b.key,
    name: seals ? noName(b.key) : b.name!,
    avatar: b.avatar ?? null,
    updated_at: `t${++server.t}`,
    sealed_name: seals ? b.sealed_name : was?.sealed_name,
  });
  return { status: 200, data: { ok: true, ...(seals && { sealed_name: true }) } };
};
const fails = { seal: false, open: false };
const clientOf = (key: PrivateKey) => {
  const signer = walletCallSigner({ wallet: new ProtoWallet(key) } as unknown as Parameters<
    typeof walletCallSigner
  >[0]);
  const { seal, open } = signer.names;
  signer.names = {
    seal: async (p) => (fails.seal ? Promise.reject(new Error('Wallet is locked')) : seal(p)),
    open: async (s) => (fails.open ? Promise.reject(new Error('Wallet is locked')) : open(s)),
  };
  return new CallsClient(http, signer, 'https://x');
};
let n = 0;
const device = async (key = account): Promise<Device> => {
  const F = (await import(`./friends?device${++n}`)) as typeof import('./friends');
  const d: Device = { disk: new Map(), F, client: clientOf(key), key };
  F._useClient(() => d.client);
  return d;
};
const sync = async (d: Device) => {
  disk = d.disk;
  await d.F.refreshFriends().catch(() => undefined);
  await d.F.refreshFriends().catch(() => undefined);
};
const add = async (d: Device, key: string, name: string) => {
  disk = d.disk;
  await d.F.addFriend({ key, name });
  await sync(d);
};
const names = (d: Device) => d.F.getFriends().map((f) => f.name);
/** An older wallet: it sends the name as it is, and shows `name`. */
const older = {
  save: (key: string, name: string, avatar?: string) =>
    http({ method: 'POST', url: 'https://x/friends', headers: {}, body: { key, name, avatar } }),
  shows: () => [...server.rows.values()].map((r) => r.name),
};
const readable = () => JSON.stringify([...server.rows.values(), ...sentBodies]);

beforeEach(() => {
  server.rows.clear();
  sentBodies.length = 0;
  Object.assign(server, { kind: 'on', down: false });
  Object.assign(fails, { seal: false, open: false });
  between = null;
});

describe('two devices with the same account', () => {
  test('a new one gets the names back, and the server never had them', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    await add(a, tobias, 'Tobias Example 🎸');
    expect(readable()).not.toMatch(/Mum Example|Tobias Example/);
    await sync(b);
    expect(names(b)).toEqual(['Mum Example', 'Tobias Example 🎸']);
    await add(b, mum, 'Mother Example');
    await sync(a);
    expect(names(a)).toEqual(['Mother Example', 'Tobias Example 🎸']);
    expect(readable()).not.toMatch(/Mum Example|Mother Example/);
  });

  test('a removal still arrives on the other, and an old one doesn’t take away what was changed since', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    await add(a, tobias, 'Tobias Example');
    await add(a, K('c'), 'Cy');
    await sync(b);
    disk = b.disk;
    await b.F.removeFriend(tobias);
    await sync(b);
    await sync(a);
    expect([names(a), names(b)]).toEqual([
      ['Cy', 'Mum Example'],
      ['Cy', 'Mum Example'],
    ]);
    server.down = true;
    disk = b.disk;
    await b.F.removeFriend(mum);
    await sync(b);
    server.down = false;
    await add(a, mum, 'Mother Example');
    await sync(b);
    expect(names(b)).toEqual(['Cy', 'Mother Example']);
    expect(b.F.friendsNews().stayed).toHaveLength(1);
  });
});

describe('one older wallet and one new', () => {
  test('names from before are read as they were, and sealed at the next sync, as old as they are', async () => {
    await older.save(mum, 'Mum Example', 'https://x.test/mum.png');
    const at = server.rows.get(mum)!.updated_at;
    sentBodies.length = 0;
    const a = await device();
    await sync(a);
    expect(names(a)).toEqual(['Mum Example']);
    expect(readable()).not.toMatch(/"name":"Mum Example"/);
    expect(server.rows.get(mum)).toMatchObject({ name: noName(mum), updated_at: at, avatar: 'https://x.test/mum.png' });
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum Example'], ['Mum Example']]);
  });

  test('the older one shows the start of the key, and can’t wipe the name by saving what it shows', async () => {
    const a = await device();
    await add(a, mum, 'Mum Example');
    expect(older.shows()).toEqual(['02aaaaaaaa']);
    await older.save(mum, '02aaaaaaaa', 'https://x.test/new.png');
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum Example'], ['Mum Example']]);
    expect(a.F.getFriends()[0].avatar).toBe('https://x.test/new.png');
  });

  test('a new name from the older one is the newer: taken, then sealed', async () => {
    const a = await device();
    await add(a, mum, 'Mum Example');
    await older.save(mum, 'Mama Example');
    await sync(a);
    expect(names(a)).toEqual(['Mama Example']);
    expect(older.shows()).toEqual(['02aaaaaaaa']);
    const b = await device();
    await sync(b);
    expect(names(b)).toEqual(['Mama Example']);
  });

  test('renamed or removed on another device while an old name is being sealed: that stands', async () => {
    await older.save(mum, 'Mum Example');
    await older.save(tobias, 'Tobias Example');
    const a = await device();
    let once = true;
    between = () => {
      if (!once) return;
      once = false;
      void older.save(mum, 'Mama Example');
      server.rows.delete(tobias);
    };
    await sync(a);
    await sync(a);
    expect(names(a)).toEqual(['Mama Example']);
    expect(server.rows.has(tobias)).toBe(false);
  });

  test('removed there and added again with no name: this device’s name goes back', async () => {
    const a = await device();
    await add(a, mum, 'Mum Example');
    server.rows.delete(mum);
    await older.save(mum, '02aaaaaaaa');
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum Example'], ['Mum Example']]);
  });
});

describe('a key that isn’t the right one, or a wallet that is locked', () => {
  test('sealed with another wallet’s key: the name here stays, a new device has the start of the key, nothing is written over it', async () => {
    const a = await device();
    await add(a, mum, 'Mum Example');
    const other = walletCallSigner({ wallet: new ProtoWallet(PrivateKey.fromRandom()) } as never).names;
    const theirs = await sealName(other, { key: mum, name: 'Somebody' });
    server.rows.get(mum)!.sealed_name = theirs;
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum Example'], ['02aaaaaaaa']]);
    expect(server.rows.get(mum)!.sealed_name).toBe(theirs);
  });

  test('locked while it reads: the names here stay, and the next sync has them all', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    fails.open = true;
    a.client = clientOf(account);
    await sync(a);
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum Example'], ['02aaaaaaaa']]);
    fails.open = false;
    await sync(b);
    expect(names(b)).toEqual(['Mum Example']);
  });

  test('locked while it saves: kept here and said, never sent readable, sent once it can be; the others don’t wait', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, tobias, 'Tobias Example');
    fails.seal = true;
    await add(a, mum, 'Mum Example');
    disk = a.disk;
    await a.F.removeFriend(tobias);
    await sync(a);
    expect(names(a)).toEqual(['Mum Example']);
    expect(a.F.friendsNews().waiting).toBe(1);
    expect([...server.rows.keys()]).toEqual([]);
    expect(readable()).not.toContain('Mum Example');
    fails.seal = false;
    await sync(a);
    await sync(b);
    expect(names(b)).toEqual(['Mum Example']);
    expect(a.F.friendsNews().waiting).toBe(0);
  });

  test('the wallet is on another account by then: nothing is sent', async () => {
    const a = await device();
    await sync(a);
    const other = clientOf(PrivateKey.fromRandom());
    await expect(other.saveFriend({ key: mum, name: 'Mum Example', avatar: null }, ME, true)).rejects.toThrow();
    expect(server.rows.size).toBe(0);
  });
});

describe('no name here, and one there that doesn’t open', () => {
  test('a picture is changed, or they are added again: the sealed name stays, and opens later', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    const { sealed_name } = server.rows.get(mum)!;
    fails.open = true;
    await sync(b);
    expect(names(b)).toEqual(['02aaaaaaaa']);
    for (const name of ['02aaaaaaaa', '', '02aaaa…aaaa']) {
      disk = b.disk;
      await b.F.addFriend({ key: mum, name, avatar: `https://x.test/${name.length}.png` });
      await sync(b);
      expect(server.rows.get(mum)).toMatchObject({
        sealed_name,
        name: name || '02aaaaaaaa',
        avatar: `https://x.test/${name.length}.png`,
      });
    }
    fails.open = false;
    await sync(b);
    expect(names(b)).toEqual(['Mum Example']);
  });
  test('the edit waits, and the name opens before it is sent: it stays too', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    fails.open = true;
    await sync(b);
    server.down = true;
    await add(b, mum, '02aaaaaaaa');
    server.down = false;
    fails.open = false;
    await sync(b);
    await sync(a);
    expect([names(a), names(b)]).toEqual([['Mum Example'], ['Mum Example']]);
  });
  test('added with no name on a device that hasn’t read the list yet: a name that can be read there stays too', async () => {
    for (const kind of ['before', 'ready', 'on'] as const) {
      server.rows.clear();
      server.kind = kind;
      await older.save(mum, 'Mum Example');
      const a = await device();
      await add(a, mum, '02aaaa…aaaa');
      expect([kind, ...names(a)]).toEqual([kind, 'Mum Example']);
    }
  });
  test('added from a call with no name: after a sync, and on another device, a call still shows who was looked up', async () => {
    const looked = { key: mum, label: 'zoe@bwalletx.com', verified: true };
    for (const kind of ['before', 'ready', 'on'] as const) {
      server.rows.clear();
      server.kind = kind;
      const [a, b] = [await device(), await device()];
      await add(a, mum, shortKey(mum));
      await sync(b);
      for (const d of [a, b]) {
        expect(names(d)).toEqual([shortKey(mum)]);
        const mine = (key: string) => d.F.getFriends().find((f) => f.key === key)?.name;
        const caller = { key: mum, label: shortKey(mum), verified: false };
        expect(await whoIs(caller, ['zoe@bwalletx.com'], mine, async () => looked)).toEqual(looked);
        expect(atOnce(caller, mine)).toEqual(caller);
      }
    }
  });
  test('only the picture is changed here, and another device has given a name since: the name stays', async () => {
    for (const kind of ['before', 'ready', 'on'] as const) {
      server.rows.clear();
      server.kind = kind;
      const a = await device();
      await add(a, mum, shortKey(mum));
      await older.save(mum, 'Mama Example');
      disk = a.disk;
      await a.F.addFriend({ key: mum, name: shortKey(mum), avatar: 'https://x.test/new.png' });
      await sync(a);
      expect([kind, ...names(a)]).toEqual([kind, 'Mama Example']);
      expect(server.rows.get(mum)?.avatar).toBe('https://x.test/new.png');
      const b = await device();
      await sync(b);
      expect(names(b)).toEqual(['Mama Example']);
    }
  });
  test('a new name given there is taken; and a name that was here can still be taken away', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    fails.open = true;
    await sync(b);
    await add(b, mum, 'Mother Example');
    fails.open = false;
    await sync(a);
    expect(names(a)).toEqual(['Mother Example']);
    await add(a, mum, '');
    await sync(b);
    expect([names(a), names(b)]).toEqual([['02aaaaaaaa'], ['02aaaaaaaa']]);
  });
});

describe('the server', () => {
  test('turned on while a wallet runs: the first name after that is sealed already', async () => {
    server.kind = 'ready';
    const a = await device();
    await add(a, tobias, 'Tobias Example');
    server.kind = 'on';
    sentBodies.length = 0;
    await add(a, mum, 'Mum Example');
    expect(JSON.stringify(sentBodies)).not.toContain('"name":"Mum Example"');
    expect(readable()).not.toContain('Mum Example');
  });

  test('a sync that fails never loses a name', async () => {
    const [a, b] = [await device(), await device()];
    server.down = true;
    await add(a, mum, 'Mum Example');
    expect(names(a)).toEqual(['Mum Example']);
    server.down = false;
    await sync(a);
    server.down = true;
    await add(a, mum, 'Mother Example');
    await sync(b);
    server.down = false;
    await sync(a);
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mother Example'], ['Mother Example']]);
  });

  test('one that doesn’t know about sealed names, or where it isn’t turned on: as before', async () => {
    for (const kind of ['before', 'ready'] as const) {
      server.rows.clear();
      server.kind = kind;
      const [a, b] = [await device(), await device()];
      await add(a, mum, 'Mum Example');
      await sync(b);
      expect(names(b)).toEqual(['Mum Example']);
      expect(older.shows()).toEqual(['Mum Example']);
    }
  });

  test('once it was seen to keep them, a readable name is never sent again, whatever it says', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, tobias, 'Tobias Example');
    sentBodies.length = 0;
    for (const kind of ['before', 'ready'] as const) {
      server.kind = kind;
      await add(a, mum, `Mum Example ${kind}`);
      expect(readable()).not.toContain('Mum Example');
      expect(names(a)).toEqual([`Mum Example ${kind}`, 'Tobias Example']);
      expect(a.F.friendsNews().waiting).toBe(kind === 'before' ? 1 : 0);
    }
    server.kind = 'on';
    await sync(a);
    await sync(b);
    expect(names(b)).toEqual(['Mum Example ready', 'Tobias Example']);
  });

  test('put back to an older version between two requests: it refuses, and keeps what it had', async () => {
    const a = await device();
    await sync(a);
    await older.save(mum, 'Mum Example');
    server.kind = 'before';
    await expect(a.client.saveFriend({ key: mum, name: 'Mother Example', avatar: null }, ME, true)).rejects.toThrow(
      /keep/,
    );
    await expect(a.client.sealThere({ key: mum, name: 'Mum Example' }, ME)).rejects.toThrow();
    expect(older.shows()).toEqual(['Mum Example']);
  });

  test('a friend’s sealed name given back for another friend isn’t taken', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum Example');
    await add(a, tobias, 'Tobias Example');
    const [m, t] = [server.rows.get(mum)!, server.rows.get(tobias)!];
    [m.sealed_name, t.sealed_name] = [t.sealed_name, m.sealed_name];
    await sync(a);
    await sync(b);
    expect([names(a), names(b)]).toEqual([
      ['Mum Example', 'Tobias Example'],
      ['02aaaaaaaa', '02bbbbbbbb'],
    ]);
  });
});

describe('what is sealed', () => {
  const { names: s } = walletCallSigner({ wallet: new ProtoWallet(account) } as never);
  test('its length says nothing about the name, and the same name is never sealed the same', async () => {
    const all = await Promise.all(
      ['Mum Example', 'Mum Example', 'A much longer name than that'].map((name) => sealName(s, { key: mum, name })),
    );
    expect(new Set(all.map((x) => x.length)).size).toBe(1);
    expect(new Set(all).size).toBe(3);
    // The longest there can be fits what the server keeps.
    expect((await sealName(s, { key: mum, name: '\ud83c'.repeat(80) })).length).toBeLessThan(2000);
  });
  test('it opens to what the server would have kept; anything else is no name', async () => {
    expect(await openName(s, mum, await sealName(s, { key: mum, name: ' Mum Example\u0007 ' }))).toBe('Mum Example');
    const good = await sealName(s, { key: mum, name: 'Mum Example' });
    for (const bad of ['', 'Mum Example', 'v1.', 'v1.AAAA', good.replace('v1.', 'v2.'), good.slice(0, -8)])
      expect(await openName(s, mum, bad)).toBeNull();
  });
  test('500 names are sealed and opened well within one answer’s time', async () => {
    const t = performance.now();
    const all = await Promise.all(Array.from({ length: 500 }, () => sealName(s, { key: mum, name: 'Mum Example' })));
    await Promise.all(all.map((x) => openName(s, mum, x)));
    console.log(`  500 sealed and opened: ${Math.round(performance.now() - t)} ms`);
    expect(performance.now() - t).toBeLessThan(20_000);
  }, 30_000);
});
