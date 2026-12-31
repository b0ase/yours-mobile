/**
 * INCIDENT (6-7 Nov 2026, the owner's iPhone, build 6c7b2275): every push to wallet.1sat.app failed with
 *   [deviceActive] the merge did not complete: WERR_INTERNAL: An internal error has occurred. · in processSyncChunk
 *   (provenTxs 3, transactions 4, outputs 47, txLabelMaps 4, provenTxReqs 6, user, longest provenTxReqs.rawTx 2485)
 * so ~$0.60 of change and the seals made since lived only on the phone.
 *
 * Cause: 34 of the page's 47 outputs belonged to transactions the phone took in from the backup (pulled at ~02:36 on
 * 6 Nov, with the backup's times from 3-5 Nov). A pull keeps the sender's time, so no push from the backup's cursor
 * ever carried them, and the backup's sync map for this phone has no id for them. The phone's admission then wrote
 * their coins (spendable, 07:46-07:47), so the coins went in the push without their transactions. The backup's
 * EntityOutput.mergeFind files a coin under syncMap.transaction.idMap[transactionId], gets undefined and queries with
 * it: knex refuses, the server answers WERR_INTERNAL. The carrier that should have sent the parents was gated on the
 * account's registration and sent none (the logged page holds 4 transactions, not 20).
 *
 * Real wallet-toolbox: two StorageIdb stores on fake-indexeddb, the phone and a stand-in for wallet.1sat.app that
 * merges with the toolbox's own processSyncChunk (the same EntityOutput.mergeFind; IndexedDB refuses the undefined id
 * as knex does). The push is the toolbox's syncToWriter, as setActive's propagate and updateBackups run it. The inbound
 * guard is installed as initWallet installs it, with no store registered (the phone's state on 7 Nov). No keys.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PrivateKey, Random, Utils } from '@bsv/sdk';
import { StorageIdb, StorageProvider, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import * as IS from '../services/inboundSync';
import { installFastFakeIdb } from '../testing/fastFakeIdb';
import { createInFlight, makeBackupPush } from '../services/pushView';
import { _setLateSliceRows, confirmed, inHurry, mergedVersions, passKeyOf, SLICE_ROWS } from '../services/pushLate';
import { _forgetPushMemory, _resetPushPasses, addMissingParents, type ParentStore } from '../services/pushParents';

const READER = Symbol.for('bwx.inboundSync.reader');
const DAY = 86_400_000;
const EPOCH = 0;
const svc = {
  chain: 'main',
  getChainTracker: async () => ({ isValidRootForHeight: async () => true }),
  getHeaderForHeight: async () => new Array(80).fill(0),
} as never;

let dbn = 0;
async function idb(name: string) {
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  const n = `pushparents-${name}-${++dbn}`; // its own names: fake-indexeddb is shared across files
  (s as unknown as { dbName: string }).dbName = n;
  await s.migrate(n, `sik-${n}`);
  await s.makeAvailable();
  s.setServices(svc);
  return s;
}

type Row = Record<string, unknown>;
type Page = Record<string, Row[] | undefined>;
const hex = () => Utils.toHex(Random(32));
const bytes = (n: number) => Array.from(Random(n));
const txRow = (userId: number, id: number, txid: string, at: Date, extra: Row = {}) => ({
  created_at: at,
  updated_at: at,
  transactionId: id,
  userId,
  status: 'unproven',
  reference: Utils.toBase64(Random(9)),
  isOutgoing: true,
  satoshis: -75,
  description: 'a test payment',
  version: 1,
  lockTime: 0,
  txid,
  rawTx: bytes(200),
  ...extra,
});
const outRow = (
  userId: number,
  id: number,
  transactionId: number,
  txid: string,
  vout: number,
  at: Date,
  x: Row = {},
) => ({
  created_at: at,
  updated_at: at,
  outputId: id,
  userId,
  transactionId,
  basketId: 1,
  spendable: false,
  change: true,
  vout,
  satoshis: 5000 + vout,
  providedBy: 'storage',
  purpose: 'change',
  type: 'P2PKH',
  txid,
  outputDescription: '',
  scriptLength: 25,
  scriptOffset: 0,
  lockingScript: bytes(25),
  ...x,
});
const ms = (d: unknown) => (d instanceof Date ? d.getTime() : new Date(d as string).getTime());

async function world() {
  const identityKey = PrivateKey.fromRandom().toPublicKey().toString();
  const phone = await idb('phone');
  const server = await idb('server');
  IS._mergeUnchecked(server); // wallet.1sat.app merges with the toolbox's own code
  const pu = (await phone.findOrInsertUser(identityKey)).user.userId;
  const su = (await server.findOrInsertUser(identityKey)).user.userId;
  const pages: Page[] = [];
  /** Per captured page: the pass it belongs to (its cursor) and whether the backup refused it. */
  const passOf = new WeakMap<Page, { since: number; refused: boolean }>();
  const s = server as unknown as { processSyncChunk: (a: unknown, c: Page) => Promise<{ done: boolean }> };
  const merge = s.processSyncChunk.bind(server);
  let yieldAfter: number | undefined;
  /** A fault on the n-th page (from 1): refused, committed but its answer lost (a timeout), or the app killed after it. */
  let fault: { at: number; kind: 'refuse' | 'timeoutCommitted' | 'kill' } | undefined;
  let pageNo = 0;
  s.processSyncChunk = async (a, c) => {
    pages.push(
      Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Array.isArray(v) ? v.map((r) => ({ ...r })) : v])),
    );
    const f = fault && ++pageNo === fault.at ? fault.kind : undefined;
    if (f) fault = undefined; // once
    const meta = { since: ms((a as { since?: unknown }).since ?? 0), refused: f === 'refuse' };
    passOf.set(pages[pages.length - 1], meta);
    if (f === 'refuse') throw new Error('network: the backup refused the page');
    const r = await merge(a, c);
    if (f === 'timeoutCommitted') throw new Error('network: the backup did not answer in time (processSyncChunk)');
    if (f === 'kill' && !r.done) return { ...r, done: true }; // the run ends here; the test relaunches the app
    // An own payment waiting (pushView, perf/phone-seal-speed): a committed page is answered as the last one.
    if (yieldAfter !== undefined && --yieldAfter <= 0 && !r.done) {
      yieldAfter = undefined;
      return { ...r, done: true };
    }
    return r;
  };
  const sm = new WalletStorageManager(identityKey, phone, [server]);
  const push = () => sm.syncToWriter({ identityKey, userId: su }, server as never, phone as never);
  /** The push as build 6c7b2275 sent it on the phone: no parents. */
  const withoutCarrier = async <T>(fn: () => Promise<T>) => {
    const p = phone as unknown as Record<string, unknown>;
    p.getSyncChunk = (StorageIdb.prototype as unknown as Record<symbol, unknown>)[READER];
    try {
      return await fn();
    } finally {
      delete p.getSyncChunk;
    }
  };
  const faultAt = (at: number, kind: 'refuse' | 'timeoutCommitted' | 'kill') => {
    fault = { at, kind };
    pageNo = 0;
  };
  return {
    identityKey,
    phone,
    server,
    pu,
    su,
    pages,
    push,
    withoutCarrier,
    yieldOnce: () => void (yieldAfter = 1),
    faultAt,
    passOf,
  };
}
type World = Awaited<ReturnType<typeof world>>;

/**
 * The phone's own payment, pushed; then `n` transactions of `per` coins each that the extension made and the phone
 * took in from the backup with the backup's older times; then the phone's admission writes their coins.
 */
