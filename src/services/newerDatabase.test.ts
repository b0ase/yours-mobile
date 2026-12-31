/**
 * Opening the wallet's database when a newer version of the app has used it (services/newerDatabase.ts and the storage
 * library patch). Made-up rows in fake-indexeddb, no network. Version 7 is made here as the next library version makes
 * it: ours, plus one index.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PrivateKey } from '@bsv/sdk';
import { StorageIdb, StorageProvider } from '@bsv/wallet-toolbox-client';
import { openDB, type IDBPTransaction } from 'idb';
import { isNewerDatabase, NEWER_DATABASE_MESSAGE, newerDatabaseHere } from './newerDatabase';

const DB = 'wallet-toolbox-mainnet';
const ME = PrivateKey.fromHex('22'.repeat(32)).toPublicKey().toString();
const KEY = 'bb'.repeat(32);
const before = globalThis.indexedDB;
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});
afterAll(() => {
  globalThis.indexedDB = before;
});

const open = async () => {
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  await s.migrate('made up', KEY);
  await s.makeAvailable();
  return s;
};
const BASKETS = ['default', 'bsv21', 'lock', 'opns', 'btrust'];

/** A wallet with one thing in each basket. */
const makeWallet = async () => {
  const s = await open();
  const { user } = await s.findOrInsertUser(ME);
  const at = new Date(1_767_000_000_000);
  for (const [i, name] of BASKETS.entries()) {
    const { basketId } = await s.findOrInsertOutputBasket(user.userId, name);
    const txid = String(i).padStart(2, '0').repeat(32);
    const transactionId = await s.insertTransaction({
      created_at: at,
      updated_at: at,
      transactionId: 0,
      userId: user.userId,
      status: 'completed',
      reference: `ref ${i}`,
      isOutgoing: false,
      satoshis: 1000,
      version: 1,
      lockTime: 0,
      description: 'made up row',
      txid,
    });
    await s.insertOutput({
      created_at: at,
      updated_at: at,
      outputId: 0,
      userId: user.userId,
      transactionId,
      basketId,
      spendable: true,
      change: false,
      outputDescription: 'made up',
      vout: 0,
      satoshis: 1,
      providedBy: 'you',
      purpose: '',
      type: 'custom',
      txid,
      lockingScript: [0x76, 0xa9, i],
      customInstructions: JSON.stringify({ keyID: `k ${i}` }),
    });
  }
  await s.destroy();
};

/** Everything in the database, read past the library. Never changes its version. */
const contents = async () => {
  const db = await openDB(DB);
  const rows: Record<string, unknown> = {};
  for (const name of db.objectStoreNames) rows[name] = await db.getAll(name);
  const out = { version: db.version, rows };
  db.close();
  return out;
};
type Tx = IDBPTransaction<unknown, string[], 'versionchange'>;
type Odd = { index?: boolean; extraStore?: boolean; change?: (tx: Tx) => void };
/** What the next library version does on its first open. */
const raise = async (to: number, opts: Odd = {}) => {
  const db = await openDB(DB, to, {
    upgrade(d, _from, _to, tx) {
      if (opts.index !== false) tx.objectStore('proven_txs').createIndex('height', 'height');
      if (opts.extraStore) d.createObjectStore('something new');
      opts.change?.(tx);
    },
  });
  db.close();
};
const refusal = async () => {
  try {
    const s = await open();
    await s.destroy();
    return 'opened';
  } catch (e) {
    return e;
  }
};

const isNewer = () =>
  (StorageIdb as unknown as { bwxDatabaseIsNewer: (n: string) => Promise<boolean | undefined> }).bwxDatabaseIsNewer(DB);

