/**
 * The bounded full re-pull (CEO, 6 Nov 2026; services/fullPass.ts): once a day, after a failure, and on a store's first
 * open, this device pulls its backup again from the start, every row through the inbound check, in slices that never
 * hold up a payment, resuming from the toolbox's checkpoint.
 *
 * Real wallet-toolbox: StorageIdb stores on fake-indexeddb, a WalletStorageManager, the inbound guard as initWallet
 * installs it. The backup holds a synthetic wallet written straight into its tables (thousands of rows: transactions
 * with raw bytes, proofs and proof requests, four outputs each, most spent), read through a counting stand-in for the
 * StorageClient. No network.
 *
 * BWX_FULLPASS_BENCH=1 also measures a full pass at 1k / 5k / 20k outputs (rows, bytes, time, and where the time goes:
 * BWX_FULLPASS_SIZES=2000,5000 picks the sizes). The fake IndexedDB is given a real seek for this file
 * (src/testing/fastFakeIdb.ts) and the benchmark's backup serves its pages from a snapshot (servePagesFromSnapshot), so
 * the numbers are this device's own work, which is what runs on a phone.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { KeyDeriver, P2PKH, PrivateKey, Random, Transaction, Utils } from '@bsv/sdk';
import { StorageIdb, StorageProvider, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import * as IS from '../services/inboundSync';
import { installFastFakeIdb, uninstallFastFakeIdb } from '../testing/fastFakeIdb';
import { _setTailOffsetCap } from '../services/pullTail';
import {
  FULL_PASS_EVERY_MS,
  _setFullPassSlice,
  _setFullPassClock,
  markOf,
  requestFullPass,
  syncStateFor,
  updateMark,
  withFullPassMode,
  _setPullOverlap,
  withDeadlines,
  asRestore,
  passUnderWay,
  requestTailPass,
  TAIL_CHECK_EVERY_MS,
  TAIL_RETRY_MS,
  STUCK_PASS_MS,
  abandonTail,
  rewind,
  type FullPassRequest,
  type SyncStateRow,
} from '../services/fullPass';

const T = 120_000;
const services = new Proxy(
  {
    chain: 'main',
    getChainTracker: async () => ({ isValidRootForHeight: async () => true, currentHeight: async () => 971_005 }),
    getHeight: async () => 971_005,
    nLockTimeIsFinal: async () => true,
    hashOutputScript: (s: string) => s,
  } as Record<string, unknown>,
  {
    get: (t, p) =>
      p in t || typeof p === 'symbol' || p === 'then'
        ? t[p as string]
        : async () => {
            throw new Error(`mock services: ${String(p)}`);
          },
  },
) as never;

let dbn = 0;
async function idb(name: string) {
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  const db = `fullrepull-${name}-${++dbn}`; // its own names: fake-indexeddb is shared across files
  (s as unknown as { dbName: string }).dbName = db;
  await s.migrate(db, `sik-${db}`);
  await s.makeAvailable();
  s.setServices(services);
  return s;
}

const bytes = (n: number) => Array.from(Random(n));
/** The wallet's coins basket in the backup (a coin in no basket is never admitted). */
async function basketOf(b: StorageIdb, userId: number) {
  const had = (await b.findOutputBaskets({ partial: { userId, name: 'synthetic' } }))[0];
  if (had) return had.basketId;
  return b.insertOutputBasket({
    userId,
    name: 'synthetic',
    numberOfDesiredUTXOs: 0,
    minimumDesiredUTXOValue: 0,
    isDeleted: false,
  } as never);
}
const hex32 = () => Utils.toHex(Random(32));
/** A stranger's P2PKH script. A random key hash, not a random key: the same script shape without an EC multiply each. */
const someone = () => new P2PKH().lock(bytes(20));

/**
 * A synthetic wallet in the backup's tables: `outputs` outputs, four per transaction, each transaction mined (a proof and
 * a completed proof request, raw bytes and an input BEEF of `beefBytes`). Every `unspentEvery`th output is unspent and
 * spendable; the rest are spent by the next transaction. Returns the unspent outpoints.
 */
async function bigWallet(b: StorageIdb, identityKey: string, outputs: number, unspentEvery = 25, beefBytes = 1_500) {
  const { user } = await b.findOrInsertUser(identityKey);
  const basketId = await basketOf(b, user.userId);
  const txs = Math.ceil(outputs / 4);
  const ids: number[] = [];
  const raws: { txid: string; tx: Transaction }[] = [];
  for (let i = 0; i < txs; i++) {
    const tx = new Transaction();
    tx.addInput({
      sourceTXID: hex32(),
      sourceOutputIndex: 0,
      unlockingScript: someone(),
      sequence: 0xffffffff,
    });
    for (let v = 0; v < 4; v++) tx.addOutput({ lockingScript: someone(), satoshis: 1_000 + v });
    const txid = tx.id('hex');
    const rawTx = tx.toBinary();
    const provenTxId = await b.insertProvenTx({
      txid,
      height: 900_000 + i,
      index: 0,
      merklePath: bytes(400),
      rawTx,
      blockHash: hex32(),
      merkleRoot: hex32(),
    } as never);
    await b.insertProvenTxReq({
      txid,
      status: 'completed',
      attempts: 1,
      notified: true,
      history: '{}',
      notify: '{}',
      rawTx,
      inputBEEF: bytes(beefBytes),
      provenTxId,
    } as never);
    ids.push(
      await b.insertTransaction({
        userId: user.userId,
        status: 'completed',
        reference: Utils.toBase64(Random(12)),
        isOutgoing: false,
        satoshis: 0,
        description: 'synthetic history',
        version: 1,
        lockTime: 0,
        txid,
        rawTx,
        inputBEEF: bytes(beefBytes),
        provenTxId,
      } as never),
    );
    raws.push({ txid, tx });
  }
  const unspent: string[] = [];
  let n = 0;
  for (let i = 0; i < txs; i++)
    for (let v = 0; v < 4 && n < outputs; v++, n++) {
      const free = n % unspentEvery === 0 || i === txs - 1;
      if (free) unspent.push(`${raws[i].txid}.${v}`);
      const script = raws[i].tx.outputs[v].lockingScript.toBinary();
      await b.insertOutput({
        userId: user.userId,
        transactionId: ids[i],
        vout: v,
        satoshis: 1_000 + v,
        spendable: free,
        change: false,
        type: 'custom',
        providedBy: 'you',
        purpose: '',
        outputDescription: 'synthetic',
        txid: raws[i].txid,
        lockingScript: script,
        scriptLength: script.length,
        basketId,
        ...(free ? {} : { spentBy: ids[i + 1] }),
      } as never);
    }
  return { unspent, txids: new Set(raws.map((r) => r.txid)) };
}

const BENCH = process.env.BWX_FULLPASS_BENCH === '1';
type Stats = { pages: number; items: number; jsonBytes: number; binBytes: number; readMs: number };
const ENTITIES = [
  'provenTxs',
  'outputBaskets',
  'outputTags',
  'txLabels',
  'transactions',
  'outputs',
  'txLabelMaps',
  'outputTagMaps',
  'certificates',
  'certificateFields',
  'commissions',
  'provenTxReqs',
] as const;
/** The same entities by the names a page request's offsets carry (toolbox makeRequestSyncChunkArgs). */
const ENTITY_NAMES = [
  'provenTx',
  'outputBasket',
  'outputTag',
  'txLabel',
  'transaction',
  'output',
  'txLabelMap',
  'outputTagMap',
  'certificate',
  'certificateField',
  'commission',
  'provenTxReq',
] as const;
/** The size of a page as JSON (byte arrays as numbers) and as the binary wire (byte arrays raw). */
function sizeOf(chunk: Record<string, unknown>) {
  let bin = 0;
  const json = JSON.stringify(chunk, (_k, v: unknown) => {
    if (v instanceof Uint8Array || (Array.isArray(v) && v.length > 16 && v.every((x) => Number.isInteger(x)))) {
      const a = Array.from(v as ArrayLike<number>);
      bin += a.length;
      return a;
    }
    return v;
  }).length;
  const rest = JSON.stringify(chunk, (_k, v: unknown) =>
    v instanceof Uint8Array || (Array.isArray(v) && v.length > 16 && v.every((x) => Number.isInteger(x))) ? 0 : v,
  ).length;
  return { json, bin: bin + rest };
}