async function pulledThenAdmitted(w: World, n: number, per: number) {
  const now = Date.now();
  const T0 = new Date(now - 4 * DAY);
  const T1 = new Date(now - DAY);
  await w.phone.insertTransaction(txRow(w.pu, 10, hex(), T1) as never);
  await w.phone.insertOutput(outRow(w.pu, 100, 10, hex(), 0, T1, { spendable: true }) as never);
  await w.push();
  const pulled: { phoneTx: number; serverTx: number; txid: string; outputs: number[] }[] = [];
  for (let i = 0; i < n; i++) {
    const txid = hex();
    const p = { phoneTx: 1000 + i, serverTx: 5000 + i, txid, outputs: [] as number[] };
    await w.server.insertTransaction(txRow(w.su, p.serverTx, txid, T0, { status: 'completed' }) as never);
    const tx = txRow(w.pu, p.phoneTx, txid, T0, { status: 'completed' });
    await w.phone.insertTransaction(tx as never);
    await arrived(w, tx);
    for (let v = 0; v < per; v++) {
      await w.server.insertOutput(outRow(w.su, 50_000 + i * 10 + v, p.serverTx, txid, v, T0) as never);
      const id = 10_000 + i * 10 + v;
      const coin = outRow(w.pu, id, p.phoneTx, txid, v, T0);
      await w.phone.insertOutput(coin as never);
      await arrived(w, coin);
      p.outputs.push(id);
    }
    pulled.push(p);
  }
  for (const p of pulled) for (const id of p.outputs) await w.phone.updateOutput(id, { spendable: true });
  return { pulled, since: T1 };
}

/** These rows of the phone's came from the backup: a pull notes each as it merges it (services/inboundSync.ts). */
const arrived = async (w: World, ...rows: Row[]) => {
  const sik = (s: StorageIdb) => s.getSettings().storageIdentityKey;
  await confirmed(
    passKeyOf(sik(w.phone), sik(w.server), w.identityKey),
    mergedVersions(rows.map((row) => ({ row, at: row.updated_at }))),
  );
};

const serverCoin = async (w: World, txid: string, vout: number) =>
  (await w.server.findOutputs({ partial: { txid, vout } }))[0];

beforeAll(async () => {
  await installFastFakeIdb();
  IS._resetInboundVerifiers();
  IS.installInboundSyncGuard(StorageIdb);
});
beforeEach(async () => {
  await _resetPushPasses();
});
afterEach(() => _setLateSliceRows());
afterAll(() => IS._resetInboundVerifiers());

test('the app sends old rows 400 at a time (the big-wallet case below uses a smaller slice)', () => {
  expect(SLICE_ROWS).toBe(400);
});

describe('a push page carries the rows its own are filed under', () => {
  test('(a) coins of pulled transactions: refused without their parents, filed with them', async () => {
    const w = await world();
    const { pulled } = await pulledThenAdmitted(w, 2, 2);
    // The fixture reproduces the phone: the toolbox refuses the page on the coin's undefined transaction id.
    await expect(w.withoutCarrier(() => w.push())).rejects.toThrow(/transactionId/);
    expect((await serverCoin(w, pulled[0].txid, 0)).spendable).toBe(false);

    await w.push();
    for (const p of pulled) for (let v = 0; v < 2; v++) expect((await serverCoin(w, p.txid, v)).spendable).toBe(true);
    // Filed under the backup's own rows: no transaction or coin was inserted twice.
    for (const p of pulled) {
      expect(await w.server.findTransactions({ partial: { txid: p.txid } })).toHaveLength(1);
      expect(await w.server.findOutputs({ partial: { txid: p.txid } })).toHaveLength(2);
    }
  });

  test('(b) a parent already on the page is not added again', async () => {
    const w = await world();
    const { pulled } = await pulledThenAdmitted(w, 1, 1);
    const own = hex();
    await w.phone.insertTransaction(txRow(w.pu, 30, own, new Date()) as never);
    await w.phone.insertOutput(outRow(w.pu, 300, 30, own, 0, new Date(), { spendable: true }) as never);
    w.pages.length = 0;
    await w.push();
    const ids = w.pages.flatMap((p) => (p.transactions ?? []).map((t) => t.transactionId));
    expect(ids.filter((id) => id === 30)).toHaveLength(1);
    expect(ids.filter((id) => id === pulled[0].phoneTx)).toHaveLength(1);
    for (const p of w.pages) {
      const onPage = (p.transactions ?? []).map((t) => t.transactionId);
      expect(new Set(onPage).size).toBe(onPage.length);
    }
  });

  test('(c) an added parent changes no time or status, on the backup or the phone (the phone writes nothing)', async () => {
    const w = await world();
    const { pulled } = await pulledThenAdmitted(w, 1, 1);
    const p = pulled[0];
    // Clocks disagree: the backup's copy is completed at a time *older* than the phone's unproven copy. A plain copy of
    // the phone's row would be "newer" and set the backup back to unproven.
    await w.server.updateTransaction(p.serverTx, {
      status: 'completed',
      updated_at: new Date(Date.now() - 5 * DAY),
    } as never);
    await w.phone.updateTransaction(p.phoneTx, {
      status: 'unproven',
      updated_at: new Date(Date.now() - 4 * DAY),
    } as never);
    await arrived(w, (await w.phone.findTransactions({ partial: { transactionId: p.phoneTx } }))[0] as never);
    const before = (await w.server.findTransactions({ partial: { transactionId: p.serverTx } }))[0];
    const snapshot = async () =>
      JSON.stringify([
        (await w.phone.findTransactions({ partial: {} })).map((t) => [t.transactionId, t.status, ms(t.updated_at)]),
        (await w.phone.findOutputs({ partial: {} })).map((o) => [o.outputId, o.spendable, o.spentBy, ms(o.updated_at)]),
      ]);
    const phoneBefore = await snapshot();
    w.pages.length = 0;
    await w.push();
    const after = (await w.server.findTransactions({ partial: { transactionId: p.serverTx } }))[0];
    expect(after.status).toBe('completed');
    expect(ms(after.updated_at)).toBe(ms(before.updated_at));
    expect(after.rawTx).toEqual(before.rawTx);
    expect(await snapshot()).toBe(phoneBefore);
    // On the wire: the phone's status as it holds it, the epoch as its time (never refreshed), no proof id.
    const sent = w.pages.flatMap((pg) => pg.transactions ?? []).find((t) => t.transactionId === p.phoneTx)!;
    expect(sent.status).toBe('unproven');
    expect(ms(sent.updated_at)).toBe(EPOCH);
    expect(sent.provenTxId).toBeUndefined();
  });

  /** Every row the pass owes (changed at or after its cursor) went exactly once, as itself (never as an epoch copy). */
  const expectEachOnce = async (w: World, since: Date) => {
    const owed = {
      transactions: (await w.phone.findTransactions({ partial: { userId: w.pu }, since })).map((t) => t.transactionId),
      outputs: (await w.phone.findOutputs({ partial: { userId: w.pu }, since })).map((o) => o.outputId),
    };
    for (const [key, idKey] of [
      ['transactions', 'transactionId'],
      ['outputs', 'outputId'],
    ] as const) {
      const sent = w.pages.flatMap((p) => (p[key] ?? []).filter((r) => ms(r.updated_at) >= since.getTime()));
      const count = new Map<unknown, number>();
      for (const r of sent) count.set(r[idKey], (count.get(r[idKey]) ?? 0) + 1);
      for (const id of owed[key]) expect([key, id, count.get(id)]).toEqual([key, id, 1]);
      expect(sent).toHaveLength(owed[key].length);
    }
  };

  test('(d) over many pages, with the parents share cutting pages short, every row goes exactly once', async () => {
    const w = await world();
    const { pulled, since } = await pulledThenAdmitted(w, 60, 1);
    for (let i = 0; i < 6; i++) {
      const txid = hex();
      await w.phone.insertTransaction(txRow(w.pu, 30 + i, txid, new Date()) as never);
      for (let v = 0; v < 2; v++)
        await w.phone.insertOutput(
          outRow(w.pu, 300 + i * 10 + v, 30 + i, txid, v, new Date(), { spendable: true }) as never,
        );
    }
    w.pages.length = 0;
    await w.push();
    expect(w.pages.length).toBeGreaterThanOrEqual(3);
    // The first page is 64 rows: at most 16 of its additions are parents, so its coins end early.
    expect((w.pages[0].transactions ?? []).filter((t) => ms(t.updated_at) === EPOCH)).toHaveLength(16);
    expect(w.pages[0].outputs!.length).toBeLessThan(64 - 7);
    await expectEachOnce(w, since);
    for (const p of pulled) expect((await serverCoin(w, p.txid, 0)).spendable).toBe(true);
  });

  test('(d) a pass that stops after a page and goes on later still sends every row once, new ones too', async () => {
    const w = await world();
    const { pulled, since } = await pulledThenAdmitted(w, 20, 3);
    const last = pulled[0]; // its coins are on the first page, so that page carries it (as a no-op parent)
    const T0 = new Date(Date.now() - 4 * DAY);
    await w.server.updateTransaction(last.serverTx, { status: 'unproven', updated_at: T0 } as never);
    await w.phone.updateTransaction(last.phoneTx, { status: 'unproven', updated_at: T0 } as never);
    w.pages.length = 0;
    w.yieldOnce(); // an own payment waits: the push ends after its first committed page
    await w.push();
    expect(w.pages).toHaveLength(1);
    // The payment: a new transaction and coin, written while the pass is half done. The backup counted the first page's
    // parents into its transaction offset; without taking them off again this transaction would be skipped.
    // New rows take the next ids, after every row the pass has read (as the store's own ids would).
    const txid = hex();
    await w.phone.insertTransaction(txRow(w.pu, 9_999, txid, new Date()) as never);
    await w.phone.insertOutput(outRow(w.pu, 99_999, 9_999, txid, 0, new Date(), { spendable: true }) as never);
    // Meanwhile the phone learns a pulled transaction is mined: that row joins the pass, at its place among the rows
    // the pass has read (its first page carried it only as a no-op parent).
    await w.phone.updateTransaction(last.phoneTx, { status: 'completed' } as never);
    await w.push();
    await expectEachOnce(w, since);
    expect((await w.server.findTransactions({ partial: { transactionId: last.serverTx } }))[0].status).toBe(
      'completed',
    );
    expect(await w.server.findTransactions({ partial: { txid } })).toHaveLength(1);
    expect((await serverCoin(w, txid, 0)).spendable).toBe(true);
    for (const p of pulled) expect((await serverCoin(w, p.txid, 2)).spendable).toBe(true);
  });

  test('a page the backup refused is not counted: the retry sends the same rows', async () => {
    const w = await world();
    const { pulled, since } = await pulledThenAdmitted(w, 3, 1);
    const s = w.server as unknown as { processSyncChunk: (...a: unknown[]) => Promise<unknown> };
    const real = s.processSyncChunk;
    s.processSyncChunk = async () => {
      throw new Error('network: the backup did not answer in time (processSyncChunk)');
    };
    await expect(w.push()).rejects.toThrow(/did not answer/);
    s.processSyncChunk = real;
    w.pages.length = 0;
    await w.push();
    await expectEachOnce(w, since);
    for (const p of pulled) expect((await serverCoin(w, p.txid, 0)).spendable).toBe(true);
  });
});