describe('the wallet database', () => {
  test('the lock screen can ask whether it is newer than this app, and asking changes nothing', async () => {
    expect(await isNewer()).toBe(false);
    expect(await indexedDB.databases()).toEqual([]);
    for (const [to, odd, newer] of [
      [6, {}, false],
      [7, {}, false],
      [7, { extraStore: true }, true],
      [8, {}, true],
    ] as [number, Odd, boolean][]) {
      globalThis.indexedDB = new IDBFactory();
      await makeWallet();
      if (to > 6) await raise(to, odd);
      const was = await contents();
      expect([to, await isNewer()]).toEqual([to, newer]);
      expect(await contents()).toEqual(was);
    }
  });

  test.each([6, 7])('held open at %i, it lets go when a newer app wants to raise it', async (at) => {
    await makeWallet();
    if (at === 7) await raise(7);
    const s = await open();
    let blocked = false;
    const newer = await openDB(DB, 8, { blocked: () => void (blocked = true) });
    expect([newer.version, blocked]).toEqual([8, false]);
    newer.close();
    // The next call says what to do, not that a connection is closing.
    expect(isNewerDatabase(await s.findUsers({ partial: {} }).catch((e: unknown) => e))).toBe(true);
    await s.destroy();
  });

  test('version 6, ours: made and opened as before', async () => {
    await makeWallet();
    const was = await contents();
    expect(was.version).toBe(6);
    await (await open()).destroy();
    expect(await contents()).toEqual(was);
  });

  test('version 7: opens with every row, is still 7 after, and takes new rows', async () => {
    await makeWallet();
    const was = await contents();
    await raise(7);
    const s = await open();
    const { user } = await s.findOrInsertUser(ME);
    for (const [i, name] of BASKETS.entries()) {
      const [basket] = await s.findOutputBaskets({ partial: { userId: user.userId, name } });
      const outs = await s.findOutputs({ partial: { userId: user.userId, basketId: basket.basketId } });
      expect(outs.map((o) => o.customInstructions)).toEqual([JSON.stringify({ keyID: `k ${i}` })]);
    }
    expect((await contents()).rows).toEqual(was.rows);
    const at = new Date(1_767_000_000_000);
    await s.insertProvenTx({
      created_at: at,
      updated_at: at,
      provenTxId: 0,
      txid: 'ee'.repeat(32),
      height: 900_000,
      index: 1,
      merklePath: [1],
      rawTx: [2],
      blockHash: 'cc'.repeat(32),
      merkleRoot: 'dd'.repeat(32),
    });
    await s.destroy();

    // Handed back to the newer version: still its version 7, and its index has the row this build added.
    const db = await openDB(DB, 7, {
      upgrade() {
        throw new Error('the newer version would have to upgrade it again');
      },
    });
    expect(await db.countFromIndex('proven_txs', 'height', 900_000)).toBe(1);
    db.close();
    expect((await contents()).version).toBe(7);
  });

  test.each([8, 9, 100])('version %i: refused with one plain message, and nothing in it changes', async (v) => {
    await makeWallet();
    await raise(v);
    const was = await contents();
    const e = await refusal();
    expect(isNewerDatabase(e)).toBe(true);
    expect((e as Error).message).toBe(NEWER_DATABASE_MESSAGE);
    expect(await contents()).toEqual(was);
  });

  test('a version 7 that is not the one we know: refused, nothing changes', async () => {
    const reindex = (store: string, name: string, path: string | string[], o?: IDBIndexParameters) => (tx: Tx) => {
      tx.objectStore(store).deleteIndex(name);
      tx.objectStore(store).createIndex(name, path, o);
    };
    const odds: Odd[] = [
      { index: false },
      { extraStore: true },
      // The names all match in these; one index is not what it was.
      { change: reindex('proven_txs', 'txid', 'txid', { unique: false }) },
      { change: reindex('outputs', 'userId_basketId', ['basketId', 'userId']) },
      { change: reindex('users', 'identityKey', 'identityKey', { unique: true, multiEntry: true }) },
      { change: reindex('proven_txs', 'height', 'index') },
      { change: (tx) => void tx.objectStore('outputs').createIndex('one more', 'userId') },
      // Same store names, another way of keying the rows.
      {
        change: (tx) => {
          tx.db.deleteObjectStore('monitor_events');
          tx.db.createObjectStore('monitor_events', { keyPath: 'id' });
        },
      },
    ];
    for (const odd of odds) {
      globalThis.indexedDB = new IDBFactory();
      await makeWallet();
      await raise(7, odd);
      const was = await contents();
      expect(isNewerDatabase(await refusal())).toBe(true);
      expect(await contents()).toEqual(was);
    }
  });

  test('a refused database is let go: the newer version can open it straight after', async () => {
    await makeWallet();
    await raise(7, { extraStore: true });
    await refusal();
    const db = await openDB(DB, 8, { blocked: () => expect('blocked by us').toBe('free') });
    expect(db.version).toBe(8);
    db.close();
  });
});

