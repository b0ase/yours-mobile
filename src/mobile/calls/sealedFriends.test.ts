import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import type { Http } from '../chat/api';
import { CallsClient, walletCallSigner } from './api';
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
    await add(a, mum, 'Mum');
    await add(a, tobias, 'Tobias 🎸');
    expect(readable()).not.toMatch(/Mum|Tobias/);
    await sync(b);
    expect(names(b)).toEqual(['Mum', 'Tobias 🎸']);
    await add(b, mum, 'Mother');
    await sync(a);
    expect(names(a)).toEqual(['Mother', 'Tobias 🎸']);
    expect(readable()).not.toMatch(/Mum|Mother/);
  });

  test('a removal still arrives on the other, and an old one doesn’t take away what was changed since', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum');
    await add(a, tobias, 'Tobias');
    await add(a, K('c'), 'Cy');
    await sync(b);
    disk = b.disk;
    await b.F.removeFriend(tobias);
    await sync(b);
    await sync(a);
    expect([names(a), names(b)]).toEqual([
      ['Cy', 'Mum'],
      ['Cy', 'Mum'],
    ]);
    server.down = true;
    disk = b.disk;
    await b.F.removeFriend(mum);
    await sync(b);
    server.down = false;
    await add(a, mum, 'Mother');
    await sync(b);
    expect(names(b)).toEqual(['Cy', 'Mother']);
    expect(b.F.friendsNews().stayed).toHaveLength(1);
  });
});

describe('one older wallet and one new', () => {
  test('names from before are read as they were, and sealed at the next sync, as old as they are', async () => {
    await older.save(mum, 'Mum', 'https://x.test/mum.png');
    const at = server.rows.get(mum)!.updated_at;
    sentBodies.length = 0;
    const a = await device();
    await sync(a);
    expect(names(a)).toEqual(['Mum']);
    expect(readable()).not.toMatch(/"name":"Mum"/);
    expect(server.rows.get(mum)).toMatchObject({ name: noName(mum), updated_at: at, avatar: 'https://x.test/mum.png' });
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum'], ['Mum']]);
  });

  test('the older one shows the start of the key, and can’t wipe the name by saving what it shows', async () => {
    const a = await device();
    await add(a, mum, 'Mum');
    expect(older.shows()).toEqual(['02aaaaaaaa']);
    await older.save(mum, '02aaaaaaaa', 'https://x.test/new.png');
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum'], ['Mum']]);
    expect(a.F.getFriends()[0].avatar).toBe('https://x.test/new.png');
  });

  test('a new name from the older one is the newer: taken, then sealed', async () => {
    const a = await device();
    await add(a, mum, 'Mum');
    await older.save(mum, 'Mama');
    await sync(a);
    expect(names(a)).toEqual(['Mama']);
    expect(older.shows()).toEqual(['02aaaaaaaa']);
    const b = await device();
    await sync(b);
    expect(names(b)).toEqual(['Mama']);
  });

  test('renamed or removed on another device while an old name is being sealed: that stands', async () => {
    await older.save(mum, 'Mum');
    await older.save(tobias, 'Tobias');
    const a = await device();
    let once = true;
    between = () => {
      if (!once) return;
      once = false;
      void older.save(mum, 'Mama');
      server.rows.delete(tobias);
    };
    await sync(a);
    await sync(a);
    expect(names(a)).toEqual(['Mama']);
    expect(server.rows.has(tobias)).toBe(false);
  });

  test('removed there and added again with no name: this device’s name goes back', async () => {
    const a = await device();
    await add(a, mum, 'Mum');
    server.rows.delete(mum);
    await older.save(mum, '02aaaaaaaa');
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum'], ['Mum']]);
  });
});

describe('a key that isn’t the right one, or a wallet that is locked', () => {
  test('sealed with another wallet’s key: the name here stays, a new device has the start of the key, nothing is written over it', async () => {
    const a = await device();
    await add(a, mum, 'Mum');
    const other = walletCallSigner({ wallet: new ProtoWallet(PrivateKey.fromRandom()) } as never).names;
    const theirs = await sealName(other, { key: mum, name: 'Somebody' });
    server.rows.get(mum)!.sealed_name = theirs;
    await sync(a);
    const b = await device();
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum'], ['02aaaaaaaa']]);
    expect(server.rows.get(mum)!.sealed_name).toBe(theirs);
  });

  test('locked while it reads: the names here stay, and the next sync has them all', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum');
    fails.open = true;
    a.client = clientOf(account);
    await sync(a);
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mum'], ['02aaaaaaaa']]);
    fails.open = false;
    await sync(b);
    expect(names(b)).toEqual(['Mum']);
  });

  test('locked while it saves: kept here and said, never sent readable, sent once it can be; the others don’t wait', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, tobias, 'Tobias');
    fails.seal = true;
    await add(a, mum, 'Mum');
    disk = a.disk;
    await a.F.removeFriend(tobias);
    await sync(a);
    expect(names(a)).toEqual(['Mum']);
    expect(a.F.friendsNews().waiting).toBe(1);
    expect([...server.rows.keys()]).toEqual([]);
    expect(readable()).not.toContain('Mum');
    fails.seal = false;
    await sync(a);
    await sync(b);
    expect(names(b)).toEqual(['Mum']);
    expect(a.F.friendsNews().waiting).toBe(0);
  });

  test('the wallet is on another account by then: nothing is sent', async () => {
    const a = await device();
    await sync(a);
    const other = clientOf(PrivateKey.fromRandom());
    await expect(other.saveFriend({ key: mum, name: 'Mum', avatar: null }, ME, true)).rejects.toThrow();
    expect(server.rows.size).toBe(0);
  });
});