/**
 * The app relaunches mid-pass (iOS kills it, or a timed-out push then a backgrounding): the pass's memory is gone while
 * the backup's offsets still count the parents earlier pages carried. Review of 13196734: a fresh memory took those
 * offsets as they were, overshot, skipped the rows in between, and the backup's cursor moved past them for good. Now a
 * pass this device has no memory of is read again from its start: rows the backup holds come again as no-ops.
 */
describe('an item whose basket this device learned from the backup (three-device test, 30 Dec 2026)', () => {
  /** The item's basket and coin came from the backup with their older times; the device then admits the coin. */
  const itemFromBackup = async (w: World, onServer: 'has the basket' | 'lost the basket' = 'has the basket') => {
    const T0 = new Date(Date.now() - 4 * DAY);
    const T1 = new Date(Date.now() - DAY);
    await w.phone.insertTransaction(txRow(w.pu, 10, hex(), T1) as never);
    await w.phone.insertOutput(outRow(w.pu, 100, 10, hex(), 0, T1, { spendable: true }) as never);
    await w.push();
    const basket = (id: number, userId: number) => ({
      created_at: T0,
      updated_at: T0,
      basketId: id,
      userId,
      name: '1sat',
      numberOfDesiredUTXOs: 0,
      minimumDesiredUTXOValue: 0,
      isDeleted: false,
    });
    const txid = hex();
    const item = { satoshis: 1, change: false, purpose: '', providedBy: 'you' };
    if (onServer === 'has the basket') await w.server.insertOutputBasket(basket(77, w.su) as never);
    await w.server.insertTransaction(txRow(w.su, 5000, txid, T0, { status: 'completed' }) as never);
    const theirs = onServer === 'has the basket' ? 77 : undefined;
    await w.server.insertOutput(outRow(w.su, 50_000, 5000, txid, 0, T0, { ...item, basketId: theirs }) as never);
    const mine = [
      basket(42, w.pu),
      txRow(w.pu, 1000, txid, T0, { status: 'completed' }),
      outRow(w.pu, 10_000, 1000, txid, 0, T0, { ...item, basketId: 42 }),
    ];
    await w.phone.insertOutputBasket(mine[0] as never);
    await w.phone.insertTransaction(mine[1] as never);
    await w.phone.insertOutput(mine[2] as never);
    await arrived(w, ...mine);
    await w.phone.updateOutput(10_000, { spendable: true });
    return txid;
  };
  const nameAt = async (w: World, txid: string) => {
    const id = (await serverCoin(w, txid, 0)).basketId;
    return (await w.server.findOutputBaskets({ partial: { basketId: id } }))[0]?.name;
  };

  test('the push carries the basket, so the item is filed and later payments go too', async () => {
    const w = await world();
    const txid = await itemFromBackup(w);
    w.pages.length = 0;
    await w.push();
    const sent = w.pages.flatMap((p) => p.outputBaskets ?? []).filter((b) => b.basketId === 42);
    expect(sent.map((b) => [b.name, ms(b.updated_at)])).toEqual([['1sat', EPOCH]]);
    expect((await serverCoin(w, txid, 0)).spendable).toBe(true);
    expect(await nameAt(w, txid)).toBe('1sat');
    expect(await w.server.findOutputBaskets({ partial: { userId: w.su, name: '1sat' } })).toHaveLength(1);
    const later = hex();
    await w.phone.insertTransaction(txRow(w.pu, 2000, later, new Date()) as never);
    await w.phone.insertOutput(outRow(w.pu, 20_000, 2000, later, 0, new Date(), { spendable: true }) as never);
    await w.push();
    expect((await serverCoin(w, later, 0)).spendable).toBe(true);
  });

  test('a device already stuck on that page gets going again by itself', async () => {
    const w = await world();
    const txid = await itemFromBackup(w);
    // As released: the page goes without the basket, and is refused each time.
    for (let i = 0; i < 2; i++) await expect(w.withoutCarrier(() => w.push())).rejects.toThrow();
    const later = hex();
    await w.phone.insertTransaction(txRow(w.pu, 2000, later, new Date()) as never);
    await w.phone.insertOutput(outRow(w.pu, 20_000, 2000, later, 0, new Date(), { spendable: true }) as never);
    await w.push();
    expect(await nameAt(w, txid)).toBe('1sat');
    expect((await serverCoin(w, later, 0)).spendable).toBe(true);
  });

  test('the basket’s settings on the backup are never changed by it', async () => {
    const w = await world();
    await itemFromBackup(w);
    await w.server.updateOutputBasket(77, { numberOfDesiredUTXOs: 9 } as never);
    await w.push();
    expect((await w.server.findOutputBaskets({ partial: { basketId: 77 } }))[0].numberOfDesiredUTXOs).toBe(9);
  });
});