describe('has a newer app used any wallet database here?', () => {
  const idb = (...names: string[]) => ({ databases: async () => names.map((name) => ({ name, version: 6 })) });
  const say = (answers: Record<string, boolean | undefined>) => async (name: string) => answers[name];
  const A = 'wallet-toolbox-mainnet';
  const B = 'wallet-toolbox-testnet';
  test('every one is looked at, and one newer is enough', async () => {
    expect(await newerDatabaseHere({ idb: idb(A, B), isNewer: say({ [A]: false, [B]: true }) })).toBe('yes');
    expect(await newerDatabaseHere({ idb: idb(A, B), isNewer: say({ [A]: undefined, [B]: true }) })).toBe('yes');
    expect(await newerDatabaseHere({ idb: idb(A, B), isNewer: say({ [A]: false, [B]: false }) })).toBe('no');
    expect(await newerDatabaseHere({ idb: idb('blockHeaders', 'txos-1'), isNewer: async () => true })).toBe('no');
  });
  test("couldn't tell is never 'no'", async () => {
    expect(await newerDatabaseHere({ idb: idb(A, B), isNewer: say({ [A]: false }) })).toBe('unknown');
    expect(await newerDatabaseHere({ idb: idb(A), isNewer: () => Promise.reject(new Error('gone')) })).toBe('unknown');
    expect(await newerDatabaseHere({ idb: idb(A), isNewer: () => new Promise(() => undefined), ms: 5 })).toBe(
      'unknown',
    );
    expect(await newerDatabaseHere({ idb: {} })).toBe('unknown');
    expect(await newerDatabaseHere({ idb: { databases: () => new Promise(() => undefined) }, ms: 5 })).toBe('unknown');
  });
  test('with the real library', async () => {
    expect(await newerDatabaseHere()).toBe('no');
    await makeWallet();
    expect(await newerDatabaseHere()).toBe('no');
    await raise(8);
    expect(await newerDatabaseHere()).toBe('yes');
  });
});

test('only a newer database reads as one', () => {
  expect(isNewerDatabase(NEWER_DATABASE_MESSAGE)).toBe(true);
  for (const e of [undefined, null, '', 'Wallet is locked', new Error('VersionError'), {}])
    expect(isNewerDatabase(e)).toBe(false);
});

test('both builds of the storage library say the same words', () => {
  const out = join(import.meta.dir, '../../node_modules/@bsv/wallet-toolbox-client/out');
  for (const f of ['index.client.mjs', 'index.client.cjs'])
    expect(readFileSync(join(out, f), 'utf8')).toContain(`"${NEWER_DATABASE_MESSAGE}"`);
});

/**
 * Every edition (extension, phones, web, Desktop) runs the one background, so these are all the places that open the
 * wallet's database. A new one must use StorageIdb too, and be added here.
 */
test('the database is opened in two places, both through the storage library', () => {
  const src = join(import.meta.dir, '..');
  const files = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? files(join(d, e.name))
        : /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name)
          ? [join(d, e.name)]
          : [],
    );
  const app = files(src).filter((f) => !relative(src, f).startsWith('testing/'));
  const hits = (re: RegExp) =>
    app
      .filter((f) => re.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f))
      .sort();
  expect(hits(/\bcreateWebWallet\(|\bnew StorageIdb\(/)).toEqual(['initWallet.ts', 'services/usbBackupBackground.ts']);
  expect(hits(/(?:openDB|indexedDB\.open)[^\n]*wallet-toolbox/)).toEqual([]);
}, 60_000);