/** wallet.1sat.app as this device's StorageClient sees it: the backup's store, every page counted, failures on cue. */
function backupClient(b: StorageIdb) {
  const stats: Stats = { pages: 0, items: 0, jsonBytes: 0, binBytes: 0, readMs: 0 };
  const o: { failAfterPages?: number } = {};
  const client = new Proxy(b, {
    get(t, p) {
      if (p === 'getSyncChunk')
        return async (args: unknown) => {
          if (o.failAfterPages !== undefined && stats.pages >= o.failAfterPages)
            throw new Error('network: the backup did not answer in time (getSyncChunk)'); // the heal's 120 s deadline
          const t0 = Date.now();
          const c = (await t.getSyncChunk(args as never)) as unknown as Record<string, unknown>;
          stats.readMs += Date.now() - t0; // the backup's own read (its store here; wallet.1sat.app in production)
          stats.pages++;
          for (const k of ENTITIES) stats.items += (c[k] as unknown[] | undefined)?.length ?? 0;
          if (BENCH) {
            // Only the benchmark reports sizes: two JSON passes over every page cost the other tests a tenth of their time.
            const s = sizeOf(c);
            stats.jsonBytes += s.json;
            stats.binBytes += s.bin;
          }
          return c;
        };
      const v = Reflect.get(t, p, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { client, stats, o };
}

/** What getSyncChunk reads a page's rows with (toolbox getSyncChunk's chunkers), each paged by limit and offset. */
const PAGED_READS = [
  'getProvenTxsForUser',
  'findOutputBaskets',
  'findOutputTags',
  'findTxLabels',
  'findTransactions',
  'findOutputs',
  'getTxLabelMapsForUser',
  'getOutputTagMapsForUser',
  'findCertificates',
  'findCertificateFields',
  'findCommissions',
  'getProvenTxReqsForUser',
] as const;
/**
 * The cost benchmark only: the backup serves its pages as a server with keyed paging does. A StorageIdb reads a page at
 * offset k by walking a cursor over the k rows before it (toolbox scanCursor), so as a stand-in for wallet.1sat.app its
 * page reads grow with the square of the wallet and drown what the benchmark is for: this device's own work per pass.
 * Here each paged read of an entity is answered from one full read of it (per entity and cursor time), sliced, every row
 * a fresh copy (the inbound check rewrites rows in place). ONLY for a backup nothing writes to while it is on: the
 * rows are not read again. Returns the undo.
 */
function servePagesFromSnapshot(b: StorageIdb) {
  const target = b as unknown as Record<string, (a: Record<string, unknown>, ...r: unknown[]) => Promise<unknown[]>>;
  const lists = new Map<string, Promise<unknown[]>>();
  const undo: (() => void)[] = [];
  for (const name of PAGED_READS) {
    const own = Object.prototype.hasOwnProperty.call(target, name);
    const read = target[name];
    if (typeof read !== 'function') continue;
    target[name] = async function (this: unknown, a: Record<string, unknown>, ...rest: unknown[]) {
      const paged = a?.paged as { limit?: number; offset?: number } | undefined;
      if (!paged || a.trx || rest.some((r) => r !== undefined)) return read.call(this, a, ...rest);
      const { paged: _p, ...others } = a;
      const key = `${name}|${JSON.stringify(others)}`;
      if (!lists.has(key)) lists.set(key, read.call(this, others));
      const all = await lists.get(key)!;
      const from = paged.offset ?? 0;
      const rows = (paged.limit ?? 0) > 0 ? all.slice(from, from + paged.limit!) : all.slice(from);
      return rows.map((r) => structuredClone(r));
    };
    undo.push(() => {
      if (own) target[name] = read;
      else delete target[name];
    });
  }
  return () => undo.forEach((u) => u());
}

/** This phone (its store active, the inbound check on) and its backup with a synthetic wallet of `outputs` outputs. */
async function phoneWith(outputs: number, onPhone?: (phone: StorageIdb) => void) {
  // `onPhone`: the benchmark's timers go on the phone's store before its first merge.
  const root = PrivateKey.fromRandom();
  const kd = new KeyDeriver(root);
  const backup = await idb('backup');
  IS._mergeUnchecked(backup);
  const built = await bigWallet(backup, kd.identityKey, outputs);
  const phone = await idb('phone');
  const tBuilt = Date.now();
  const cpuBuilt = process.cpuUsage();
  onPhone?.(phone);
  const more = { n: 0 };
  const logs: string[] = [];
  const verifier: IS.InboundVerifier = {
    owns: IS.walletOwnership(root),
    readRecord: IS.walletRecords(root),
    spent: async () => ({ state: 'unspent' }) as never,
    txKnown: async (txid) => (built.txids.has(txid) ? 'known' : 'unknown'),
    onMore: () => void more.n++,
    log: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
  };
  const off = IS.registerInboundVerifier(phone.getSettings().storageIdentityKey, kd.identityKey, verifier);
  // Checked from the first merge on, as initWallet registers it before the factory opens the stores.
  const sm = new WalletStorageManager(kd.identityKey, phone, [backup]);
  await sm.makeAvailable();
  await sm.setActive(phone.getSettings().storageIdentityKey);
  sm.setServices(services);
  const { client, stats, o } = backupClient(backup);
  const openMs = Date.now() - tBuilt;
  const openCpu = process.cpuUsage(cpuBuilt);
  const openCpuMs = (openCpu.user + openCpu.system) / 1_000;
  const sik = phone.getSettings().storageIdentityKey;
  const backupSik = backup.getSettings().storageIdentityKey;
  /** A device-sync pull, as initWallet runs it: the full pass asked for when due, then the merge in slices. */
  const pull = async (now?: number, failed = false, extra: Partial<FullPassRequest> = {}) => {
    const asked = await requestFullPass({
      manager: sm as never,
      store: phone as never,
      identityKey: kd.identityKey,
      readerSik: backupSik,
      now,
      failed,
      ...extra,
    });
    await withFullPassMode(sik, 'slice', () => sm.syncFromReader(kd.identityKey, client as never));
    return asked;
  };
  const state = async () => (await syncStateFor(phone as never, kd.identityKey, backupSik))!;
  /** Pull until the pass under way (from the start, deep or incremental) completes; the pulls (slices) it took. */
  const pullToEnd = async (max = 10_000) => {
    let pulls = 0;
    let st: SyncStateRow;
    do {
      await pull();
      pulls++;
      st = await state();
    } while ((st.when == null || passUnderWay(st)) && pulls < max);
    return pulls;
  };
  /** The admission list worked through (a run takes 25 entries): the number admitted. */
  const admit = async () => {
    let admitted = 0;
    for (let i = 0; i < 1_000; i++) {
      const r = await IS.admitPending(phone as never, kd.identityKey, verifier);
      admitted += r.admitted;
      if (!r.left || (!r.admitted && !r.refused)) break;
    }
    return { admitted };
  };
  const count = async () => ({
    outputs: (await phone.findOutputs({ partial: {} })).length,
    transactions: (await phone.findTransactions({ partial: {}, noRawTx: true })).length,
  });
  const spendable = async () =>
    (await phone.findOutputs({ partial: {} }))
      .filter((r) => r.spendable)
      .map((r) => `${r.txid}.${r.vout}`)
      .sort();
  return {
    openMs,
    openCpuMs,
    kd,
    backup,
    phone,
    sm,
    sik,
    backupSik,
    built,
    stats,
    client,
    o,
    more,
    logs,
    verifier,
    off,
    pull,
    pullToEnd,
    state,
    admit,
    count,
    spendable,
  };
}

let uninstall = () => undefined as void;
beforeAll(async () => {
  // Lookups, cursor steps and inserts that seek, as on a real IndexedDB (fake-indexeddb walks from record 0, which
  // made a pass here cost about the square of the wallet). BWX_PLAIN_FAKE_IDB=1: fake-indexeddb as it ships.
  if (process.env.BWX_PLAIN_FAKE_IDB !== '1') await installFastFakeIdb();
  uninstall = IS.installInboundSyncGuard(StorageIdb);
});
afterEach(() => {
  _setFullPassSlice();
  _setFullPassClock();
});
afterAll(async () => {
  uninstall();
  IS._resetInboundVerifiers();
  await uninstallFastFakeIdb(); // the next file in this process gets fake-indexeddb as it ships
});

const DAY = 24 * 3_600_000;

/** No storage lock is held or queued on this manager (the toolbox's lock queues: wallet-toolbox WalletStorageManager). */
const locksFree = (sm: unknown) => {
  const q = sm as Record<'readerLocks' | 'writerLocks' | 'syncLocks' | 'spLocks', unknown[]>;
  return [q.readerLocks, q.writerLocks, q.syncLocks, q.spLocks].map((l) => l.length);
};
/**
 * A payment's storage call, raced against the event loop's next turn: 'paid' when it got the locks at once (a free lock
 * is a few microtasks), 'waited' when it had to wait for something that needs I/O, like a pull still merging. On the
 * event loop's order, not on milliseconds, so a loaded machine gives the same answer.
 */
const payAtOnce = (sm: WalletStorageManager) =>
  Promise.race([
    sm.runAsStorageProvider(async () => 'paid' as const),
    new Promise<'waited'>((r) => setImmediate(() => r('waited'))),
  ]);

/** A transaction another copy pushed late (its time `age` ms ago) with one spendable coin, straight into the backup. */
async function latePush(b: StorageIdb, identityKey: string, age: number, sats: number) {
  const { user } = await b.findOrInsertUser(identityKey);
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: hex32(),
    sourceOutputIndex: 0,
    unlockingScript: someone(),
    sequence: 0xffffffff,
  });
  tx.addOutput({ lockingScript: someone(), satoshis: sats });
  const at = new Date(Date.now() - age);
  const transactionId = await b.insertTransaction({
    userId: user.userId,
    status: 'completed',
    reference: Utils.toBase64(Random(12)),
    isOutgoing: false,
    satoshis: 0,
    description: 'pushed late',
    version: 1,
    lockTime: 0,
    txid: tx.id('hex'),
    rawTx: tx.toBinary(),
    created_at: at,
    updated_at: at,
  } as never);
  const script = tx.outputs[0].lockingScript.toBinary();
  await b.insertOutput({
    userId: user.userId,
    transactionId,
    vout: 0,
    satoshis: sats,
    spendable: true,
    change: false,
    type: 'custom',
    providedBy: 'you',
    purpose: '',
    outputDescription: 'late',
    basketId: await basketOf(b, user.userId),
    txid: tx.id('hex'),
    lockingScript: script,
    scriptLength: script.length,
    created_at: at,
    updated_at: at,
  } as never);
  return tx.id('hex');
}

describe('the re-pull schedule (review 23 re-check)', () => {
  // A pull yields once its slice (3 s) is used up, and the next one then resumes instead of asking the schedule. On a
  // busy machine that happened here. These tests are about the schedule, so no time passes on the slice clock.
  beforeEach(() => _setFullPassClock(() => 0));

  test(
    'a fresh install or restore pulls from the start at once; an install from before this release waits a random 0-72 h',
    async () => {
      const d = await phoneWith(400);
      try {
        // The store's first merge (here the open's, the backup naming itself active) is a pass from the start, and it
        // is recorded: nothing is due after it.
        expect(await d.count()).toEqual({ outputs: 400, transactions: 100 });
        expect(typeof markOf(await d.state()).doneAt).toBe('number');
        expect(await d.pull()).toBe('not-due');
        // An install that synced before this release: no record yet. Its first full pass waits (here 36 h).
        await updateMark(d.phone as never, await d.state(), { doneAt: undefined, firstAt: undefined });
        const t0 = Date.now();
        expect(await d.pull(t0, false, { random: () => 0.5 })).toBe('not-due');
        expect(markOf(await d.state()).firstAt).toBe(t0 + 36 * 3_600_000);
        expect(await d.pull(t0 + 35 * 3_600_000)).toBe('deep'); // the daily deep pull still runs meanwhile
        await d.pullToEnd();
        expect(await d.pull(t0 + 37 * 3_600_000)).toBe('started');
        await d.pullToEnd();
        expect(typeof markOf(await d.state()).doneAt).toBe('number');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'daily: a deep pull from 48 h back brings a row pushed hours late; weekly: the full pass brings one days late',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const hours = await latePush(d.backup, d.kd.identityKey, 3 * 3_600_000, 11_111);
        const days = await latePush(d.backup, d.kd.identityKey, 3 * DAY, 22_222);
        d.built.txids.add(hours);
        d.built.txids.add(days);
        const t0 = Date.now();
        expect(await d.pull(t0 + 3_600_000)).toBe('not-due');
        await d.pullToEnd();
        const has = async (txid: string) => (await d.phone.findOutputs({ partial: { txid } })).length;
        expect([await has(hours), await has(days)]).toEqual([0, 0]); // past the 15-min overlap
        expect(await d.pull(t0 + DAY + 1)).toBe('deep');
        await d.pullToEnd();
        expect([await has(hours), await has(days)]).toEqual([1, 0]);
        expect(await d.pull(t0 + DAY + 2)).toBe('not-due'); // once a day
        expect(await d.pull(t0 + 8 * DAY)).toBe('started');
        await d.pullToEnd();
        expect([await has(hours), await has(days)]).toEqual([1, 1]);
        await d.admit();
        const spendable = await d.spendable();
        expect(spendable).toContain(`${hours}.0`);
        expect(spendable).toContain(`${days}.0`);
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'weekly on a phone: only on Wi-Fi; off Wi-Fi for 14 days, once on mobile data with a one-line notice of its size',
    async () => {
      const d = await phoneWith(400);
      try {
        await d.pullToEnd();
        const done = markOf(await d.state()).doneAt!;
        const notices: number[] = [];
        const phone = (wifi: boolean | undefined) => ({
          phone: true,
          wifi: async () => wifi,
          onMobileData: (mb: number) => void notices.push(mb),
        });
        /** The pass completes on the test's clock (the guard stamps real time). */
        const finish = async (at: number) => {
          await d.pullToEnd();
          await updateMark(d.phone as never, await d.state(), { doneAt: at, deepDoneAt: at });
        };
        // A week on: on mobile data, no full pass (the deep pull instead); on Wi-Fi, the full pass.
        expect(await d.pull(done + 8 * DAY, false, phone(false))).toBe('deep');
        await finish(done); // the deep pull only; the last full pass stays a week old
        expect(await d.pull(done + 8 * DAY + 1, false, phone(true))).toBe('started');
        await finish(done + 8 * DAY + 1);
        expect(notices).toEqual([]);
        // Then off Wi-Fi: 13 days on, still nothing on mobile data; 14 days on, once, with the notice.
        const wifiAt = markOf(await d.state()).wifiAt!;
        expect(wifiAt).toBe(done + 8 * DAY + 1);
        expect(await d.pull(wifiAt + 13 * DAY, false, phone(false))).toBe('deep');
        await finish(done + 8 * DAY + 1);
        expect(notices).toEqual([]);
        expect(await d.pull(wifiAt + 14 * DAY, false, phone(false))).toBe('started');
        expect(notices.length).toBe(1);
        expect(notices[0]).toBeGreaterThanOrEqual(1);
        await finish(wifiAt + 14 * DAY);
        // Not again a week later while still off Wi-Fi: 14 days from that pass.
        expect(await d.pull(wifiAt + 21 * DAY + 1, false, phone(false))).toBe('deep');
        expect(notices.length).toBe(1);
        // A network the phone can't tell counts as not Wi-Fi; the web wallet and the extension: any network.
        await finish(wifiAt + 14 * DAY);
        expect(await d.pull(wifiAt + 22 * DAY, false, { phone: false, wifi: async () => undefined })).toBe('started');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'on demand, rate-limited (N1): one full pass per 24 h from errors; retries resume and never start a new one',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const t0 = Date.now();
        expect(await d.pull(t0, true)).toBe('started'); // a failed heal: a full pass
        await d.pullToEnd();
        expect(await d.pull(t0 + 3_600_000, true)).not.toBe('started'); // another failed heal within 24 h
        await d.pullToEnd();
        // A row the backup never sends the transaction of (an orphan): every retry resumes the stuck pass, a few pages.
        const { user } = await d.backup.findOrInsertUser(d.kd.identityKey);
        await d.backup.insertOutput({
          userId: user.userId,
          transactionId: 987_654,
          vout: 0,
          satoshis: 5_000,
          spendable: false,
          change: false,
          type: 'custom',
          providedBy: 'you',
          purpose: '',
          outputDescription: 'orphan',
          txid: hex32(),
          lockingScript: [0x51],
          scriptLength: 1,
        } as never);
        const plans: string[] = [];
        const pages: number[] = [];
        for (let i = 0; i < 6; i++) {
          const p0 = d.stats.pages;
          const r = await d.pull(t0 + 2 * 3_600_000 + i * 60_000, i % 2 === 1).then(
            (x) => x,
            (e: unknown) => String(e),
          );
          plans.push(r);
          pages.push(d.stats.pages - p0);
        }
        expect(plans.some((p) => p === 'started')).toBe(false);
        expect(Math.max(...pages.slice(1))).toBeLessThanOrEqual(5); // the pages up to the stuck one, never the whole pass
        expect(markOf(await d.state()).due).toBe('unfiled');
        // A day after the last error-driven pass: one more pass from the start; it meets the orphan, and the next day's
        // limit starts again from there.
        expect(await d.pull(t0 + DAY + 1).catch((e: unknown) => String(e))).toContain(IS.UNFILED_PAGE);
        expect(typeof markOf(await d.state()).onDemandAt).toBe('number');
        // (The guard stamps real time; here that pass ran on the test's clock.)
        await updateMark(d.phone as never, await d.state(), { onDemandAt: t0 + DAY + 1 });
        for (let i = 0; i < 3; i++)
          expect(
            await requestFullPass({
              manager: d.sm as never,
              store: d.phone as never,
              identityKey: d.kd.identityKey,
              readerSik: d.backupSik,
              now: t0 + DAY + 2 + i * 3_600_000,
              failed: true,
            }),
          ).toBe('resuming');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    "a merge with no mode (the wallet factory's at open) leaves a pass we started to the pulls (N2); a restore runs it",
    async () => {
      const d = await phoneWith(400);
      try {
        await d.pullToEnd();
        expect(
          await requestFullPass({
            manager: d.sm as never,
            store: d.phone as never,
            identityKey: d.kd.identityKey,
            readerSik: d.backupSik,
            now: Date.now() + 8 * DAY,
          }),
        ).toBe('started');
        const more = d.more.n;
        const p0 = d.stats.pages;
        await d.sm.syncFromReader(d.kd.identityKey, d.client as never); // no mode: as createWalletCore's setActive
        // It stops at the first page, unmerged (counted in pages: on a loaded machine one page alone took over 2 s).
        expect(d.stats.pages - p0).toBeLessThanOrEqual(1);
        expect(d.more.n).toBe(more + 1);
        const st = await d.state();
        expect([st.when, passUnderWay(st)]).toEqual([undefined, false]); // nothing merged, nothing moved
        // An explicit restore runs the pass whole, as before.
        await asRestore(() => d.sm.syncFromReader(d.kd.identityKey, d.backup as never));
        const after = await d.state();
        expect(after.when).toBeDefined();
        expect(typeof markOf(after).doneAt).toBe('number');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'a pass from the start asks the chain again about coins whose admission was given up (N3)',
    async () => {
      const d = await phoneWith(400);
      try {
        await d.pullToEnd();
        const list = IS.admissionListFor(d.sik);
        const queued = await list.list(d.kd.identityKey);
        expect(queued.length).toBe(d.built.unspent.length);
        for (const e of queued) await list.remove(e.key); // given up after 3 days
        expect(await d.spendable()).toEqual([]);
        expect(await d.pull(Date.now() + 8 * DAY)).toBe('started');
        await d.pullToEnd();
        expect((await list.list(d.kd.identityKey)).length).toBe(d.built.unspent.length);
        await d.admit();
        expect(await d.spendable()).toEqual([...d.built.unspent].sort());
        // Admitted coins are not queued again by the next full pass (no double admission).
        expect(await d.pull(Date.now() + 16 * DAY)).toBe('started');
        await d.pullToEnd();
        expect(await list.list(d.kd.identityKey)).toEqual([]);
      } finally {
        d.off();
      }
    },
    T,
  );
});

describe('the full re-pull: how it runs', () => {
  test(
    'in slices: no pull holds the storage locks past its slice, a payment gets in between, every row arrives once',
    async () => {
      // 1,000 outputs (was 2,000): the pass still takes many pages and several slices, at half the setup. At 2,000 it
      // took ~16 s alone and hit its 120 s timeout in loaded parallel full runs (13 Nov 2026), with nothing hanging.
      const d = await phoneWith(1_000);
      try {
        await d.pullToEnd();
        expect(await d.admit()).toMatchObject({ admitted: d.built.unspent.length });
        const spendable = await d.spendable();
        expect(spendable).toEqual([...d.built.unspent].sort());
        // The slice runs on a clock where every backup page costs PAGE_MS (the guard's own yield decision, the same
        // code as on a device). On wall-clock time a page took 0.5 s alone and 16 s on a loaded machine, so "a slice
        // plus one page" in milliseconds measured the machine, not the guard. Here it is exact: a pull merges pages
        // until SLICE has passed since its first one, then yields after the page it is on. So every pull but the last
        // takes exactly ceil(SLICE / PAGE_MS) + 1 pages, never more (a pull that ignored the slice would take them all;
        // one that yielded early, fewer).
        const SLICE = 150;
        const PAGE_MS = 100;
        const perSlice = Math.ceil(SLICE / PAGE_MS) + 1;
        _setFullPassSlice(SLICE);
        _setFullPassClock(() => d.stats.pages * PAGE_MS);
        const pages: number[] = [];
        let p0 = d.stats.pages;
        expect(await d.pull(Date.now() + FULL_PASS_EVERY_MS + 1)).toBe('started');
        pages.push(d.stats.pages - p0);
        while ((await d.state()).when == null) {
          // A payment's storage call between two slices: it waits for no pass (no lock held or queued; it gets them
          // before the event loop turns).
          expect(locksFree(d.sm)).toEqual([0, 0, 0, 0]);
          expect(await payAtOnce(d.sm)).toBe('paid');
          p0 = d.stats.pages;
          await d.pull();
          pages.push(d.stats.pages - p0);
        }
        expect(pages.length).toBeGreaterThan(2); // the pass took several slices
        expect(d.more.n).toBeGreaterThan(0); // and asked for each next one
        expect(pages.slice(0, -1).every((n) => n === perSlice)).toBe(true); // a slice, plus the one page that ends it
        expect(pages[pages.length - 1]).toBeGreaterThan(0);
        expect(pages[pages.length - 1]).toBeLessThanOrEqual(perSlice);
        expect(locksFree(d.sm)).toEqual([0, 0, 0, 0]);
        // No double admission: the re-pull queued nothing and admits nothing; the same coins, once each.
        expect(await IS.pendingAdmissions(d.phone as never, d.kd.identityKey)).toEqual([]);
        expect(await d.admit()).toMatchObject({ admitted: 0 });
        expect(await d.spendable()).toEqual(spendable);
        expect(await d.count()).toEqual({ outputs: 1_000, transactions: 250 });
      } finally {
        _setFullPassClock();
        d.off();
      }
    },
    T,
  );

  test(
    'it resumes from its checkpoint across the heal deadline: no row fetched twice beyond one page, none missed',
    async () => {
      // 1,500 outputs (was 3,000): the same many-page pass and deadline cut at half the work. At 3,000 it took ~40 s
      // alone and timed out at 120 s in a loaded full run (test/phone-1107, 7 Nov 2026), with nothing hanging.
      const d = await phoneWith(1_500);
      try {
        await d.pullToEnd();
        await d.admit();
        const spendable = await d.spendable();
        _setFullPassSlice(60_000); // one long pull, cut by the deadline
        await updateMark(d.phone as never, await d.state(), { doneAt: 0 });
        const pages0 = d.stats.pages;
        const items0 = d.stats.items;
        d.o.failAfterPages = pages0 + 3; // the 120 s deadline lands after three pages
        expect(await d.pull().catch((e: unknown) => String(e))).toContain('did not answer in time');
        const cut = await d.state();
        expect(cut.when).toBeUndefined(); // still a pass from the start, with its offsets kept
        const offsets = JSON.parse(String(cut.syncMap)) as Record<string, { count?: number }>;
        expect(Object.values(offsets).some((m) => (m.count ?? 0) > 0)).toBe(true);
        // The next heal after the failure doesn't start over: it resumes.
        expect(
          await requestFullPass({
            manager: d.sm as never,
            store: d.phone as never,
            identityKey: d.kd.identityKey,
            readerSik: d.backupSik,
            failed: true,
          }),
        ).toBe('resuming');
        d.o.failAfterPages = undefined;
        await d.pullToEnd();
        const total = 1_500 + 375 * 3; // outputs + transactions, proofs and proof requests
        const fetched = d.stats.items - items0;
        expect(fetched).toBeGreaterThanOrEqual(total);
        expect(fetched).toBeLessThan(total + 1_000); // at most the page the deadline cut, again
        expect(await d.count()).toEqual({ outputs: 1_500, transactions: 375 });
        expect(await IS.pendingAdmissions(d.phone as never, d.kd.identityKey)).toEqual([]);
        expect(await d.spendable()).toEqual(spendable);
      } finally {
        d.off();
      }
    },
    T,
  );
});

describe('review 23, M2: a device-sync pull never holds the storage locks on a stalled backup', () => {
  test(
    'a backup that stops answering fails the pull at its deadline; the locks are free at once after',
    async () => {
      const d = await phoneWith(100);
      try {
        await d.pullToEnd();
        let release: () => void = () => undefined;
        const stalled = new Proxy(d.backup, {
          get(t, p) {
            if (p === 'getSyncChunk') return () => new Promise((r) => (release = () => r(undefined)));
            const v = Reflect.get(t, p, t) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        });
        const t0 = Date.now();
        const e = await d.sm.syncFromReader(d.kd.identityKey, withDeadlines(stalled, 200, 400) as never).then(
          () => undefined,
          (x: unknown) => String(x),
        );
        expect(e).toContain('did not answer in time (getSyncChunk)');
        expect(Date.now() - t0).toBeLessThan(2_000);
        // The locks are free at once: none held or queued, and a payment gets them before the event loop turns.
        expect(locksFree(d.sm)).toEqual([0, 0, 0, 0]);
        expect(await payAtOnce(d.sm)).toBe('paid');
        release();
      } finally {
        d.off();
      }
    },
    T,
  );
});

describe('review 23: the push re-sends parents within limits, only to a backup; a rewind hits the right sync state', () => {
  /** The phone pushed once (a pass from the start), then touched one coin of every transaction it took in. */
  const touched = async (outputs: number) => {
    const d = await phoneWith(outputs);
    await d.pullToEnd();
    await d.sm.updateBackups();
    for (const o of await d.phone.findOutputs({ partial: { vout: 0 } }))
      await d.phone.updateOutput(o.outputId!, { outputDescription: 'touched' } as never);
    const backupTx = new Map(
      (await d.backup.findTransactions({ partial: {}, noRawTx: true })).map((t) => [
        t.txid,
        [t.status, +t.updated_at!],
      ]),
    );
    const args = async (extra: Record<string, unknown>) => ({
      ...(await d.backup.getSyncCheckpoint(
        { identityKey: d.kd.identityKey } as never,
        d.sik,
        d.phone.getSettings().storageName,
      )),
      identityKey: d.kd.identityKey,
      fromStorageIdentityKey: d.sik,
      toStorageIdentityKey: d.backupSik,
      maxItems: 1_000,
      maxRoughSize: 10_000_000,
      ...extra,
    });
    return { d, backupTx, args };
  };

  test(
    'L2: a push page carries at most a quarter of its items as parents, every output with its transaction, nothing after',
    async () => {
      const { d, backupTx, args } = await touched(400);
      try {
        const a = await args({ maxItems: 40, includeNextCheckpoint: true });
        expect(a.since).toBeDefined();
        const page = await d.phone.getSyncChunk(a as never);
        const txs = new Set((page.transactions ?? []).map((t) => t.transactionId));
        expect(page.transactions!.length).toBeLessThanOrEqual(10);
        expect(page.outputs!.length).toBeGreaterThan(0);
        expect(page.outputs!.every((o) => txs.has(o.transactionId))).toBe(true);
        for (const k of ['txLabelMaps', 'outputTagMaps', 'provenTxReqs'] as const)
          expect((page[k] as unknown[] | undefined)?.length ?? 0).toBe(0);
        // Parents only file: the epoch, no proof id.
        for (const t of page.transactions!) expect([+t.updated_at, t.provenTxId]).toEqual([0, undefined]);
        // The real push goes through, page after page, and changes no transaction on the backup.
        await d.sm.updateBackups();
        const outs = await d.backup.findOutputs({ partial: { vout: 0 } });
        expect(outs.every((o) => o.outputDescription === 'touched')).toBe(true);
        for (const t of await d.backup.findTransactions({ partial: {}, noRawTx: true }))
          expect([t.status, +t.updated_at!]).toEqual(backupTx.get(t.txid)!);
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'L3: an export, a USB backup or a Repair Sync index (not a toolbox sync) reads the store with no rows added',
    async () => {
      const { d, args } = await touched(200);
      try {
        const page = await d.phone.getSyncChunk((await args({})) as never);
        expect(page.outputs!.length).toBeGreaterThan(0);
        expect(page.transactions ?? []).toEqual([]);
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'L4: with a stray second sync state for the backup, the rewind is written to the one the toolbox reads',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const real = await d.state();
        // A stray row for the same backup ahead of it ([0]), as a race could leave: the real one re-filed after it.
        const db = (d.phone as unknown as { db: { delete(s: string, k: number): Promise<void> } }).db;
        const { syncStateId: _id, ...copy } = real as Record<string, unknown>;
        await d.phone.insertSyncState({ ...copy, storageName: 'stray', refNum: 'stray', syncStateId: 0 } as never);
        await db.delete('sync_states', real.syncStateId!);
        await d.phone.insertSyncState({ ...copy, syncStateId: 0 } as never);
        const { user } = await d.phone.findOrInsertUser(d.kd.identityKey);
        const [stray] = await d.phone.findSyncStates({
          partial: { storageIdentityKey: d.backupSik, userId: user.userId },
        });
        expect(stray.storageName).toBe('stray'); // what [0] would pick
        // A gap the cursor skipped: a transaction pushed late with an old time, a coin under it touched since.
        _setPullOverlap(0);
        const { user: bu } = await d.backup.findOrInsertUser(d.kd.identityKey);
        const tx = new Transaction();
        tx.addInput({
          sourceTXID: hex32(),
          sourceOutputIndex: 0,
          unlockingScript: someone(),
          sequence: 0xffffffff,
        });
        tx.addOutput({ lockingScript: someone(), satoshis: 5_000 });
        const old = new Date(Date.now() - 3_600_000);
        const transactionId = await d.backup.insertTransaction({
          userId: bu.userId,
          status: 'completed',
          reference: 'late-l4',
          isOutgoing: false,
          satoshis: 0,
          description: 'pushed late',
          version: 1,
          lockTime: 0,
          txid: tx.id('hex'),
          rawTx: tx.toBinary(),
          created_at: old,
          updated_at: old,
        } as never);
        const script = tx.outputs[0].lockingScript.toBinary();
        await d.backup.insertOutput({
          userId: bu.userId,
          transactionId,
          vout: 0,
          satoshis: 5_000,
          spendable: false,
          change: false,
          type: 'custom',
          providedBy: 'you',
          purpose: '',
          outputDescription: 'spent since',
          txid: tx.id('hex'),
          lockingScript: script,
          scriptLength: script.length,
        } as never);
        d.logs.length = 0;
        expect(await d.pullToEnd().then(() => 'ok')).toBe('ok');
        expect(d.logs.filter((l) => /earlier pull skipped/.test(l)).length).toBe(1);
        expect((await d.phone.findTransactions({ partial: { txid: tx.id('hex') } })).length).toBe(1);
        const after = (
          await d.phone.findSyncStates({ partial: { storageIdentityKey: d.backupSik, userId: user.userId } })
        )[0];
        expect([after.storageName, String(after.when), after.syncMap]).toEqual([
          'stray',
          String(stray.when),
          stray.syncMap,
        ]); // the stray row was never touched
      } finally {
        _setPullOverlap();
        d.off();
      }
    },
    T,
  );
});

describe('what a full pass costs this device per page (cost review, 14 Nov 2026)', () => {
  test(
    "a page reads the sync map's text once in the guard and once in the toolbox, however many checks use it",
    async () => {
      // The sync state's map holds every backup id this device has merged: its text grows with the wallet, and each
      // parse of it is work in step with the wallet, on every page of a pass. The guard, the unfiled check and the
      // inbound check each parsed it (three a page, four with the toolbox's own).
      const d = await phoneWith(800);
      const parse = JSON.parse;
      const perPage: number[] = [];
      let inPage = false;
      const phone = d.phone as unknown as { processSyncChunk?: (...a: unknown[]) => Promise<unknown> };
      try {
        await d.pullToEnd();
        _setFullPassSlice(60_000); // the whole pass in one pull
        expect(await d.pull(Date.now() + FULL_PASS_EVERY_MS + 1)).toBe('started');
        JSON.parse = function (text: string, ...r: unknown[]) {
          if (inPage && typeof text === 'string' && text.includes('"idMap"')) perPage[perPage.length - 1]++;
          return (parse as (...a: unknown[]) => unknown)(text, ...r);
        } as typeof JSON.parse;
        const guarded = (Object.getPrototypeOf(d.phone) as typeof phone).processSyncChunk!;
        phone.processSyncChunk = async function (this: unknown, ...a: unknown[]) {
          perPage.push(0);
          inPage = true;
          try {
            return await guarded.apply(this, a);
          } finally {
            inPage = false;
          }
        };
        const outputs0 = d.stats.items;
        await d.pullToEnd();
        expect(d.stats.items - outputs0).toBeGreaterThan(800); // the pass ran: every row came again
        expect(perPage.length).toBeGreaterThan(3);
        // Every page but the last: the guard's one parse and the toolbox's. The last also records the pass as done.
        expect(perPage.slice(0, -1).every((n) => n === 2)).toBe(true);
        expect(perPage[perPage.length - 1]).toBeLessThanOrEqual(3);
        expect(await d.count()).toEqual({ outputs: 800, transactions: 200 });
      } finally {
        JSON.parse = parse;
        delete phone.processSyncChunk;
        d.off();
      }
    },
    T,
  );

  test(
    "the cost benchmark's snapshot paging serves the same pages as the backup's own paging",
    async () => {
      const d = await phoneWith(600);
      try {
        const pages = async () => {
          const out: string[] = [];
          const offsets = ENTITY_NAMES.map((name) => ({ name, offset: 0 }));
          for (let i = 0; i < 200; i++) {
            const c = (await d.backup.getSyncChunk({
              identityKey: d.kd.identityKey,
              fromStorageIdentityKey: d.backupSik,
              toStorageIdentityKey: d.sik,
              maxRoughSize: 400_000,
              maxItems: 300,
              offsets,
            } as never)) as unknown as Record<string, unknown[] | undefined>;
            out.push(JSON.stringify(ENTITIES.map((k) => c[k])));
            let rows = 0;
            ENTITIES.forEach((k, at) => {
              offsets[at].offset += c[k]?.length ?? 0;
              rows += c[k]?.length ?? 0;
            });
            if (!rows) break;
          }
          return out;
        };
        const real = await pages();
        const undo = servePagesFromSnapshot(d.backup);
        let served: string[];
        try {
          served = await pages();
        } finally {
          undo();
        }
        expect(real.length).toBeGreaterThan(5);
        expect(served).toEqual(real);
        expect(Object.keys(d.backup).filter((k) => (PAGED_READS as readonly string[]).includes(k))).toEqual([]);
      } finally {
        d.off();
      }
    },
    T,
  );
});

/**
 * The cost benchmark's phase table: where one pass spends its time on this device, by storage call (each call's time
 * counted once, at the outermost call) and for the sync map's text (parsed and written for every page; it grows with the
 * wallet). Wall-clock sums over awaited calls, so read them as shares, next to the pass's CPU time.
 */
function phaseTimers(phone: StorageIdb) {
  const acc = new Map<string, { ms: number; n: number }>();
  const add = (k: string, ms: number) => {
    const e = acc.get(k) ?? { ms: 0, n: 0 };
    e.ms += ms;
    e.n++;
    acc.set(k, e);
  };
  const kind = (name: string) =>
    name === 'findSyncStates'
      ? 'checkpoint read (findSyncStates)'
      : name === 'updateSyncState'
        ? 'checkpoint save (updateSyncState)'
        : /^(insert|update)/.test(name)
          ? `device write (${name})`
          : /^(find|count|get)/.test(name) && !/^get(SyncChunk|Settings|Services)$/.test(name)
            ? `device read (${name})`
            : undefined;
  const target = phone as unknown as Record<string, unknown>;
  const names = new Set<string>();
  for (let o: object | null = phone; o && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null)
    for (const k of Object.getOwnPropertyNames(o)) names.add(k);
  const wrapped: string[] = [];
  let depth = 0;
  for (const k of names) {
    const label = kind(k);
    const f = target[k] as ((...x: unknown[]) => unknown) | undefined;
    if (!label || typeof f !== 'function' || Object.prototype.hasOwnProperty.call(target, k)) continue;
    wrapped.push(k);
    target[k] = function (this: unknown, ...a: unknown[]) {
      if (depth > 0) return f.apply(this, a);
      depth++;
      const t = performance.now();
      const end = () => {
        depth--;
        add(label, performance.now() - t);
      };
      let r: unknown;
      try {
        r = f.apply(this, a);
      } catch (e) {
        end();
        throw e;
      }
      if (r && typeof (r as Promise<unknown>).then === 'function') return (r as Promise<unknown>).finally(end);
      end();
      return r;
    };
  }
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const isMap = (text: unknown) => typeof text === 'string' && text.length > 2_000 && text.includes('"idMap"');
  JSON.parse = function (text: string, ...r: unknown[]) {
    if (!isMap(text)) return (parse as (...x: unknown[]) => unknown)(text, ...r);
    const t = performance.now();
    const v = (parse as (...x: unknown[]) => unknown)(text, ...r);
    add('sync map text parsed', performance.now() - t);
    return v;
  } as typeof JSON.parse;
  JSON.stringify = function (...a: unknown[]) {
    const t = performance.now();
    const v = (stringify as (...x: unknown[]) => unknown)(...a) as string;
    if (typeof a[1] !== 'function' && isMap(v)) add('sync map text written', performance.now() - t);
    return v;
  } as typeof JSON.stringify;
  return {
    reset: () => acc.clear(),
    table: (title: string, ms: number, cpuMs: number) =>
      [
        `[full re-pull phases] ${title}: ${Math.round(ms)} ms wall, ${Math.round(cpuMs)} ms CPU`,
        ...[...acc.entries()]
          .sort((a, b) => b[1].ms - a[1].ms)
          .filter(([, e]) => e.ms >= 1)
          .map(([k, e]) => `  ${String(Math.round(e.ms)).padStart(8)} ms  ${String(e.n).padStart(7)}x  ${k}`),
      ].join('\n'),
    off: () => {
      JSON.parse = parse;
      JSON.stringify = stringify;
      for (const k of wrapped) delete target[k];
    },
  };
}
/** This process's CPU time so far (ms): unlike the wall clock, it doesn't count a machine that slept or was busy. */
const cpuNow = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1_000;
};

describe.skipIf(!BENCH)('the full re-pull: cost (BWX_FULLPASS_BENCH=1)', () => {
  for (const n of (process.env.BWX_FULLPASS_SIZES ?? '1000,5000,20000').split(',').map(Number))
    test(
      `rows, bytes and time per full pass at ${n} outputs`,
      async () => {
        let t = Date.now();
        let c = 0;
        let phases!: ReturnType<typeof phaseTimers>;
        const d = await phoneWith(n, (phone) => void (phases = phaseTimers(phone)));
        const setup = Date.now() - t;
        // The store's first merge (the open's, inside phoneWith: every row an insert, in one go) and, with it, this
        // device's first push back to the backup (the device read as the toolbox pages it: by offset).
        console.log(phases.table(`${n} outputs, the open (first merge: inserts; first push)`, d.openMs, d.openCpuMs));
        // Nothing writes to the backup from here on. Its pages come from a snapshot, as from a server with keyed
        // paging (servePagesFromSnapshot); BWX_FULLPASS_REAL_PAGING=1 keeps the StorageIdb's own paging by offset.
        const unserve =
          process.env.BWX_FULLPASS_REAL_PAGING === '1' ? () => undefined : servePagesFromSnapshot(d.backup);
        try {
          phases.reset();
          t = Date.now();
          c = cpuNow();
          const s0 = { ...d.stats };
          // The first pull after the open: every row again (all inside the 15-minute overlap), sliced
          // (FULL_PASS_SLICE_MS). Driven as the product does: pull until the pass is done.
          const firstSlices = await d.pullToEnd(BENCH_MAX_SLICES);
          const first = { ms: Date.now() - t, cpu: cpuNow() - c, ...diff(d.stats, s0), slices: firstSlices };
          expect(firstSlices).toBeLessThan(BENCH_MAX_SLICES); // a pass always ends
          await d.admit();
          const s1 = { ...d.stats };
          phases.reset();
          t = Date.now();
          c = cpuNow();
          expect(await d.pull(Date.now() + FULL_PASS_EVERY_MS + 1)).toBe('started');
          let slices = 1;
          while ((await d.state()).when == null || passUnderWay(await d.state())) {
            expect(slices).toBeLessThan(BENCH_MAX_SLICES); // bound: never loop forever
            await d.pull();
            slices++;
          }
          const again = { ms: Date.now() - t, cpu: cpuNow() - c, ...diff(d.stats, s1), slices };
          console.log(phases.table(`${n} outputs, a full re-pull (every row a no-op)`, again.ms, again.cpu));
          expect(await d.count()).toEqual({ outputs: n, transactions: Math.ceil(n / 4) });
          console.log(
            `[full re-pull cost] ${n} outputs (setup ${setup} ms, of it the open ${d.openMs} ms; the first pull after it: ${first.items} rows, ${mb(first.binBytes)} binary, ${first.ms} ms, ${Math.round(first.cpu)} ms CPU in ${first.slices} slices | full re-pull: ${again.items} rows, ${again.pages} pages, ${mb(again.binBytes)} binary / ${mb(again.jsonBytes)} JSON, ${again.ms} ms, ${Math.round(again.cpu)} ms CPU (${again.readMs} ms of it the backup's own page reads, ${again.ms - again.readMs} ms this device's checks and merge) in ${again.slices} slices`,
          );
        } finally {
          unserve();
          phases.off();
          d.off();
        }
      },
      30 * 60_000,
    );
});

/** A full pass is a few hundred slices at 20,000 outputs; this bound only catches one that never ends. */
const BENCH_MAX_SLICES = 5_000;

const diff = (a: Stats, b: Stats): Stats => ({
  pages: a.pages - b.pages,
  items: a.items - b.items,
  jsonBytes: a.jsonBytes - b.jsonBytes,
  binBytes: a.binBytes - b.binBytes,
  readMs: a.readMs - b.readMs,
});
const mb = (n: number) => `${(n / 1_048_576).toFixed(2)} MB`;

describe('rows that land on the backup late with old times (extension, 6 Nov 2026: 8734977f, backup tx 38521)', () => {
  /** The tail check, as initWallet runs it before a device-sync pull. */
  const tail = (d: Awaited<ReturnType<typeof phoneWith>>, now: number) =>
    requestTailPass({
      manager: d.sm as never,
      store: d.phone as never,
      identityKey: d.kd.identityKey,
      readerSik: d.backupSik,
      reader: d.client as never,
      now,
    });
  const has = async (d: Awaited<ReturnType<typeof phoneWith>>, txid: string) =>
    (await d.phone.findOutputs({ partial: { txid } })).length;

  test(
    "the incremental pull skips them; the tail check finds them by the backup's insert order and pulls only from there",
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        expect(await tail(d, Date.now())).toBe('in-step'); // nothing missing yet
        // The phone pushed 8734977f at 02:37 carrying 02:03 times: 34 minutes older than the cursor's 15-minute overlap.
        const late = await latePush(d.backup, d.kd.identityKey, 34 * 60_000, 3_500_000);
        d.built.txids.add(late);
        const t0 = Date.now();
        await d.pullToEnd();
        expect(await has(d, late)).toBe(0); // the bug: never sent
        const cursor = (await d.state()).when;
        expect(await tail(d, t0 + TAIL_CHECK_EVERY_MS + 1)).toBe('tail');
        const before = { ...d.stats };
        await d.pullToEnd();
        expect(await has(d, late)).toBe(1);
        // Only the rows after the first one this device never had: the late transaction, its coin, nothing else.
        expect(d.stats.items - before.items).toBeLessThanOrEqual(4);
        // The pass ends where the incremental cursor was (rows updated meanwhile before the tail still come), and it
        // is not recorded as a full pass (the weekly one stays due on its own schedule).
        const st = await d.state();
        expect(+new Date(st.when as string)).toBe(+new Date(cursor as string));
        expect(typeof markOf(st).tailDoneAt).toBe('number');
        expect(markOf(st).tailStartedAt).toBeUndefined();
        await d.admit();
        expect(await d.spendable()).toContain(`${late}.0`);
        // In step again: the next check (an interval on) finds nothing.
        expect(await tail(d, t0 + 2 * TAIL_CHECK_EVERY_MS + 2)).toBe('in-step');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'a check when nothing is missing is a few one-row probes and starts nothing; not again within the interval',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const st0 = await d.state();
        const before = { ...d.stats };
        const t0 = Date.now();
        expect(await tail(d, t0)).toBe('in-step');
        expect(d.stats.pages - before.pages).toBeLessThanOrEqual(24); // ≤ 2 probes per entity with ids
        expect(d.stats.items - before.items).toBeLessThanOrEqual(d.stats.pages - before.pages); // one row each at most
        const st = await d.state();
        expect(+new Date(st.when as string)).toBe(+new Date(st0.when as string)); // the cursor untouched
        expect(passUnderWay(st)).toBe(false);
        expect(await tail(d, t0 + TAIL_CHECK_EVERY_MS - 1)).toBe('not-due');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'never while a pass is under way (the pass reads everything anyway)',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        expect(await d.pull(Date.now() + 8 * DAY)).toBe('started'); // a weekly full pass begins
        _setFullPassSlice(0);
        await d.pull();
        expect(await tail(d, Date.now() + 9 * DAY)).toBe('busy');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'several late rows spread through history: one tail from the first, and each arrives',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const a = await latePush(d.backup, d.kd.identityKey, 2 * DAY, 1_111);
        await d.pullToEnd(); // the cursor moves (an ordinary pull), a is still missing
        const b = await latePush(d.backup, d.kd.identityKey, 3 * DAY, 2_222);
        for (const t of [a, b]) d.built.txids.add(t);
        expect(await tail(d, Date.now() + TAIL_CHECK_EVERY_MS + 1)).toBe('tail');
        await d.pullToEnd();
        expect([await has(d, a), await has(d, b)]).toEqual([1, 1]);
      } finally {
        d.off();
      }
    },
    T,
  );
});

describe('review of 8d59e33b: a stuck pass, an offset cap, an unfiled tail', () => {
  const tailCheck = (d: Awaited<ReturnType<typeof phoneWith>>, now: number, reader: unknown = d.client) =>
    requestTailPass({
      manager: d.sm as never,
      store: d.phone as never,
      identityKey: d.kd.identityKey,
      readerSik: d.backupSik,
      reader: reader as never,
      now,
    });
  const has = async (d: Awaited<ReturnType<typeof phoneWith>>, txid: string) =>
    (await d.phone.findOutputs({ partial: { txid } })).length;
  /** The schedule's answer alone (a pull's first step), whether or not the merge after it would fail. */
  const ask = (d: Awaited<ReturnType<typeof phoneWith>>, now: number) =>
    requestFullPass({
      manager: d.sm as never,
      store: d.phone as never,
      identityKey: d.kd.identityKey,
      readerSik: d.backupSik,
      now,
    });
  /** A pass from the start that gets a few pages in, then every page fails (the incident's shape). */
  const stuck = async (d: Awaited<ReturnType<typeof phoneWith>>, startedAt: number) => {
    await d.sm.runAsSync(async () => rewind(d.phone as never, await d.state(), startedAt, { onDemandAt: startedAt }));
    _setFullPassSlice(0);
    d.o.failAfterPages = d.stats.pages + 2;
    for (let i = 0; i < 3; i++) await d.pull(startedAt + i).catch(() => undefined);
    const st = await d.state();
    expect(st.when == null && passUnderWay(st)).toBe(true); // stopped part-way, the cursor unset
  };

  test(
    'the incident: a pass from the start stuck since yesterday is given up; the cursor comes back; the late coin arrives',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const late = await latePush(d.backup, d.kd.identityKey, 34 * 60_000, 3_500_000);
        d.built.txids.add(late);
        const t0 = Date.now();
        await stuck(d, t0 - 30 * 3_600_000); // started "6 Nov 07:52", a day and more ago
        // The old build saved no cursor at the rewind: the last good one comes from the newest times the map has seen
        // for transactions and outputs (baskets, tags and labels rarely change: their times are months old).
        await updateMark(d.phone as never, await d.state(), { fromWhen: undefined });
        const sm = JSON.parse(String((await d.state()).syncMap)) as Record<string, { maxUpdated_at?: string }>;
        const expected = Math.min(+new Date(sm.transaction.maxUpdated_at!), +new Date(sm.output.maxUpdated_at!));
        await d.sm.runAsSync(async () => {
          // A basket last touched months ago (the incident: 27 Oct for baskets, 1 Nov for labels).
          const row = await d.state();
          const m = JSON.parse(String(row.syncMap)) as Record<string, { maxUpdated_at?: string }>;
          m.outputBasket.maxUpdated_at = new Date(t0 - 120 * DAY).toISOString();
          await d.phone.updateSyncState(row.syncStateId!, { syncMap: JSON.stringify(m) } as never);
        });
        // Not on wall-clock age: only when its offsets stop moving for STUCK_PASS_MS of uptime.
        expect(await ask(d, t0)).toBe('resuming');
        let plan = '';
        for (let m = 1; m <= 40 && plan !== 'abandoned'; m++) plan = await ask(d, t0 + m * 60_000);
        expect(plan).toBe('abandoned');
        d.o.failAfterPages = undefined;
        const st = await d.state();
        // The deep pull's 48 h before the newest transaction/output time: never the basket's months.
        expect(+new Date(st.when as string)).toBe(expected - 48 * 3_600_000);
        expect(st.when == null).toBe(false);
        expect(passUnderWay(st)).toBe(false);
        expect(markOf(st).startedAt).toBeUndefined();
        _setFullPassSlice();
        // No new full pass for a day; the pulls and the tail check run again.
        expect(await d.pull(t0 + 1)).not.toBe('started');
        await d.pullToEnd();
        if (!(await has(d, late))) {
          expect(await tailCheck(d, t0 + 2)).toBe('tail');
          await d.pullToEnd();
        }
        expect(await has(d, late)).toBe(1);
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'a long pass that keeps moving is never given up, even opened briefly once a day for a week',
    async () => {
      const d = await phoneWith(400);
      try {
        await d.pullToEnd();
        const t0 = Date.now();
        await d.sm.runAsSync(async () => rewind(d.phone as never, await d.state(), t0, { onDemandAt: t0 }));
        _setFullPassSlice(0); // one page a pull: the pass takes many opens
        for (let day = 0; day < 7; day++) {
          const at = t0 + day * DAY;
          expect(await ask(d, at)).not.toBe('abandoned');
          await d.pull(at);
        }
        expect(passUnderWay(await d.state()) || markOf(await d.state()).doneAt !== undefined).toBe(true);
        expect(markOf(await d.state()).abandonedAt).toBeUndefined();
      } finally {
        _setFullPassSlice();
        d.off();
      }
    },
    T,
  );

  test(
    'a stuck pass on a phone opened briefly each day is still given up (each open counts up to 5 minutes)',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const t0 = Date.now();
        await stuck(d, t0);
        let plan = '';
        let opens = 0;
        while (opens < 20 && plan !== 'abandoned') plan = await ask(d, t0 + ++opens * DAY);
        expect(plan).toBe('abandoned');
        expect(opens).toBeLessThanOrEqual(STUCK_PASS_MS / (5 * 60_000) + 1);
      } finally {
        d.o.failAfterPages = undefined;
        d.off();
      }
    },
    T,
  );

  test(
    'a pass from the start that has not moved for 30 minutes of uptime is given up; a long gap counts 5 minutes',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const t0 = Date.now();
        await stuck(d, t0);
        // Checks a minute apart while the wallet is open; one 2-hour gap (closed) in the middle counts for nothing.
        let t = t0 + 10;
        let plan = '';
        let minutes = 0;
        while (minutes < 40) {
          plan = await ask(d, t);
          await d.pull(t).catch(() => undefined); // the merge still fails (the pass's next page)
          if (plan === 'abandoned') break;
          t += minutes === 10 ? 2 * 3_600_000 : 60_000;
          minutes++;
        }
        expect(plan).toBe('abandoned');
        expect(minutes).toBeGreaterThanOrEqual(STUCK_PASS_MS / 60_000 - 6);
        expect(minutes).toBeLessThan(STUCK_PASS_MS / 60_000 + 3);
        // A cursor saved at the rewind is the one put back.
        expect((await d.state()).when == null).toBe(false);
      } finally {
        d.o.failAfterPages = undefined;
        d.off();
      }
    },
    T,
  );

  test(
    'an older-build pass stopped mid-outputs, early coins touched recently: the fallback goes 48 h back and no output is skipped',
    async () => {
      const d = await phoneWith(400);
      try {
        await d.pullToEnd();
        const N = Date.now();
        const HOUR = 3_600_000;
        const outs = (await d.backup.findOutputs({ partial: {} })).sort((a, b) => a.outputId - b.outputId);
        const txs = (await d.backup.findTransactions({ partial: {}, noRawTx: true })).sort(
          (a, b) => a.transactionId - b.transactionId,
        );
        const lateX = outs[outs.length - 3];
        // Another device changed coin X (late in the backup's order) an hour after this device's cursor.
        await d.backup.updateOutput(lateX.outputId, { spendable: false, updated_at: new Date(N + HOUR) } as never);
        // Early rows touched recently: the stuck pass reads them, so the newest times it saw are 5 h on.
        await d.backup.updateOutput(outs[1].outputId, { updated_at: new Date(N + 5 * HOUR) } as never);
        await d.backup.updateTransaction(txs[0].transactionId, { updated_at: new Date(N + 5 * HOUR) } as never);
        // A pass from the start on the old build (no saved cursor) reads every transaction and the first outputs.
        await d.sm.runAsSync(async () => rewind(d.phone as never, await d.state(), N, { onDemandAt: N }));
        await updateMark(d.phone as never, await d.state(), { fromWhen: undefined });
        _setFullPassSlice(0);
        const outputCount = async () =>
          (JSON.parse(String((await d.state()).syncMap)) as Record<string, { count: number }>).output.count;
        for (let i = 0; i < 50 && (await outputCount()) === 0; i++) await d.pull(N);
        expect(await outputCount()).toBeGreaterThan(0);
        expect(await outputCount()).toBeLessThan(outs.length - 3); // X not reached
        d.o.failAfterPages = d.stats.pages; // then it stalls
        let plan = '';
        for (let m = 1; m <= 40 && plan !== 'abandoned'; m++) plan = await ask(d, N + m * 60_000);
        expect(plan).toBe('abandoned');
        expect(+new Date((await d.state()).when as string)).toBeLessThanOrEqual(N + 5 * HOUR - 48 * HOUR);
        d.o.failAfterPages = undefined;
        _setFullPassSlice();
        await d.pullToEnd();
        const x = (await d.phone.findOutputs({ partial: { txid: lateX.txid, vout: lateX.vout } }))[0];
        expect(+x.updated_at!).toBeGreaterThanOrEqual(N + HOUR); // X's change arrived
      } finally {
        d.o.failAfterPages = undefined;
        _setFullPassSlice();
        d.off();
      }
    },
    T,
  );

  test(
    'an entity too large to skip: the earlier ones still get their tail, and the pass ends where it begins',
    async () => {
      const d = await phoneWith(400);
      try {
        await d.pullToEnd();
        const late = await latePush(d.backup, d.kd.identityKey, 34 * 60_000, 4_321);
        d.built.txids.add(late);
        _setTailOffsetCap(200); // proofs and transactions (~100) fit; outputs (401) count as oversized here
        expect(await tailCheck(d, Date.now())).toBe('tail');
        await d.pullToEnd();
        expect((await d.phone.findTransactions({ partial: { txid: late }, noRawTx: true })).length).toBe(1);
        const st = await d.state();
        expect(passUnderWay(st)).toBe(false); // ended cleanly at the outputs, offsets reset
        expect(st.when == null).toBe(false);
        expect(markOf(st).tailStartedAt).toBeUndefined();
      } finally {
        _setTailOffsetCap();
        d.off();
      }
    },
    T,
  );

  test(
    'a backup that refuses the probes (an offset cap): tried again after TAIL_RETRY_MS, never before every pull',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const capped = new Proxy(d.client, {
          get: (t, p) =>
            p === 'getSyncChunk'
              ? async (a: { offsets: { offset: number }[] }) => {
                  if (a.offsets.some((o) => o.offset > 3)) throw new Error('offset exceeds the cap');
                  return (t as unknown as { getSyncChunk: (x: unknown) => Promise<unknown> }).getSyncChunk(a);
                }
              : Reflect.get(t, p, t),
        });
        const t0 = Date.now();
        expect(await tailCheck(d, t0, capped)).toBe('unknown');
        expect(await tailCheck(d, t0 + 60_000, capped)).toBe('not-due');
        expect(await tailCheck(d, t0 + TAIL_RETRY_MS + 1, d.client)).toBe('in-step');
      } finally {
        d.off();
      }
    },
    T,
  );

  test(
    'a tail pass given up (an unfiled row): the cursor back, offsets reset, a full pass asked for',
    async () => {
      const d = await phoneWith(200);
      try {
        await d.pullToEnd();
        const late = await latePush(d.backup, d.kd.identityKey, 34 * 60_000, 1_234);
        d.built.txids.add(late);
        const cursor = (await d.state()).when;
        expect(await tailCheck(d, Date.now())).toBe('tail');
        expect(passUnderWay(await d.state())).toBe(true);
        await d.sm.runAsSync(async () => abandonTail(d.phone as never, await d.state(), { due: 'unfiled' }));
        const st = await d.state();
        expect(+new Date(st.when as string)).toBe(+new Date(cursor as string));
        expect(passUnderWay(st)).toBe(false);
        expect(markOf(st).due).toBe('unfiled');
        expect(markOf(st).tailStartedAt).toBeUndefined();
        expect(await d.pull(Date.now() + 1)).toBe('started'); // the full pass it asked for
      } finally {
        d.off();
      }
    },
    T,
  );
});