describe('a relaunch in the middle of a push pass skips nothing', () => {
  /** A pass of several pages; a fault on page `at`; the app relaunches; meanwhile a payment and a proof land. */
  const scenario = async (kind: 'refuse' | 'timeoutCommitted' | 'kill', at: number, lost = false) => {
    const w = await world();
    const { pulled, since } = await pulledThenAdmitted(w, 20, 3);
    const first = pulled[0]; // its coins are on the first page, which carries it as a no-op parent
    const T0 = new Date(Date.now() - 4 * DAY);
    await w.server.updateTransaction(first.serverTx, { status: 'unproven', updated_at: T0 } as never);
    await w.phone.updateTransaction(first.phoneTx, { status: 'unproven', updated_at: T0 } as never);
    w.pages.length = 0;
    w.faultAt(at, kind);
    await w.push().catch(() => undefined);
    // The relaunch: this process's memory is gone; the record kept before each page stays (unless `lost`).
    if (lost) await _resetPushPasses();
    else _forgetPushMemory();
    const txid = hex();
    await w.phone.insertTransaction(txRow(w.pu, 9_999, txid, new Date()) as never);
    await w.phone.insertOutput(outRow(w.pu, 99_999, 9_999, txid, 0, new Date(), { spendable: true }) as never);
    await w.phone.updateTransaction(first.phoneTx, { status: 'completed' } as never);
    await w.push();
    // Nothing skipped: every row the pass owes reached the backup, as the phone holds it.
    const owedTx = await w.phone.findTransactions({ partial: { userId: w.pu }, since });
    const owedOut = await w.phone.findOutputs({ partial: { userId: w.pu }, since });
    const sent = (key: string, idKey: string, id: unknown) =>
      w.pages.flatMap((p) => p[key] ?? []).filter((r) => r[idKey] === id && ms(r.updated_at) >= since.getTime()).length;
    for (const t of owedTx)
      expect([t.transactionId, sent('transactions', 'transactionId', t.transactionId) >= 1]).toEqual([
        t.transactionId,
        true,
      ]);
    for (const o of owedOut)
      expect([o.outputId, sent('outputs', 'outputId', o.outputId) >= 1]).toEqual([o.outputId, true]);
    expect((await w.server.findTransactions({ partial: { transactionId: first.serverTx } }))[0].status).toBe(
      'completed',
    );
    expect((await serverCoin(w, txid, 0)).spendable).toBe(true);
    for (const p of pulled) for (let v = 0; v < 3; v++) expect((await serverCoin(w, p.txid, v)).spendable).toBe(true);
    // Re-sent rows were no-ops: one row per transaction and coin on the backup.
    expect(await w.server.findTransactions({ partial: { txid } })).toHaveLength(1);
    for (const p of pulled) expect(await w.server.findOutputs({ partial: { txid: p.txid } })).toHaveLength(3);
    // With the kept record the pass goes on where it was: no coin is read again (a restart from 0 would re-send them
    // and grow the backup's offsets by a whole pass).
    // Counted per pass, over the pages the backup committed (a refused page comes again whole, by design).
    const committedSends = new Map<string, number>();
    for (const pg of w.pages) {
      const m = w.passOf.get(pg);
      if (!m || m.refused) continue;
      for (const o of pg.outputs ?? []) {
        const k = `${m.since}|${String(o.outputId)}`;
        committedSends.set(k, (committedSends.get(k) ?? 0) + 1);
      }
    }
    const twice = [...committedSends].filter(([, n]) => n > 1).map(([k]) => k);
    if (!lost) expect(twice).toEqual([]);
    return { pages: w.pages.length, resent: twice.length };
  };
  for (const kind of ['kill', 'refuse', 'timeoutCommitted'] as const)
    for (const at of [1, 2, 3]) {
      // every page of the pass: two with rows, then its empty last one
      test(`${kind} on page ${at}, then a relaunch: it goes on where it was`, async () => {
        expect((await scenario(kind, at)).pages).toBeGreaterThan(at);
      });
      test(`${kind} on page ${at}, then a relaunch with the record lost: read again, nothing skipped`, async () => {
        expect((await scenario(kind, at, true)).pages).toBeGreaterThan(at);
      });
    }
});

/**
 * A coin whose transaction is unsigned or unprocessed (third review): a backup that lacks such a transaction would fail
 * it as abandoned, so it never goes as a no-op parent. The page ends just before the coin, what comes before it is
 * committed, and the pass waits there until this device's own TaskFailAbandoned fails it (5 minutes, at the next
 * monitor run) or it moves on; then the coin goes. A page with nothing before the coin is not sent.
 */
describe('a coin whose transaction is unsigned or unprocessed waits; the pass goes on once that moves on', () => {
  const captureLog = () => {
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    return { lines, restore: () => spy.mockRestore() };
  };
  /** 3 pulled transactions with a coin each; the 2nd is `status` on both copies, with the backup's old time. */
  const stuck = async (status: string) => {
    const w = await world();
    const { pulled, since } = await pulledThenAdmitted(w, 3, 1);
    const p = pulled[1];
    const T0 = new Date(Date.now() - 4 * DAY);
    await w.server.updateTransaction(p.serverTx, { status, updated_at: T0 } as never);
    await w.phone.updateTransaction(p.phoneTx, { status, updated_at: T0 } as never);
    return { w, p, pulled, since };
  };
  const firstPushWaits = async (w: World, p: { txid: string }, status: string, pulled: { txid: string }[]) => {
    const log = captureLog();
    try {
      // The page before the coin commits; the next one would start with it and carry nothing: not sent.
      await expect(w.push()).rejects.toThrow(`push waits for ${p.txid} (${status})`);
    } finally {
      log.restore();
    }
    expect(log.lines.filter((l) => l.includes('push waits for'))).toEqual([
      `[deviceSync] push waits for ${p.txid} (${status})`,
    ]);
    expect((await serverCoin(w, pulled[0].txid, 0)).spendable).toBe(true); // before it: committed
    expect((await serverCoin(w, p.txid, 0)).spendable).toBe(false); // it and the rest wait
    expect((await serverCoin(w, pulled[2].txid, 0)).spendable).toBe(false);
    expect((await w.server.findTransactions({ partial: { txid: p.txid } }))[0].status).toBe(status);
  };

  for (const status of ['unsigned', 'unprocessed'])
    for (const after of ['failed', 'completed'])
      for (const relaunch of ['none', 'memory', 'record lost'] as const)
        test(`${status} → ${after}, relaunch: ${relaunch}`, async () => {
          const { w, p, pulled, since } = await stuck(status);
          await firstPushWaits(w, p, status, pulled);
          // A retry while it is still stuck: still nothing past it, nothing skipped.
          await expect(w.push()).rejects.toThrow('push waits for');
          if (relaunch === 'memory') _forgetPushMemory();
          if (relaunch === 'record lost') await _resetPushPasses();
          // The wallet's abandoned-task check fails it (or it goes out and is mined): the row joins the pass's window.
          await w.phone.updateTransaction(p.phoneTx, { status: after } as never);
          await w.push();
          for (const q of pulled) expect((await serverCoin(w, q.txid, 0)).spendable).toBe(true);
          expect((await w.server.findTransactions({ partial: { txid: p.txid } }))[0].status).toBe(after);
          // Every row the pass owes went, as itself.
          const owed = await w.phone.findOutputs({ partial: { userId: w.pu }, since });
          for (const o of owed)
            expect([
              o.outputId,
              w.pages.some((pg) => (pg.outputs ?? []).some((r) => r.outputId === o.outputId)),
            ]).toEqual([o.outputId, true]);
        });

  test('a waiting push never runs a wallet task: a stale unsigned transaction stays unsigned until the wallet-open sweep', async () => {
    const pushParents = await import('../services/pushParents');
    expect(Object.keys(pushParents).filter((k) => /sweep|task|monitor/i.test(k))).toEqual([]);
    const { w, p, pulled } = await stuck('unsigned'); // its time is 4 days old: well past the 5-minute cut-off
    await firstPushWaits(w, p, 'unsigned', pulled);
    await expect(w.push()).rejects.toThrow('push waits for');
    await new Promise((r) => setTimeout(r, 20));
    expect((await w.phone.findTransactions({ partial: { transactionId: p.phoneTx } }))[0].status).toBe('unsigned');
  });

  for (const kind of ['refuse', 'timeoutCommitted'] as const)
    test(`a ${kind} right after the transaction clears: the coin still arrives`, async () => {
      const { w, p, pulled } = await stuck('unsigned');
      await firstPushWaits(w, p, 'unsigned', pulled);
      await w.phone.updateTransaction(p.phoneTx, { status: 'failed' } as never);
      w.faultAt(1, kind);
      await w.push().catch(() => undefined);
      _forgetPushMemory();
      await w.push();
      for (const q of pulled) expect((await serverCoin(w, q.txid, 0)).spendable).toBe(true);
    });
});