describe('the server', () => {
  test('a sync that fails never loses a name', async () => {
    const [a, b] = [await device(), await device()];
    server.down = true;
    await add(a, mum, 'Mum');
    expect(names(a)).toEqual(['Mum']);
    server.down = false;
    await sync(a);
    server.down = true;
    await add(a, mum, 'Mother');
    await sync(b);
    server.down = false;
    await sync(a);
    await sync(b);
    expect([names(a), names(b)]).toEqual([['Mother'], ['Mother']]);
  });

  test('one that doesn’t know about sealed names, or where it isn’t turned on: as before', async () => {
    for (const kind of ['before', 'ready'] as const) {
      server.rows.clear();
      server.kind = kind;
      const [a, b] = [await device(), await device()];
      await add(a, mum, 'Mum');
      await sync(b);
      expect(names(b)).toEqual(['Mum']);
      expect(older.shows()).toEqual(['Mum']);
    }
  });

  test('once it was seen to keep them, a readable name is never sent again, whatever it says', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, tobias, 'Tobias');
    sentBodies.length = 0;
    for (const kind of ['before', 'ready'] as const) {
      server.kind = kind;
      await add(a, mum, `Mum ${kind}`);
      expect(readable()).not.toContain('Mum');
      expect(names(a)).toEqual([`Mum ${kind}`, 'Tobias']);
      expect(a.F.friendsNews().waiting).toBe(kind === 'before' ? 1 : 0);
    }
    server.kind = 'on';
    await sync(a);
    await sync(b);
    expect(names(b)).toEqual(['Mum ready', 'Tobias']);
  });

  test('put back to an older version between two requests: it refuses, and keeps what it had', async () => {
    const a = await device();
    await sync(a);
    await older.save(mum, 'Mum');
    server.kind = 'before';
    await expect(a.client.saveFriend({ key: mum, name: 'Mother', avatar: null }, ME, true)).rejects.toThrow(/keep/);
    await expect(a.client.sealThere({ key: mum, name: 'Mum' }, ME)).rejects.toThrow();
    expect(older.shows()).toEqual(['Mum']);
  });

  test('a friend’s sealed name given back for another friend isn’t taken', async () => {
    const [a, b] = [await device(), await device()];
    await add(a, mum, 'Mum');
    await add(a, tobias, 'Tobias');
    const [m, t] = [server.rows.get(mum)!, server.rows.get(tobias)!];
    [m.sealed_name, t.sealed_name] = [t.sealed_name, m.sealed_name];
    await sync(a);
    await sync(b);
    expect([names(a), names(b)]).toEqual([
      ['Mum', 'Tobias'],
      ['02aaaaaaaa', '02bbbbbbbb'],
    ]);
  });
});

describe('what is sealed', () => {
  const { names: s } = walletCallSigner({ wallet: new ProtoWallet(account) } as never);
  test('its length says nothing about the name, and the same name is never sealed the same', async () => {
    const all = await Promise.all(
      ['Mum', 'Mum', 'A much longer name than that'].map((name) => sealName(s, { key: mum, name })),
    );
    expect(new Set(all.map((x) => x.length)).size).toBe(1);
    expect(new Set(all).size).toBe(3);
    // The longest there can be fits what the server keeps.
    expect((await sealName(s, { key: mum, name: '\ud83c'.repeat(80) })).length).toBeLessThan(2000);
  });
  test('it opens to what the server would have kept; anything else is no name', async () => {
    expect(await openName(s, mum, await sealName(s, { key: mum, name: ' Mum\u0007 ' }))).toBe('Mum');
    const good = await sealName(s, { key: mum, name: 'Mum' });
    for (const bad of ['', 'Mum', 'v1.', 'v1.AAAA', good.replace('v1.', 'v2.'), good.slice(0, -8)])
      expect(await openName(s, mum, bad)).toBeNull();
  });
  test('500 names are sealed and opened well within one answer’s time', async () => {
    const t = performance.now();
    const all = await Promise.all(Array.from({ length: 500 }, () => sealName(s, { key: mum, name: 'Mum' })));
    await Promise.all(all.map((x) => openName(s, mum, x)));
    console.log(`  500 sealed and opened: ${Math.round(performance.now() - t)} ms`);
    expect(performance.now() - t).toBeLessThan(20_000);
  }, 30_000);
});