/**
 * The page the phone failed on (diag-1107/work/chunk-listing.txt), by the phone's own ids, with made-up txids and
 * bytes. 6 Nov ~02:37: the phone pushes its own rows; it takes in 12 of the extension's transactions with their 3-5 Nov
 * times; then admissions, two seals, proofs and re-stamped proof requests. The first push page is then exactly the
 * logged one: provenTxs 3, transactions 4, outputs 47, txLabelMaps 4, provenTxReqs 6, user.
 */
describe("the phone's 7 Nov page", () => {
  test('refused as logged without parents; with them it carries 16 parents and the push completes', async () => {
    const w = await world();
    const now = Date.now();
    const tOld = new Date(now - 6 * DAY);
    const tExt = new Date(now - 4 * DAY);
    const tOwn = new Date(now - 2 * DAY);
    const txids = new Map<number, string>();
    const txidOf = (id: number) => txids.get(id) ?? (txids.set(id, hex()), txids.get(id)!);
    const P = w.phone;

    // Old history (pushed long ago): the six proof requests' transactions, the two labels, tx 318 and its 3 outputs.
    const reqs: [number, number, number][] = [
      [1, 2, 430],
      [2, 3, 1326],
      [5, 7, 464],
      [6, 8, 463],
      [7, 9, 2485],
      [8, 10, 664],
    ];
    for (const [, txId] of reqs)
      await P.insertTransaction(txRow(w.pu, txId, txidOf(txId), tOld, { status: 'completed' }) as never);
    for (const [reqId, txId, raw] of reqs)
      await P.insertProvenTxReq({
        created_at: tOld,
        updated_at: tOld,
        provenTxReqId: reqId,
        txid: txidOf(txId),
        status: 'completed',
        attempts: 1,
        notified: true,
        history: '{}',
        notify: JSON.stringify({ transactionIds: [txId] }),
        rawTx: bytes(raw),
      } as never);
    for (const [id, label] of [
      [33, 'admin originator yours-mobile'],
      [60, 'admin month 2026-11'],
    ] as const)
      await P.insertTxLabel({
        created_at: tOld,
        updated_at: tOld,
        txLabelId: id,
        userId: w.pu,
        label,
        isDeleted: false,
      } as never);
    await P.insertTransaction(txRow(w.pu, 318, txidOf(318), tOld, { status: 'completed' }) as never);
    for (const [id, vout] of [
      [1439, 5],
      [1440, 0],
      [1441, 3],
    ])
      await P.insertOutput(
        outRow(w.pu, id, 318, txidOf(318), vout, tOld, { basketId: undefined, change: false, type: 'custom' }) as never,
      );

    // The phone's own payments up to 6 Nov 02:03 (pushed): 392, 394, 395, 399, 400 and their coins.
    // Their newest row (399, proven later) set the pass's cursor; the rest are a little older.
    const tEarlier = new Date(tOwn.getTime() - 600_000);
    for (const id of [392, 394, 395, 399, 400])
      await P.insertTransaction(txRow(w.pu, id, txidOf(id), id === 399 ? tOwn : tEarlier) as never);
    for (const [id, tx, vout] of [
      [1632, 392, 1],
      [1637, 394, 1],
      [1639, 395, 1],
      [1646, 399, 0],
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((v) => [1647 + v, 400, v]),
    ])
      await P.insertOutput(outRow(w.pu, id, tx, txidOf(tx), vout, tEarlier, { spendable: true }) as never);
    await w.push();

    // The extension's transactions, on the backup and taken in by the phone with their own (older) times.
    const ext: [number, [number, number][]][] = [
      [
        416,
        [
          [1699, 2],
          [1700, 3],
          [1701, 4],
          [1702, 5],
          [1703, 6],
          [1705, 8],
          [1706, 9],
        ],
      ],
      [417, [[1708, 1]]],
      [418, [[1710, 1]]],
      [419, [[1712, 1]]],
      [420, [[1714, 1]]],
      [421, [[1716, 0]]],
      [
        422,
        [
          [1720, 3],
          [1721, 4],
          [1724, 7],
          [1725, 8],
          [1726, 9],
        ],
      ],
      [
        423,
        [
          [1728, 7],
          [1729, 5],
          [1730, 1],
          [1731, 3],
          [1732, 2],
          [1733, 0],
          [1734, 6],
        ],
      ],
      [
        424,
        [
          [1737, 2],
          [1738, 3],
          [1739, 4],
          [1740, 5],
          [1741, 6],
          [1742, 7],
          [1743, 8],
          [1744, 9],
        ],
      ],
      [
        425,
        [
          [1747, 2],
          [1748, 3],
        ],
      ],
      [427, [[1750, 0]]],
      [429, [[1752, 0]]],
    ];
    let serverOut = 257_000;
    for (const [id, outs] of ext) {
      const serverId = 36_000 + id;
      await w.server.insertTransaction(txRow(w.su, serverId, txidOf(id), tExt) as never);
      await P.insertTransaction(txRow(w.pu, id, txidOf(id), tExt) as never);
      for (const [oid, vout] of outs) {
        await w.server.insertOutput(outRow(w.su, ++serverOut, serverId, txidOf(id), vout, tExt) as never);
        await P.insertOutput(outRow(w.pu, oid, id, txidOf(id), vout, tExt) as never);
      }
    }

    // 6-7 Nov on the phone: proofs, two seals with their labels and coins, re-stamped requests, admissions.
    const at = () => new Date();
    await P.updateUser(w.pu, { updated_at: at() } as never);
    for (const [pid, tx] of [
      [364, 399],
      [365, 400],
      [366, 430],
    ])
      await P.insertProvenTx({
        created_at: at(),
        updated_at: at(),
        provenTxId: pid,
        txid: txidOf(tx),
        height: 974_243,
        index: 0,
        merklePath: bytes(40),
        rawTx: bytes(300),
        blockHash: hex(),
        merkleRoot: hex(),
      } as never);
    await P.updateTransaction(399, { status: 'completed', provenTxId: 364 } as never);
    await P.updateTransaction(400, { status: 'completed', provenTxId: 365 } as never);
    await P.insertTransaction(txRow(w.pu, 430, txidOf(430), at(), { status: 'completed', provenTxId: 366 }) as never);
    await P.insertTransaction(txRow(w.pu, 431, txidOf(431), at()) as never);
    await P.updateOutput(1651, { spendable: false, spentBy: 430 } as never);
    await P.insertOutput(
      outRow(w.pu, 1753, 430, txidOf(430), 0, at(), {
        basketId: undefined,
        change: false,
        type: 'custom',
        satoshis: 0,
      }) as never,
    );
    await P.insertOutput(outRow(w.pu, 1754, 430, txidOf(430), 1, at(), { spentBy: 431 }) as never);
    await P.insertOutput(
      outRow(w.pu, 1755, 431, txidOf(431), 0, at(), {
        basketId: undefined,
        change: false,
        type: 'custom',
        satoshis: 0,
      }) as never,
    );
    await P.insertOutput(outRow(w.pu, 1756, 431, txidOf(431), 1, at(), { spendable: true }) as never);
    for (const tx of [430, 431])
      for (const label of [60, 33])
        await P.insertTxLabelMap({
          created_at: at(),
          updated_at: at(),
          transactionId: tx,
          txLabelId: label,
          isDeleted: false,
        } as never);
    for (const [reqId] of reqs) await P.updateProvenTxReq(reqId, { history: '{"notes":[]}' } as never);
    for (const id of [1439, 1440, 1441, 1632, 1637, 1639]) await P.updateOutput(id, { spendable: false } as never);
    for (const [, outs] of ext) for (const [oid] of outs) await P.updateOutput(oid, { spendable: true } as never);

    const shape = (p: Page) =>
      Object.fromEntries(
        ['provenTxs', 'transactions', 'outputs', 'txLabelMaps', 'outputTagMaps', 'provenTxReqs'].map((k) => [
          k,
          p[k]?.length ?? 0,
        ]),
      );
    w.pages.length = 0;
    await expect(w.withoutCarrier(() => w.push())).rejects.toThrow(/transactionId/);
    expect(shape(w.pages[0])).toEqual({
      provenTxs: 3,
      transactions: 4,
      outputs: 47,
      txLabelMaps: 4,
      outputTagMaps: 0,
      provenTxReqs: 6,
    });
    expect(w.pages[0].provenTxReqs!.reduce((m, r) => Math.max(m, (r.rawTx as number[]).length), 0)).toBe(2485);

    w.pages.length = 0;
    await _resetPushPasses();
    await w.push();
    // The parents' share of a 64-row page is 16 and the coins' 16 parents use it up, so the label links (and what
    // follows them) go on the next page, with their labels.
    expect(shape(w.pages[0])).toEqual({
      provenTxs: 3,
      transactions: 20,
      outputs: 47,
      txLabelMaps: 0,
      outputTagMaps: 0,
      provenTxReqs: 0,
    });
    expect(shape(w.pages[1])).toMatchObject({ txLabelMaps: 4, provenTxReqs: 6 });
    expect(w.pages[1].txLabels!.map((l) => l.txLabelId).sort()).toEqual([33, 60]);
    const parents = w.pages[0].transactions!.filter((t) => ms(t.updated_at) === EPOCH).map((t) => t.transactionId);
    expect(parents.sort((a, b) => Number(a) - Number(b))).toEqual([
      318, 392, 394, 395, 416, 417, 418, 419, 420, 421, 422, 423, 424, 425, 427, 429,
    ]);
    for (const [id, outs] of ext)
      for (const [, vout] of outs) expect((await serverCoin(w, txidOf(id), vout)).spendable).toBe(true);
    expect((await serverCoin(w, txidOf(400), 4)).spendable).toBe(false);
    expect((await serverCoin(w, txidOf(431), 1)).spendable).toBe(true);
    expect(await w.server.findTxLabelMaps({ partial: {} })).toHaveLength(4);
  });
});

describe('addMissingParents on its own', () => {
  const store = (parent: Row = {}): ParentStore & { scans: number } => {
    const st = {
      scans: 0,
      getSettings: () => ({ storageIdentityKey: 'phone' }),
      findUsers: async () => [{ userId: 1 }],
      findTransactions: async (a: { partial: Record<string, unknown>; paged?: unknown }) => {
        if (a.paged || a.partial.transactionId === undefined) st.scans++; // only lookups by key are expected
        return [{ transactionId: 5, status: 'completed', updated_at: new Date(0), ...parent }];
      },
      findOutputs: async () => [],
      findTxLabels: async () => [],
      findOutputTags: async () => [],
      findOutputBaskets: async () => [],
      findProvenTxs: async () => [],
    };
    return st;
  };
  const page = () => ({
    transactions: [] as Row[],
    outputs: [{ outputId: 1, transactionId: 5, updated_at: new Date() }],
  });
  const args = { identityKey: 'id', since: new Date(1), offsets: [{ name: 'transaction', offset: 0 }], maxItems: 64 };

  test('a parent goes only to an entity the page shows the pass has read in full, found by its key alone', async () => {
    const s1 = store();
    const notRead = { outputs: page().outputs } as { transactions?: Row[]; outputs: Row[] };
    const r = await addMissingParents(s1, args, notRead);
    expect(notRead.transactions).toBeUndefined();
    expect(r.notExhausted).toEqual(['transactions']);
    const q = page();
    await addMissingParents(s1, args, q);
    expect(q.transactions.map((t) => t.transactionId)).toEqual([5]);
    expect(s1.scans).toBe(0);
  });

  test('a parent an earlier page of the pass carried is not sent again', async () => {
    const p = page();
    await addMissingParents(store(), args, p, { filed: new Map([['transactions', new Set([5])]]) });
    expect(p.transactions).toHaveLength(0);
  });

  test('a no-op parent goes in any state but unsigned or unprocessed; before those the page ends', async () => {
    for (const parent of [
      { status: 'completed' },
      { status: 'unproven' },
      { status: 'sending' },
      { status: 'failed' },
      { status: 'nosend' },
      { status: 'nosend', noSendExpiryMode: 'blocks' },
      { status: 'nonfinal' },
      { status: 'unfail' },
    ]) {
      const p = page();
      const r = await addMissingParents(store(parent), args, p);
      expect([parent.status, p.transactions.length, p.outputs.length, r.waitsFor]).toEqual([
        parent.status,
        1,
        1,
        undefined,
      ]);
    }
    for (const status of ['unsigned', 'unprocessed']) {
      const p = page();
      const r = await addMissingParents(store({ status }), args, p);
      expect([status, p.transactions.length, p.outputs.length]).toEqual([status, 0, 0]);
      expect(r.waitsFor).toEqual({ txid: '#5', status });
      expect(r.net).toEqual({}); // not counted as read: the next page starts with it
    }
  });
});

describe('rows the backup’s cursor has passed (services/pushLate.ts, three-device test, 30 Dec 2026)', () => {
  const MIN = 60_000;
  const later = (m: number) => new Date(Date.now() + m * MIN);
  /** A payment of `coins` coins written on the phone at `at`. */
  const pays = async (w: World, id: number, at: Date, x: { tx?: Row; coin?: Row; coins?: number } = {}) => {
    const txid = hex();
    await w.phone.insertTransaction(txRow(w.pu, id, txid, at, x.tx) as never);
    for (let v = 0; v < (x.coins ?? 1); v++)
      await w.phone.insertOutput(outRow(w.pu, id * 10 + v, id, txid, v, at, { spendable: true, ...x.coin }) as never);
    return txid;
  };
  /** Another device's clock is 5 minutes fast: a payment with its time has been pushed. */
  const aheadBy5 = async (w: World) => {
    const txid = await pays(w, 10, later(5));
    await w.push();
    return txid;
  };
  /** The device sync's own push, with its share of the catch-up. */
  const routine = (w: World) => {
    let more = 0;
    const storage = {
      getAuth: async () => ({ identityKey: w.identityKey, userId: w.su }),
      syncToWriter: (_a: unknown, writer: object) =>
        new WalletStorageManager(w.identityKey, w.phone, [w.server]).syncToWriter(
          { identityKey: w.identityKey, userId: w.su },
          writer as never,
          w.phone as never,
        ),
    };
    const push = makeBackupPush({
      storage,
      backups: () => [{ storage: w.server }],
      waiting: () => false,
      inFlightFor: () => createInFlight(),
      onMore: () => void more++,
    });
    return { push, more: () => more };
  };
  const rowsSent = (w: World) =>
    w.pages.flatMap((p) => Object.entries(p).flatMap(([k, v]) => (Array.isArray(v) ? v.map((r) => ({ k, r })) : [])));

  test('a payment made after a fast clock moved the cursor reaches the backup, with its change', async () => {
    const w = await world();
    await aheadBy5(w);
    const txid = await pays(w, 20, new Date(), { coins: 3 });
    await w.push();
    for (let v = 0; v < 3; v++) expect((await serverCoin(w, txid, v))?.spendable).toBe(true);
    // Once: the next push has nothing to say about it.
    w.pages.length = 0;
    await w.push();
    expect(rowsSent(w).filter(({ r }) => r.txid === txid)).toEqual([]);
  });

  test('a coin another clock wrote “later” and this device then spends is spent on the backup too', async () => {
    const w = await world();
    const coin = await aheadBy5(w);
    const spend = await pays(w, 20, new Date());
    await w.phone.updateOutput(100, { spendable: false, spentBy: 20 });
    const [mine] = await w.phone.findOutputs({ partial: { outputId: 100 } });
    expect(ms(mine.updated_at)).toBeGreaterThan(Date.now() + 4 * MIN); // later than it was, whatever this clock says
    await w.push();
    expect((await serverCoin(w, coin, 0)).spendable).toBe(false);
    expect(await serverCoin(w, spend, 0)).toBeDefined();
  });

  for (const during of [1, 2, 3])
    test(`a coin spent while the push looks through the wallet goes with the next push (look ${during})`, async () => {
      const w = await world();
      const old = [await pays(w, 20, later(-20)), await pays(w, 30, later(-20))];
      await aheadBy5(w);
      await w.push();
      await w.push(); // nothing is owed now
      // One coin spent: the next push looks. Another is spent during that look, after the coins have been read.
      await w.phone.updateOutput(200, { spendable: false });
      const p = w.phone as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const read = p.filterProvenTxReqs.bind(w.phone);
      let looks = 0;
      p.filterProvenTxReqs = async (...a) => {
        if (!(a[0] as { since?: unknown }).since && ++looks === during)
          await w.phone.updateOutput(300, { spendable: false });
        return await read(...a);
      };
      for (let i = 0; i < 4; i++) await w.push();
      if (looks < during) await w.phone.updateOutput(300, { spendable: false }); // no such look: a plain late write
      await w.push();
      await w.push();
      for (const txid of old) expect((await serverCoin(w, txid, 0)).spendable).toBe(false);
    });

  test('a clock put back an hour, or a day: what is written since still goes', async () => {
    const w = await world();
    await pays(w, 10, new Date());
    await w.push();
    for (const [id, m] of [
      [20, -60],
      [30, -24 * 60],
    ]) {
      const txid = await pays(w, id, later(m));
      _forgetPushMemory(); // and the app was opened again
      await w.push();
      expect(await serverCoin(w, txid, 0)).toBeDefined();
    }
  });

  test('its answer lost, or the page refused: the rows go again', async () => {
    for (const kind of ['refuse', 'timeoutCommitted'] as const) {
      const w = await world();
      await aheadBy5(w);
      const txid = await pays(w, 20, new Date());
      w.faultAt(2, kind); // the cursor's own page (the last row again), then the late rows
      await expect(w.push()).rejects.toThrow();
      await w.push();
      expect(await w.server.findOutputs({ partial: { txid } })).toHaveLength(1);
      w.pages.length = 0;
      await w.push();
      expect(rowsSent(w).filter(({ r }) => r.txid === txid)).toEqual([]);
    }
  });

  test('an unsigned payment waits, with its coins; the push still finishes, and it goes once signed', async () => {
    const w = await world();
    await aheadBy5(w);
    const draft = await pays(w, 20, new Date(), { tx: { status: 'unsigned' } });
    const ready = await pays(w, 30, new Date());
    await w.push();
    expect(await serverCoin(w, draft, 0)).toBeUndefined();
    expect(await serverCoin(w, ready, 0)).toBeDefined();
    await w.phone.updateTransaction(20, { status: 'sending' });
    await w.push();
    expect(await serverCoin(w, draft, 0)).toBeDefined();
  });

  test('an ordinary push doesn’t look through the wallet for them', async () => {
    const w = await world();
    await pays(w, 10, later(-10));
    await w.push();
    await pays(w, 20, new Date());
    const looks = spyOn(w.phone, 'filterCommissions'); // read by the toolbox with a cursor, by the look without one
    await w.push();
    expect(looks.mock.calls.filter(([a]) => !(a as { paged?: unknown }).paged)).toEqual([]);
    looks.mockRestore();
  });

  test('a row pulled from the backup is never sent back as this device’s own', async () => {
    const w = await world();
    await aheadBy5(w);
    // The extension's payment, long completed on the backup, with an old time.
    const txid = hex();
    const T0 = later(-60);
    await w.server.insertTransaction(txRow(w.su, 5000, txid, T0, { status: 'completed' }) as never);
    await w.server.insertOutput(outRow(w.su, 50_000, 5000, txid, 0, T0) as never);
    const off = IS.registerInboundVerifier(w.phone.getSettings().storageIdentityKey, w.identityKey, {
      spendState: async () => ({ kind: 'unspent' }),
      log: () => undefined,
    } as never);
    try {
      await new WalletStorageManager(w.identityKey, w.phone, [w.server]).syncFromReader(w.identityKey, w.server);
    } finally {
      off();
      IS._resetInboundVerifiers();
    }
    expect(await w.phone.findTransactions({ partial: { txid } })).toHaveLength(1);
    w.pages.length = 0;
    await w.push();
    expect(rowsSent(w).some(({ k, r }) => k === 'transactions' && r.txid === txid && ms(r.updated_at) > 0)).toBe(false);
  });

  test('a backup that went back to an older copy is sent what it lost', async () => {
    const w = await world();
    await aheadBy5(w);
    const txid = await pays(w, 20, new Date());
    await w.push();
    // Restored from before both: its rows and its cursor.
    const [ss] = await w.server.findSyncStates({ partial: { userId: w.su } });
    const map = JSON.parse(ss.syncMap) as Record<string, { idMap: Record<string, number>; maxUpdated_at?: string }>;
    const [t] = await w.server.findTransactions({ partial: { txid } });
    const db = (w.server as unknown as { db: { delete(s: string, id: number): Promise<void> } }).db;
    await db.delete('outputs', (await serverCoin(w, txid, 0)).outputId);
    await db.delete('transactions', t.transactionId);
    delete map.transaction.idMap[20];
    delete map.output.idMap[200];
    for (const m of Object.values(map)) if (m.maxUpdated_at) m.maxUpdated_at = later(4).toISOString();
    await w.server.updateSyncState(ss.syncStateId, { when: later(4), syncMap: JSON.stringify(map) });
    const { push } = routine(w);
    for (let i = 0; i < 3; i++) await push();
    expect(await serverCoin(w, txid, 0)).toBeDefined();
  });

  describe('an old version of the wallet on the same account at the same time', () => {
    /** A second device on a released version: it pushes by the cursor alone, and writes with its own clock. */
    const withOld = async () => {
      const w = await world();
      const old = await idb('old');
      const ou = (await old.findOrInsertUser(w.identityKey)).user.userId;
      (old as unknown as Record<string, unknown>).getSyncChunk = (
        StorageIdb.prototype as unknown as Record<symbol, unknown>
      )[READER];
      const sm = new WalletStorageManager(w.identityKey, old, [w.server]);
      const pushOld = () =>
        sm.syncToWriter({ identityKey: w.identityKey, userId: w.su }, w.server as never, old as never);
      return { w, old, ou, pushOld };
    };

    test('it never undoes what the new one has confirmed: a coin spent stays spent, whichever clock is ahead', async () => {
      const { w, old, ou, pushOld } = await withOld();
      // Both hold the coin as the old device wrote it, 5 minutes ahead.
      const at = later(5);
      const txid = hex();
      await old.insertTransaction(txRow(ou, 70, txid, at) as never);
      await old.insertOutput(outRow(ou, 700, 70, txid, 0, at, { spendable: true }) as never);
      await pushOld();
      const mine = [txRow(w.pu, 10, txid, at), outRow(w.pu, 100, 10, txid, 0, at, { spendable: true })];
      await w.phone.insertTransaction(mine[0] as never);
      await w.phone.insertOutput(mine[1] as never);
      await arrived(w, ...mine);
      const spend = await pays(w, 20, new Date());
      await w.phone.updateOutput(100, { spendable: false, spentBy: 20 });
      await w.push();
      expect((await serverCoin(w, txid, 0)).spendable).toBe(false);
      // The old one pushes its copies again and again, with changes of its own between.
      for (let i = 0; i < 3; i++) {
        await old.insertTransaction(txRow(ou, 80 + i, hex(), later(5 + i)) as never);
        await pushOld();
        await w.push();
        expect((await serverCoin(w, txid, 0)).spendable).toBe(false);
        expect((await serverCoin(w, spend, 0)).spendable).toBe(true);
      }
    });

    test('this device put back to an old version for a while, then updated again: nothing written meanwhile is lost', async () => {
      const w = await world();
      const coin = await aheadBy5(w);
      await pays(w, 20, new Date());
      await w.push();
      // The old version writes with the clock as it is, and pushes by the cursor alone.
      const lost = await pays(w, 30, new Date());
      await w.phone.updateOutput(100, { spendable: false, spentBy: 30, updated_at: later(6) } as never);
      await w.withoutCarrier(() => w.push());
      expect(await serverCoin(w, lost, 0)).toBeUndefined();
      _forgetPushMemory();
      await w.push();
      expect((await serverCoin(w, lost, 0)).spendable).toBe(true);
      expect((await serverCoin(w, coin, 0)).spendable).toBe(false);
    });
  });

  describe('catching up: rows stranded before this device kept a record', () => {
    /** As released: the cursor is ahead, and the payments since never went. */
    const stranded = async () => {
      const w = await world();
      const old: string[] = [];
      for (let i = 0; i < 20; i++) old.push(await pays(w, 100 + i, later(-600 + i)));
      const spent = await pays(w, 200, later(-60)); // this device spends it below; the backup is never told
      await w.withoutCarrier(() => aheadBy5(w));
      const lost = await pays(w, 20, new Date(), { coins: 2 });
      await w.phone.updateOutput(2000, { spendable: false, spentBy: 20, updated_at: new Date() } as never);
      await w.withoutCarrier(() => w.push());
      expect(await serverCoin(w, lost, 0)).toBeUndefined();
      expect((await serverCoin(w, spent, 0)).spendable).toBe(true);
      _forgetPushMemory(); // the update
      return { w, old, spent, lost };
    };

    test('they reach the backup, once, and the rest of the wallet isn’t sent again', async () => {
      const { w, old, spent, lost } = await stranded();
      const { push, more } = routine(w);
      w.pages.length = 0;
      let n = 0;
      do {
        n = more();
        await push();
      } while (more() > n && n < 10);
      expect(n).toBeLessThan(5);
      expect((await serverCoin(w, lost, 0)).spendable).toBe(true);
      expect(await serverCoin(w, lost, 1)).toBeDefined();
      expect((await serverCoin(w, spent, 0)).spendable).toBe(false);
      expect(rowsSent(w).filter(({ r }) => old.includes(r.txid as string))).toEqual([]);
      // Finished, and it stays so after a relaunch.
      _forgetPushMemory();
      w.pages.length = 0;
      const before = more();
      await push();
      expect(more()).toBe(before);
      expect(rowsSent(w).filter(({ r }) => r.txid === lost || r.txid === spent)).toEqual([]);
    });

    test('a coin the backup knows to be spent is never made spendable by them', async () => {
      const { w, lost } = await stranded();
      // Another device had the same payment from elsewhere, and spent its coin long ago by its slow clock.
      const T = later(-900);
      await w.server.insertTransaction(txRow(w.su, 7000, lost, T, { status: 'completed' }) as never);
      await w.server.insertOutput(outRow(w.su, 70_000, 7000, lost, 0, T, { spendable: false }) as never);
      const { push } = routine(w);
      for (let i = 0; i < 3; i++) await push();
      expect((await serverCoin(w, lost, 0)).spendable).toBe(false);
      expect((await w.server.findTransactions({ partial: { txid: lost } })).map((t) => t.status)).toEqual([
        'completed',
      ]);
      expect((await serverCoin(w, lost, 1)).spendable).toBe(true); // the one it lacked
    });

    test('a big wallet, many slices of it stranded: a page a push, a payment between any two, and on from there after a relaunch', async () => {
      // 500 payments of 4 coins (2,500 rows), 150 of them stranded, and a slice of 40 rows. It was 20,000 rows, 1,500
      // stranded and the app's 400: the same four slices, but 20 s of fake-indexeddb paging (the toolbox walks every row
      // before a page's offset). Every row not stranded (2,350) is still far more than any push may send.
      const SLICE = 40;
      _setLateSliceRows(SLICE);
      const w = await world();
      // Payments of 4 coins: all pushed as released, then a coin of some of them spent past the cursor.
      const db = (w.phone as unknown as { db: IDBDatabase & { transaction: (...a: unknown[]) => never } }).db;
      const fill = async (table: string, rows: Row[]) => {
        const t = db.transaction([table], 'readwrite') as unknown as {
          objectStore(n: string): { put(r: Row): unknown };
          done: Promise<void>;
        };
        for (const r of rows) t.objectStore(table).put(r);
        await t.done;
      };
      const at = later(-600);
      const txs = Array.from({ length: 500 }, (_, i) => txRow(w.pu, 1_000 + i, hex(), at, { status: 'completed' }));
      const coin = (t: Row, v: number, x: Row = {}) =>
        outRow(w.pu, (t.transactionId as number) * 10 + v, t.transactionId as number, t.txid as string, v, at, {
          spendable: true,
          ...x,
        });
      await fill('transactions', txs);
      await fill(
        'outputs',
        txs.flatMap((t) => [0, 1, 2, 3].map((v) => coin(t, v))),
      ); // 2,000
      await w.withoutCarrier(() => aheadBy5(w));
      const spent = txs.slice(0, 150);
      await fill(
        'outputs',
        spent.map((t) => coin(t, 0, { spendable: false, updated_at: new Date() })),
      );
      await w.withoutCarrier(() => w.push());
      expect((await serverCoin(w, spent[0].txid, 0)).spendable).toBe(true); // stranded
      _forgetPushMemory(); // the update

      const { push, more } = routine(w);
      const left = async () => {
        const rows = await w.server.findOutputs({ partial: { userId: w.su, vout: 0 } });
        const done = new Set(rows.filter((o) => !o.spendable).map((o) => o.txid));
        return spent.filter((t) => !done.has(t.txid)).length;
      };
      let pushes = 0;
      for (let before = -1; more() > before && pushes < 20; pushes++) {
        before = more();
        w.pages.length = 0;
        await push();
        // Each push ends by itself: one page of old rows at most, so a payment waits for no more than that.
        const old = rowsSent(w).filter(({ k, r }) => k === 'outputs' && r.spendable === false);
        expect(old.length).toBeLessThanOrEqual(SLICE);
        // Nothing the backup already has is sent again.
        expect(rowsSent(w).length).toBeLessThan(SLICE + 50);
        if (pushes === 1) expect(await left()).toBeGreaterThan(0); // spread over the pushes
        if (pushes === 2) _forgetPushMemory(); // the app closes half way, and is opened again
        // A payment now: its own push takes its rows and none of the old ones.
        const id = 90_000 + pushes;
        const txid = await pays(w, id, later(6)); // at the cursor or after it, as a right clock's are
        w.pages.length = 0;
        const looks = spyOn(w.phone, 'filterCommissions');
        await inHurry(w.phone, w.identityKey, w.push); // as services/changeWriteAhead.ts pushes
        expect(looks.mock.calls.filter(([a]) => !(a as { paged?: unknown }).paged)).toEqual([]); // no look through it all
        looks.mockRestore();
        expect(await serverCoin(w, txid, 0)).toBeDefined();
        expect(rowsSent(w).length).toBeLessThan(10);
      }
      expect(await left()).toBe(0);
      expect(pushes).toBeLessThan(10);
    }, 120_000);

    test('the push before a payment’s broadcast sends none of them', async () => {
      const { w } = await stranded();
      const now = await pays(w, 40, later(6));
      w.pages.length = 0;
      await inHurry(w.phone, w.identityKey, w.push);
      expect(await serverCoin(w, now, 0)).toBeDefined();
      expect(rowsSent(w).every(({ r }) => ms(r.updated_at) === 0 || ms(r.updated_at) >= Date.now())).toBe(true);
    });
  });
});
