/**
 * What the 12 words bring back, checked against a real restore (services/wordsCheck.ts).
 *
 * A made-up wallet holds every kind of item. The check marks each one. Then the wallet is opened again from the same
 * key on an empty device, with every server of ours and 1Sat's wallet store cut off (any network call fails the test;
 * the only reads are a made-up public index of the chain), and the restore's own steps run: the address sync, the old
 * addresses, the lock search and Recover change. Every item marked 'words' must be back, spendable, for the same
 * amount and on the same script. One that isn't fails.
 *
 * Local only: fake-indexeddb, a made-up chain, random keys, nothing broadcast.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  Beef,
  KeyDeriver,
  LockingScript,
  MerklePath,
  P2PKH,
  PrivateKey,
  PublicKey,
  Transaction,
  UnlockingScript,
  Utils,
  type WalletProtocol,
} from '@bsv/sdk';
import { Monitor, StorageIdb, StorageProvider, Wallet, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import { sweepDeposit, type OneSatContext } from '@1sat/actions';
import { Lock } from '@1sat/templates';
import { keepGlobals } from '../testing/stubGlobals';
import { fixUtxoStatus } from '../services/utxoStatus';
import { planAddressScan } from '../services/addressScan';
import { runPrioritySync } from '../services/prioritySyncRun';
import { installLegacySigner, syncLegacyOrd } from '../services/legacyOrd';
import { brc29Script } from '../services/recoverByTxid';
import {
  recoverSeedChange,
  wocAddressHistory,
  wocScriptHash,
  wocSpentLookup,
  type SeedChangeState,
} from '../services/seedChange';
import { makeSeedChangeDeps, seedChangeKV } from '../services/seedChangeWiring';
import { changeSearchStore, wantChangeSearch } from '../services/changeSearchStore';
import { searchForChange, wanted, type ChangeSearch } from '../services/changeSearch';
import { checkWords, summarize as summarizeWith, type CheckedItem, type WordsCheck } from '../services/wordsCheck';
import type { DeepDeps } from '../services/minedDeep';
import { readStamp, readWordsFacts } from '../services/wordsCheckWiring';
import { findBsvLocks } from '../mobile/locks/lockFinder';
import { deriveSessionKey } from '../mobile/media/stream/session';
import { cancelKeyID } from '../mobile/sell/sell';

/** These made-up wallets have nothing outside their list of coins, unless a test says so. */
const summarize = (c: WordsCheck) => summarizeWith(c, []);

const W = Wallet as unknown as { bwxDeterministicChange: boolean };
const HEIGHT = 971_004;
const ONESAT: WalletProtocol = [0, 'onesat'];

// ── Nothing may reach a network ─────────────────────────────────────────────────────────────
keepGlobals('fetch', 'localStorage');
const reached: string[] = [];
const kv = new Map<string, string>();
beforeAll(() => {
  const g = globalThis as { fetch: unknown; localStorage?: unknown };
  g.fetch = (async (u: unknown) => {
    reached.push(String(u));
    throw new Error('every server is cut off in this test');
  }) as never;
  g.localStorage = {
    getItem: (k: string) => kv.get(k) ?? null,
    setItem: (k: string, v: string) => void kv.set(k, String(v)),
    removeItem: (k: string) => void kv.delete(k),
    clear: () => kv.clear(),
  };
});
afterAll(() => expect(reached).toEqual([]));

// ── The made-up chain, and what a public index says about it ────────────────────────────────
type Chain = { raw: Map<string, number[]>; mined: Map<string, number>; spent: Map<string, string> };
const newChain = (): Chain => ({ raw: new Map(), mined: new Map(), spent: new Map() });
const pathFor = (c: Chain, txid: string) =>
  new MerklePath(c.mined.get(txid)!, [[{ offset: 0, hash: txid, txid: true }]]);
const outs = (c: Chain, txid: string) => Transaction.fromBinary(c.raw.get(txid)!).outputs;

const mine = (c: Chain, raw: number[], mined = true) => {
  const tx = Transaction.fromBinary(raw);
  const txid = tx.id('hex');
  c.raw.set(txid, raw);
  if (mined && !c.mined.has(txid)) c.mined.set(txid, HEIGHT + c.mined.size);
  for (const i of tx.inputs) c.spent.set(`${i.sourceTXID}.${i.sourceOutputIndex}`, txid);
  return txid;
};

const beefOf = (c: Chain, txid: string) => {
  const tx = Transaction.fromBinary(c.raw.get(txid)!);
  tx.merklePath = pathFor(c, txid);
  const b = new Beef();
  b.mergeTransaction(tx);
  return b;
};

/** The toolbox's chain services: raw transactions, proofs, spends, a broadcaster that only says yes. */
const toolboxServices = (c: Chain) => {
  const tracker = { isValidRootForHeight: async () => true, currentHeight: async () => HEIGHT + 1000 };
  const svc: Record<string, unknown> = {
    chain: 'main',
    txo: {
      get: async (o: string) => {
        const [txid, vout] = o.split(/[._]/);
        if (!c.mined.has(txid)) throw new Error('404 Not Found');
        const spend = c.spent.get(`${txid}.${vout}`);
        return { outpoint: `${txid}.${vout}`, score: 0, ...(spend ? { spend } : {}) };
      },
    },
    getChainTracker: async () => tracker,
    getHeight: async () => HEIGHT + 1000,
    getBsvExchangeRate: async () => 50,
    getFiatExchangeRate: async () => 1,
    nLockTimeIsFinal: async () => true,
    getHeaderForHeight: async () => new Array(80).fill(0),
    hashOutputScript: (s: string) => s,
    getStatusForTxids: async (txids: string[]) => ({
      results: txids.map((txid) => ({ txid, status: c.mined.has(txid) ? 'mined' : 'unknown', depth: 1 })),
    }),
    getRawTx: async (txid: string) => ({ txid, name: 'mock', rawTx: c.raw.get(txid) }),
    getMerklePath: async (txid: string) =>
      c.mined.has(txid)
        ? {
            name: 'mock',
            merklePath: pathFor(c, txid),
            header: {
              version: 1,
              previousHash: '00'.repeat(32),
              merkleRoot: txid,
              time: 1760421413,
              bits: 0x1d00ffff,
              nonce: 0,
              height: c.mined.get(txid)!,
              hash: '00'.repeat(32),
            },
          }
        : { name: 'mock', notes: [] },
    postBeef: async (_b: Beef, txids: string[]) => [
      { name: 'arc', status: 'success', txidResults: txids.map((txid) => ({ txid, status: 'success' })) },
    ],
  };
  expect(fixUtxoStatus(svc)).toBe(true);
  return new Proxy(svc, {
    get(t, p) {
      if (p in t || typeof p === 'symbol' || p === 'then') return (t as Record<string | symbol, unknown>)[p];
      return async () => {
        throw new Error(`mock services: ${String(p)} not implemented`);
      };
    },
  });
};

/** 1Sat's public index, as the address sync and the lock search read it. */
const publicIndex = (c: Chain) => ({
  owner: {
    async *sync(addresses: string[]) {
      const scripts = new Set(addresses.map((a) => new P2PKH().lock(a).toHex()));
      for (const [txid, height] of c.mined)
        for (const [v, o] of outs(c, txid).entries())
          if (scripts.has(o.lockingScript.toHex()))
            yield { outpoint: `${txid}.${v}`, score: height, spendTxid: c.spent.get(`${txid}.${v}`) };
    },
    async *getTxos() {
      yield { type: 'done' as const };
    },
  },
  beef: {
    getRawTx: async (txid: string) => Uint8Array.from(c.raw.get(txid)!),
    getBeef: async (txid: string) => beefOf(c, txid).toBinary(),
  },
  txo: {
    getBatch: async (ops: string[]) => ops.map(() => ({ data: {} })),
    search: async (key: string) => {
      const owner = key.replace(/^own:/, '');
      return [...c.mined.keys()].flatMap((txid) =>
        outs(c, txid).flatMap((o, v) =>
          Lock.decode(o.lockingScript)?.address === owner && !c.spent.has(`${txid}.${v}`)
            ? [{ outpoint: `${txid}.${v}`, score: 0, satoshis: o.satoshis }]
            : [],
        ),
      );
    },
    getSpends: async (ops: string[]) => ops.map((o) => c.spent.get(o.replace('_', '.')) ?? null),
  },
  getBeefForTxid: async (txid: string) => Beef.fromBinary(beefOf(c, txid).toBinary()),
  chaintracks: { currentHeight: async () => HEIGHT + 1000 },
});

/** WhatsOnChain: who spent a coin, and an address's history by its exact script (inputs and outputs). */
const woc = (c: Chain) => async (url: string) => {
  const answer = (status: number, body: unknown) =>
    ({ status, ok: status === 200, json: async () => body }) as unknown as Response;
  const h = /\/script\/([0-9a-f]{64})\/(confirmed|unconfirmed)\/history/.exec(url);
  if (h) {
    const on = (txid: string, v: number) => {
      const o = c.raw.has(txid) ? outs(c, txid)[v] : undefined;
      return !!o && wocScriptHash(o.lockingScript.toHex()) === h[1];
    };
    const result = [...c.raw.keys()]
      .filter((t) => c.mined.has(t) === (h[2] === 'confirmed'))
      .filter((t) => {
        const tx = Transaction.fromBinary(c.raw.get(t)!);
        return tx.outputs.some((_, v) => on(t, v)) || tx.inputs.some((i) => on(i.sourceTXID!, i.sourceOutputIndex));
      })
      .map((tx_hash) => ({ tx_hash }));
    return result.length || h[2] === 'unconfirmed'
      ? answer(200, { result, nextPageToken: '', error: '' })
      : answer(404, {});
  }
  const m = /\/tx\/([0-9a-f]{64})\/(\d+)\/spent$/.exec(url);
  const by = m ? c.spent.get(`${m[1]}.${m[2]}`) : undefined;
  return by ? answer(200, { txid: by, status: c.mined.has(by) ? 'confirmed' : 'unconfirmed' }) : answer(404, {});
};

// ── A device ────────────────────────────────────────────────────────────────────────────────
let dbn = 0;
/** A store of its own, as a backup that several devices share. */
async function openBackup(c: Chain) {
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  const name = `wordscheck-backup-${++dbn}`;
  (s as unknown as { dbName: string }).dbName = name;
  await s.migrate(name, PrivateKey.fromRandom().toPublicKey().toString());
  await s.makeAvailable();
  s.setServices(toolboxServices(c) as never);
  return s;
}
async function openDevice(root: PrivateKey, c: Chain) {
  const services = toolboxServices(c);
  const dbName = `wordscheck-${++dbn}`;
  const kd = new KeyDeriver(root);
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  (s as unknown as { dbName: string }).dbName = dbName;
  await s.migrate(dbName, PrivateKey.fromRandom().toPublicKey().toString());
  await s.makeAvailable();
  s.setServices(services as never);
  const storage = new WalletStorageManager(kd.identityKey, s);
  await storage.makeAvailable();
  storage.setServices(services as never);
  const monitor = new Monitor({
    chain: 'main',
    services: services as never,
    storage,
    chaintracks: { isValidRootForHeight: async () => true, currentHeight: async () => HEIGHT + 1000 } as never,
    msecsWaitPerMerkleProofServiceReq: 0,
    taskRunWaitMsecs: 0,
    abandonedMsecs: 300000,
    unprovenAttemptsLimitTest: 10,
    unprovenAttemptsLimitMain: 144,
    maxRebroadcastAttempts: 0,
  } as never);
  monitor.addDefaultTasks();
  const wallet = new Wallet({ chain: 'main', keyDeriver: kd, storage, services: services as never, monitor } as never);
  const ctx = { wallet, services: publicIndex(c), chain: 'main' } as unknown as OneSatContext;
  return { wallet, storage, store: s, kd, services, monitor, ctx };
}
type Device = Awaited<ReturnType<typeof openDevice>>;

const rawOf = (d: Device, txid: string) =>
  d.storage.runAsStorageProvider(async (sp) => {
    const r = await sp.getProvenOrRawTx(txid);
    return Array.from((r.proven?.rawTx ?? r.rawTx)!);
  });

/** The chain mines what this device sent, and the device hears of it. */
const settle = async (d: Device, c: Chain, txid: string) => {
  mine(c, await rawOf(d, txid));
  await d.storage.runAsStorageProvider(async (sp) => {
    const [t] = await sp.findTransactions({ partial: { txid } });
    const raw = Array.from(c.raw.get(txid)!);
    const { proven } = await sp.findOrInsertProvenTx({
      created_at: new Date(),
      updated_at: new Date(),
      provenTxId: 0,
      txid,
      height: c.mined.get(txid)!,
      index: 0,
      merklePath: pathFor(c, txid).toBinary(),
      rawTx: raw,
      blockHash: '00'.repeat(32),
      merkleRoot: txid,
    } as never);
    await sp.updateTransaction(t.transactionId, { status: 'completed', provenTxId: proven.provenTxId } as never);
    for (const r of await sp.findProvenTxReqs({ partial: { txid } }))
      await sp.updateProvenTxReq(r.provenTxReqId, { status: 'completed', provenTxId: proven.provenTxId } as never);
  });
};

/** Somebody pays this script. */
let salt = 0;
const paidBy = (c: Chain, outputs: { script: string; satoshis: number }[], mined = true) => {
  const theirs = new Transaction();
  theirs.addInput({
    sourceTXID: (++salt + 0xabc000).toString(16).padStart(64, '0'),
    sourceOutputIndex: 0,
    unlockingScript: UnlockingScript.fromHex('51'),
    sequence: 0xffffffff,
  });
  theirs.addOutput({ lockingScript: LockingScript.fromHex('51'), satoshis: 20_000_000 });
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: mine(c, theirs.toBinary()),
    sourceOutputIndex: 0,
    unlockingScript: UnlockingScript.fromHex('51'),
    sequence: 0xffffffff,
  });
  for (const o of outputs) tx.addOutput({ lockingScript: LockingScript.fromHex(o.script), satoshis: o.satoshis });
  return mine(c, tx.toBinary(), mined);
};

const addressScript = (d: Device, i: number) =>
  new P2PKH().lock(d.kd.derivePublicKey(ONESAT, `1sat ${i}`, 'self', true).toAddress()).toHex();

const file = (d: Device, c: Chain, txid: string, vout: number, basket: string, ci: object, tags: string[] = []) =>
  d.wallet.internalizeAction({
    tx: beefOf(c, txid).toBinaryAtomic(txid),
    outputs: [
      {
        outputIndex: vout,
        protocol: 'basket insertion',
        insertionRemittance: { basket, customInstructions: JSON.stringify(ci), tags: [`id:t${vout}`, ...tags] },
      },
    ],
    description: 'made-up item',
  });

const pay = async (d: Device, c: Chain, satoshis: number) => {
  const r = await d.wallet.createAction({
    description: 'pay someone',
    outputs: [
      {
        lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex(),
        satoshis,
        outputDescription: 'payment',
      },
    ],
    options: { acceptDelayedBroadcast: false },
  });
  await settle(d, c, r.txid!);
  return r.txid!;
};

const check = async (
  d: Device,
  legacy: { pay?: string; ord?: string } = {},
  fromWords = true,
  deep?: DeepDeps,
): Promise<WordsCheck> =>
  checkWords(
    await readWordsFacts({
      storage: d.storage as never,
      keyDeriver: d.kd,
      fromWords,
      legacy,
      restoreRemotes: ['https://wallet.1sat.app'],
      deep,
    }),
  );

/** Everything a device can spend, by outpoint. */
const held = async (d: Device) => {
  const rows = await d.storage.runAsStorageProvider((sp) => sp.findOutputs({ partial: {} }));
  return new Map(
    rows.filter((o) => o.spendable).map((o) => [`${o.txid}.${o.vout}`, { sats: o.satoshis, basketId: o.basketId }]),
  );
};

/**
 * The search for older change, as the wallet runs it after a restore. What it keeps (the search and the scan) outlives
 * each opening, as storage.local does. `now` moves on by itself: a lookup takes a second.
 */
const newSearch = (
  root: PrivateKey,
  c: Chain,
  o: {
    legacyPay?: PrivateKey;
    runMs?: number;
    /** In the device's own storage.local, as the wallet keeps it, not in this object. */
    stored?: boolean;
    backupsConfigured?: number;
    saveSoon?: () => void;
    idle?: () => Promise<void>;
  } = {},
) => {
  const at = { now: 1_000_000 };
  const net = { up: true, lookups: 0, onLookup: () => undefined as void };
  const kept = { scan: null as SeedChangeState | null, search: wanted(at.now) as ChangeSearch | null };
  const index = woc(c);
  const fetch = async (url: string) => {
    at.now += 1000;
    net.lookups++;
    net.onLookup();
    if (!net.up) throw new Error('no network');
    return index(url);
  };
  const open = (d: Device, here: () => boolean = () => true) => {
    const services = new Proxy(d.services as Record<string, unknown>, {
      get: (t, k) =>
        k === 'getRawTx' && !net.up ? async () => Promise.reject(new Error('no network')) : Reflect.get(t, k),
    });
    const receive = Array.from({ length: 5 }, (_, n) =>
      d.kd.derivePublicKey(ONESAT, `1sat ${n}`, 'self', true).toAddress(),
    );
    const id = d.kd.identityKey;
    return searchForChange({
      store: o.stored
        ? changeSearchStore(id)
        : {
            load: async () => structuredClone(kept.search),
            save: async (x) => void (kept.search = structuredClone(x)),
          },
      here,
      onDevice: () => d.storage.isActiveStorageProvider(),
      online: () => true,
      now: () => at.now,
      rest: async () => undefined,
      added: () => undefined,
      run: (since) =>
        recoverSeedChange(
          makeSeedChangeDeps({
            storage: d.storage,
            wallet: d.wallet as never,
            services: services as never,
            seedAddresses: () => [root.toAddress(), ...(o.legacyPay ? [o.legacyPay.toAddress()] : []), ...receive],
            spentBy: wocSpentLookup({ fetch, minIntervalMs: 0, sleep: async () => undefined }),
            addressHistory: wocAddressHistory({ fetch, minIntervalMs: 0, sleep: async () => undefined }),
            kv: o.stored
              ? seedChangeKV(id)
              : {
                  load: async () => structuredClone(kept.scan),
                  save: async (x) => void (kept.scan = structuredClone(x)),
                },
            restartFor: since,
            backupsConfigured: () => o.backupsConfigured ?? 0,
            saveSoon: o.saveSoon,
            idle: o.idle,
            now: () => at.now,
            runMs: o.runMs,
            stop: () => !here(),
            log: () => undefined,
          }),
        ),
    });
  };
  return { at, net, kept, open };
};

/** An empty device, the same words, and only the steps a restore takes. */
async function restoreFromWords(root: PrivateKey, c: Chain, legacyPay?: PrivateKey, o: { search?: boolean } = {}) {
  const d = await openDevice(root, c);
  if (legacyPay) installLegacySigner(d.wallet, { pay: legacyPay });
  await runPrioritySync(d.ctx, { count: planAddressScan(undefined, undefined).count });
  if (legacyPay) {
    const address = legacyPay.toAddress();
    const script = new P2PKH().lock(address).toHex();
    const funding = [...c.mined.keys()].flatMap((t) =>
      outs(c, t).flatMap((o, v) =>
        o.lockingScript.toHex() === script && !c.spent.has(`${t}.${v}`)
          ? [{ outpoint: `${t}_${v}`, satoshis: o.satoshis }]
          : [],
      ),
    );
    await syncLegacyOrd({
      wallet: d.wallet,
      services: d.ctx.services as never,
      chain: 'main',
      address,
      kind: 'pay',
      scan: (async () => ({ funding })) as never,
    });
  }
  await findBsvLocks(d.ctx, `account-${dbn}`);
  // Nobody presses Recover change: the wallet looks by itself (services/changeSearch.ts).
  const search = newSearch(root, c, { legacyPay });
  if (o.search !== false) expect(await search.open(d)).toBe('done');
  return d;
}

const op = (o: { txid: string; vout: number }) => `${o.txid}.${o.vout}`;
const at = (r: WordsCheck, txid: string, vout?: number) =>
  r.items.filter((o) => o.txid === txid && (vout === undefined || o.vout === vout));

/** The comparison that matters: each 'words' item is back; the rest are named, and never promised. */
async function compare(c: Chain, before: WordsCheck, after: Device) {
  const back = await held(after);
  const promised = before.items.filter((o) => o.verdict.mark === 'words');
  const lost = promised.filter((o) => back.get(op(o))?.sats !== o.satoshis).map((o) => ({ ...o, was: 'promised' }));
  expect(lost).toEqual([]);
  for (const o of promised) expect(c.spent.has(op(o))).toBe(false);
  return {
    promised,
    // At risk, and did come back: allowed (it is the careful side), and worth seeing.
    careful: before.items.filter((o) => o.verdict.mark !== 'words' && back.has(op(o))),
  };
}

const why = (o: CheckedItem) => (o.verdict.mark === 'words' ? o.verdict.step : o.verdict.why);

describe('a wallet with every kind of item, wiped, and brought back from its words alone', () => {
  test('every item marked "words" comes back; everything else was named as at risk', async () => {
    const c = newChain();
    const root = PrivateKey.fromRandom();
    const legacyPay = PrivateKey.fromRandom();
    const a = await openDevice(root, c);
    const undo = installLegacySigner(a.wallet, { pay: legacyPay });

    // 1. Paid by name: a one-off address only the sender's message names. Then a payment made from it alone.
    const receiveByName = async (satoshis: number, mined = true) => {
      const d = {
        derivationPrefix: Utils.toBase64([1, 2, 3, ++salt]),
        derivationSuffix: Utils.toBase64([9, salt]),
        senderIdentityKey: new PrivateKey(1).toPublicKey().toString(),
      };
      const txid = paidBy(c, [{ script: brc29Script(a.kd, d), satoshis }], mined);
      if (!mined) return txid;
      await a.wallet.internalizeAction({
        tx: beefOf(c, txid).toBinaryAtomic(txid),
        outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: d }],
        description: 'paid by name',
      });
      return txid;
    };
    await receiveByName(400_000);
    const fromName = await pay(a, c, 30_000);

    // 2. Change made before it came from the wallet's key.
    W.bwxDeterministicChange = false;
    let old: string;
    try {
      old = await pay(a, c, 20_000);
    } finally {
      W.bwxDeterministicChange = true;
    }
    const afterOld = await pay(a, c, 10_000);

    // 3. Paid on a fixed address, and moved into the wallet: its change is found, and so is the next payment's.
    const deposit = paidBy(c, [{ script: addressScript(a, 2), satoshis: 9_000_000 }]);
    const key = (i: number) => ({ protocolID: ONESAT, keyID: `1sat ${i}`, counterparty: 'self' });
    await file(a, c, deposit, 0, '1sat-deposit', key(2));
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid?: string; error?: string };
    expect(swept.error).toBeUndefined();
    await settle(a, c, swept.txid!);
    const bigPayment = await pay(a, c, 7_000_000);

    // 4. Waiting on fixed addresses: one a new device looks at, one past the last it looks at, and the old pay address.
    const waiting = paidBy(c, [{ script: addressScript(a, 24), satoshis: 50_000 }]);
    await file(a, c, waiting, 0, '1sat-deposit', key(24));
    const tooFar = paidBy(c, [{ script: addressScript(a, 25), satoshis: 60_000 }]);
    await file(a, c, tooFar, 0, '1sat-deposit', key(25));
    const oldAddress = paidBy(c, [{ script: new P2PKH().lock(legacyPay.toAddress()).toHex(), satoshis: 70_000 }]);
    await file(a, c, oldAddress, 0, '1sat-deposit', {
      protocolID: [2, 'bwalletx legacy pay'],
      keyID: 'legacy pay',
      counterparty: 'self',
    });

    // 5. Locks: one the search takes in, one under its smallest.
    const lockAddress = a.kd.derivePublicKey(ONESAT, 'lock', 'self', true).toAddress();
    const locks = paidBy(c, [
      { script: Lock.lock(lockAddress, HEIGHT + 9_000).toHex(), satoshis: 250_000 },
      { script: Lock.lock(lockAddress, HEIGHT + 9_000).toHex(), satoshis: 999 },
    ]);
    const lockKey = { protocolID: ONESAT, keyID: 'lock' };
    await file(a, c, locks, 0, 'lock', lockKey, [`until:${HEIGHT + 9_000}`]);
    await file(a, c, locks, 1, 'lock', lockKey, [`until:${HEIGHT + 9_000}`]);

    // 6. A token, a collectible, a name and a site's own item, each on a one-off key.
    const oneOff = () =>
      new P2PKH().lock(a.kd.derivePublicKey(ONESAT, `k-${++salt}`, 'self', true).toAddress()).toHex();
    const tokenId = `${'ab'.repeat(32)}_0`;
    const json = Utils.toHex(
      Utils.toArray(JSON.stringify({ p: 'bsv-20', op: 'transfer', id: tokenId, amt: '12345' }), 'utf8'),
    );
    const push = (hex: string) =>
      hex.length / 2 > 75
        ? `4c${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`
        : `${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`;
    const type = Utils.toHex(Utils.toArray('application/bsv-20', 'utf8'));
    const tokenScript = `0063036f726451${push(type)}00${push(json)}68${oneOff()}`;
    const things = paidBy(c, [
      { script: tokenScript, satoshis: 1 },
      { script: oneOff(), satoshis: 1 },
      { script: oneOff(), satoshis: 1 },
      { script: oneOff(), satoshis: 5_000 },
    ]);
    const k = { protocolID: ONESAT, keyID: 'k', counterparty: 'self' };
    await file(a, c, things, 0, 'bsv21', k);
    await file(a, c, things, 1, '1sat', k);
    await file(a, c, things, 2, 'opns', k);
    await file(a, c, things, 3, 'a site', k);

    const before = await check(a, { pay: legacyPay.toAddress() });
    undo();
    const s = summarize(before);

    // What the check said.
    const only = (txid: string, vout?: number) => [...new Set(at(before, txid, vout).map(why))];
    expect(only(waiting)).toEqual(['scan']);
    expect(only(oldAddress)).toEqual(['scan']);
    expect(only(tooFar)).not.toContain('scan');
    expect(only(locks, 0)).toEqual(['locks']);
    expect(only(locks, 1)).toEqual(['other']);
    expect(only(things, 0)).toEqual(['random-key']);
    expect(at(before, things, 0)[0].token).toEqual({ id: tokenId, amt: '12345' });
    expect(only(things, 1)).toEqual(['random-key']);
    expect(only(things, 2)).toEqual(['random-key']);
    expect(only(things, 3)).toEqual(['other']);
    expect(only(swept.txid!).concat(only(bigPayment))).toContain('change');
    // New change, and no way to it from a fixed address.
    const unlinked = [...at(before, fromName), ...at(before, afterOld)];
    for (const o of unlinked) expect(why(o)).toBe('no-path');
    for (const o of at(before, old)) expect(why(o)).toBe('random-change');
    expect(before.items.some((o) => why(o) === 'no-path')).toBe(true);
    expect(s.safe).toBe(false);
    expect(s.indexes).toEqual(['1Sat', 'WhatsOnChain']);

    // Wiped: nothing of the first device is used from here on but its words.
    const b = await restoreFromWords(root, c, legacyPay);
    const { promised, careful } = await compare(c, before, b);
    expect([...new Set(promised.map(why))].sort()).toEqual(['change', 'locks', 'scan']);
    // And the warnings were true: nothing at risk came back.
    expect(careful.map((o) => `${why(o)} ${op(o)}`)).toEqual([]);

    // Brought back coins can be spent.
    await sweepDeposit.execute(b.ctx, {});
    expect(await pay(b, c, 1_000_000)).toMatch(/^[0-9a-f]{64}$/);
  }, 120_000);

  test('only ever paid by name: everything is at risk, new change too, and nothing comes back', async () => {
    const c = newChain();
    const root = PrivateKey.fromRandom();
    const a = await openDevice(root, c);
    const d = {
      derivationPrefix: Utils.toBase64([4, 4]),
      derivationSuffix: Utils.toBase64([5]),
      senderIdentityKey: new PrivateKey(1).toPublicKey().toString(),
    };
    const txid = paidBy(c, [{ script: brc29Script(a.kd, d), satoshis: 800_000 }]);
    await a.wallet.internalizeAction({
      tx: beefOf(c, txid).toBinaryAtomic(txid),
      outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: d }],
      description: 'paid by name',
    });
    await pay(a, c, 100_000);
    await pay(a, c, 100_000);
    const before = await check(a);
    const s = summarize(before);
    expect(before.items.length).toBeGreaterThan(0);
    expect(before.items.every((o) => o.verdict.mark === 'device')).toBe(true);
    expect(before.items.some((o) => why(o) === 'no-path')).toBe(true);
    expect(s.alone.found.sats).toBe(0);
    expect(s.alone.missing.sats).toBe(before.items.reduce((n, o) => n + o.satoshis, 0));
    const b = await restoreFromWords(root, c);
    expect((await held(b)).size).toBe(0);
  }, 120_000);

  test('only ever paid on fixed addresses: all of it is found, and the answer is safe', async () => {
    const c = newChain();
    const root = PrivateKey.fromRandom();
    const a = await openDevice(root, c);
    const deposit = paidBy(c, [{ script: addressScript(a, 0), satoshis: 3_000_000 }]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
    await settle(a, c, swept.txid);
    for (const n of [200_000, 300_000, 400_000]) await pay(a, c, n);
    const before = await check(a);
    const s = summarize(before);
    expect(s.safe).toBe(true);
    expect(s.needsRecoverChange).toBe(true);
    expect(s.alone.found.sats).toBeGreaterThan(2_000_000);
    await compare(c, before, await restoreFromWords(root, c));

    // The same wallet from an imported key has no words to type.
    const s2 = summarize(await check(a, {}, false));
    expect(s2.safe).toBe(false);
    expect(s2.alone.found.sats).toBe(0);
  }, 120_000);

  for (const from of [1, 3, 4, 'the old pay address'] as const)
    test(`new change leading back to ${typeof from === 'number' ? `receive address ${from}` : from} comes back`, async () => {
      const c = newChain();
      const root = PrivateKey.fromRandom();
      const pays = PrivateKey.fromRandom();
      const a = await openDevice(root, c);
      const undo = installLegacySigner(a.wallet, { pay: pays });
      const script = typeof from === 'number' ? addressScript(a, from) : new P2PKH().lock(pays.toAddress()).toHex();
      const deposit = paidBy(c, [{ script, satoshis: 3_000_000 }]);
      const key =
        typeof from === 'number'
          ? { protocolID: ONESAT, keyID: `1sat ${from}`, counterparty: 'self' }
          : { protocolID: [2, 'bwalletx legacy pay'], keyID: 'legacy pay', counterparty: 'self' };
      await file(a, c, deposit, 0, '1sat-deposit', key);
      const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string; error?: string };
      expect(swept.error).toBeUndefined();
      await settle(a, c, swept.txid);
      for (const n of [200_000, 300_000]) await pay(a, c, n);
      const before = await check(a, { pay: pays.toAddress() });
      undo();
      const s = summarize(before);
      expect([...new Set(before.items.map(why))]).toEqual(['change']);
      expect(s.alone.found.sats).toBeGreaterThan(2_000_000);
      await compare(c, before, await restoreFromWords(root, c, pays));
    }, 120_000);

  test('an account’s stamp changes with every coin and payment of it, and with nothing else', async () => {
    const c = newChain();
    const a = await openDevice(PrivateKey.fromRandom(), c);
    const id = a.kd.identityKey;
    const stamp = () => readStamp(a.storage as never, id);
    const facts = async () =>
      (
        await readWordsFacts({
          storage: a.storage as never,
          keyDeriver: a.kd,
          fromWords: true,
          legacy: {},
          restoreRemotes: [],
        })
      ).stamp;
    const seen = [await stamp()];
    const next = async (what: string) => {
      const s = await stamp();
      expect([what, seen.includes(s)]).toEqual([what, false]);
      expect(await stamp()).toBe(s); // reading it changes nothing
      expect(await facts()).toBe(s!); // and the answer carries the same one
      seen.push(s);
    };
    const deposit = paidBy(c, [
      { script: addressScript(a, 0), satoshis: 3_000_000 },
      { script: addressScript(a, 1), satoshis: 1 },
    ]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
    await next('money came in');
    await file(a, c, deposit, 1, 'bsv21', { protocolID: ONESAT, keyID: '1sat 1', counterparty: 'self' });
    await next('a token came in');
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
    await next('a payment began');
    await settle(a, c, swept.txid);
    await next('it finished');
    await pay(a, c, 100_000);
    await next('money went out');
    expect(await readStamp(a.storage as never, new PrivateKey(5).toPublicKey().toString())).toBeUndefined();
  }, 120_000);

  test('paid on a later receive address and moved on: the search never starts there, so it is at risk', async () => {
    const c = newChain();
    const root = PrivateKey.fromRandom();
    const a = await openDevice(root, c);
    const deposit = paidBy(c, [{ script: addressScript(a, 10), satoshis: 3_000_000 }]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 10', counterparty: 'self' });
    expect((await check(a)).items.map(why)).toEqual(['scan']); // while it waits there, a new device sees it
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
    await settle(a, c, swept.txid);
    const before = await check(a);
    expect([...new Set(before.items.map(why))]).toEqual(['no-path']);
    expect((await held(await restoreFromWords(root, c))).size).toBe(0);
  }, 120_000);

  /** Changes one coin's row, as a part-done catch-up, a failed payment or a lost record leaves it. */
  const alter = (d: Device, o: { txid: string; vout: number }, to: (row: Row) => object) =>
    d.storage.runAsStorageProvider(async (sp) => {
      const [t] = await sp.findTransactions({ partial: { txid: o.txid } });
      const [row] = await sp.findOutputs({ partial: { transactionId: t.transactionId, vout: o.vout } });
      await sp.updateOutput(row.outputId, to(row as never) as never);
    });
  type Row = { transactionId: number };
  const statusSet = (d: Device, txid: string, status: string) =>
    d.storage.runAsStorageProvider(async (sp) => {
      const [t] = await sp.findTransactions({ partial: { txid } });
      await sp.updateTransaction(t.transactionId, { status } as never);
      return t.transactionId;
    });

  describe('a coin this device isn’t sure of: shown with its amount, and the answer is never safe', () => {
    const cases: [string, string, (d: Device, other: number) => (row: Row) => object, string?][] = [
      ['hidden, and nothing says what spent it', 'no-spender', () => () => ({ spendable: false, spentBy: undefined })],
      [
        'hidden as spent by its own payment',
        'spender-itself',
        () => (row) => ({ spendable: false, spentBy: row.transactionId }),
      ],
      [
        'taken by a payment that failed',
        'spender-failed',
        (_d, other) => () => ({ spendable: false, spentBy: other }),
        'failed',
      ],
      [
        'taken by a payment this device doesn’t know',
        'spender-unknown',
        () => () => ({ spendable: false, spentBy: 9_999 }),
      ],
      ['a path but no basket', 'no-basket', () => () => ({ spendable: false, spentBy: undefined, basketId: null })],
      [
        'held, and nothing says which key opens it',
        'no-path',
        () => () => ({ derivationPrefix: '', derivationSuffix: '' }),
      ],
    ];
    for (const [what, reason, make, otherStatus] of cases)
      test(
        what,
        async () => {
          const c = newChain();
          const root = PrivateKey.fromRandom();
          const a = await openDevice(root, c);
          const deposit = paidBy(c, [{ script: addressScript(a, 0), satoshis: 3_000_000 }]);
          await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
          const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
          await settle(a, c, swept.txid);
          const sent = await pay(a, c, 200_000);
          const clean = await check(a);
          expect(summarize(clean).safe).toBe(true);
          // The biggest coin of an otherwise safe wallet.
          const coin = clean.items.reduce((x, y) => (y.satoshis > x.satoshis ? y : x));
          const other = await statusSet(a, sent, 'completed');
          await alter(a, coin, make(a, other));
          // Only when the coin isn't in that payment itself.
          if (otherStatus) {
            const ghost = await a.storage.runAsStorageProvider((sp) =>
              sp.insertTransaction({
                created_at: new Date(),
                updated_at: new Date(),
                transactionId: 0,
                userId: 1,
                status: otherStatus,
                reference: `ghost${++salt}`,
                isOutgoing: true,
                satoshis: 0,
                description: 'a payment that failed',
              } as never),
            );
            await alter(a, coin, () => ({ spendable: false, spentBy: ghost }));
          }
          const after = await check(a);
          const s = summarize(after);
          expect(at(after, coin.txid, coin.vout).map((o) => o.verdict)).toEqual([
            { mark: 'unsure', why: reason } as never,
          ]);
          expect(s.safe).toBe(false);
          expect(s.unsure.sats).toBe(coin.satoshis);
          // Nothing went missing from the whole.
          const all = (x: ReturnType<typeof summarize>) => x.alone.found.sats + x.alone.missing.sats + x.unsure.sats;
          expect(all(s)).toBe(all(summarize(clean)));
          await compare(c, after, await restoreFromWords(root, c));
        },
        120_000,
      );
  });

  test('change of a failed payment: unsure, until the coins it would have spent are gone another way', async () => {
    const c = newChain();
    const a = await openDevice(PrivateKey.fromRandom(), c);
    const deposit = paidBy(c, [{ script: addressScript(a, 0), satoshis: 3_000_000 }]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
    await settle(a, c, swept.txid);
    const script = () => new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex();
    const tried = await a.wallet.createAction({
      description: 'never arrives',
      outputs: [{ lockingScript: script(), satoshis: 2_000_000, outputDescription: 'payment' }],
      options: { acceptDelayedBroadcast: false },
    });
    // It failed: its coins are free again, and its own change is hidden with nothing to say why.
    const id = await statusSet(a, tried.txid!, 'failed');
    await a.storage.runAsStorageProvider(async (sp) => {
      for (const o of await sp.findOutputs({ partial: {} })) {
        if (o.transactionId === id) await sp.updateOutput(o.outputId, { spendable: false });
        if (o.spentBy === id) await sp.updateOutput(o.outputId, { spendable: true, spentBy: undefined });
      }
    });
    const before = await check(a);
    expect(before.items.some((o) => o.txid === tried.txid && o.verdict.mark === 'unsure')).toBe(true);
    expect(summarize(before).safe).toBe(false);
    // Another payment takes the same coins and is in a block: the failed one can never be.
    await pay(a, c, 2_500_000);
    const sources = (blocks: number): DeepDeps => ({
      fetch: async (url) => ({
        ok: true,
        status: 200,
        json: async () => ({ txid: url.split('/').pop(), confirmations: blocks }),
      }),
      tracker: { currentHeight: async () => HEIGHT + 1000, isValidRootForHeight: async () => true },
    });
    // Nobody to ask, or a newest block that could still be replaced: not proof yet.
    for (const deep of [undefined, sources(1)]) {
      const still = summarize(await check(a, {}, true, deep));
      expect([still.safe, still.unsure.coins > 0]).toEqual([false, true]);
    }
    const after = await check(a, {}, true, sources(2));
    expect(at(after, tried.txid!)).toEqual([]);
    expect(summarize(after).safe).toBe(true);
  }, 120_000);

  test('what is not in the list of coins: a restore from the words doesn’t bring it back', async () => {
    const c = newChain();
    const root = PrivateKey.fromRandom();
    const a = await openDevice(root, c);
    const to = (pub: string) => new P2PKH().lock(PublicKey.fromString(pub).toAddress()).toHex();
    const own = (protocolID: WalletProtocol, keyID: string) =>
      a.wallet.getPublicKey({ protocolID, keyID, counterparty: 'self' }).then((r) => r.publicKey);
    const session = await deriveSessionKey(a.wallet, 'session-1');
    const [vest, tokenLock, reserve, listing] = await Promise.all([
      own(ONESAT, 'vest'),
      own(ONESAT, 'token-lock'),
      own([2, 'bwx escrow'], 'made-up escrow:reserve'),
      own(ONESAT, cancelKeyID(`${'cd'.repeat(32)}_0`)),
    ]);
    const lockTo = (pub: string) => Lock.lock(PublicKey.fromString(pub).toAddress(), HEIGHT + 9_000).toHex();
    const there = paidBy(c, [
      { script: to(session.toPublicKey().toString()), satoshis: 40_000 },
      { script: lockTo(vest), satoshis: 50_000 },
      { script: lockTo(tokenLock), satoshis: 60_000 },
      { script: to(reserve), satoshis: 70_000 },
      { script: to(listing), satoshis: 80_000 },
    ]);
    // The wallet's own list knows nothing of them either: that is why the device's notes are read as well.
    expect((await check(a)).items).toEqual([]);
    const back = await held(await restoreFromWords(root, c));
    for (const [v] of outs(c, there).entries()) expect(back.has(`${there}.${v}`)).toBe(false);
  }, 120_000);

  test('money this wallet put under shared keys is counted until a payment here opens it', async () => {
    const c = newChain();
    const a = await openDevice(PrivateKey.fromRandom(), c);
    const deposit = paidBy(c, [{ script: addressScript(a, 0), satoshis: 3_000_000 }]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
    await settle(a, c, swept.txid);
    const facts = () =>
      readWordsFacts({
        storage: a.storage as never,
        keyDeriver: a.kd,
        fromWords: true,
        legacy: {},
        restoreRemotes: [],
      });
    expect((await facts()).sharedKeys).toBe(0);
    const pub = () => PrivateKey.fromRandom().toPublicKey().toString();
    const escrow = `52${[pub(), pub()].map((k) => `21${k}`).join('')}52ae`; // 2 of 2
    const r = await a.wallet.createAction({
      description: 'a shared deal',
      outputs: [{ lockingScript: escrow, satoshis: 50_000, outputDescription: 'escrow' }],
      options: { acceptDelayedBroadcast: false },
    });
    await settle(a, c, r.txid!);
    expect((await facts()).sharedKeys).toBe(1);
    // Somebody else's payment with such a script, arriving here, is not this wallet's deal.
    const theirs = paidBy(c, [
      { script: escrow, satoshis: 9_000 },
      { script: addressScript(a, 1), satoshis: 20_000 },
    ]);
    await file(a, c, theirs, 1, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 1', counterparty: 'self' });
    expect((await facts()).sharedKeys).toBe(1);
  }, 120_000);

  test('a payment not in a block yet is never promised', async () => {
    const c = newChain();
    const a = await openDevice(PrivateKey.fromRandom(), c);
    const deposit = paidBy(c, [{ script: addressScript(a, 0), satoshis: 3_000_000 }]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
    await sweepDeposit.execute(a.ctx, {}); // sent, not mined
    const before = await check(a);
    expect(before.unfinished).toBe(1);
    expect(before.items.length).toBeGreaterThan(0);
    expect(before.items.every((o) => why(o) === 'not-mined')).toBe(true);
    expect(summarize(before).safe).toBe(false);
  }, 120_000);
});

describe('the search after a restore runs by itself', () => {
  /** A wallet paid on a fixed address, whose money is now all change, eight payments deep. */
  const spent = async () => {
    const c = newChain();
    const root = PrivateKey.fromRandom();
    const a = await openDevice(root, c);
    const deposit = paidBy(c, [{ script: addressScript(a, 0), satoshis: 3_000_000 }]);
    await file(a, c, deposit, 0, '1sat-deposit', { protocolID: ONESAT, keyID: '1sat 0', counterparty: 'self' });
    const swept = (await sweepDeposit.execute(a.ctx, {})) as { txid: string };
    await settle(a, c, swept.txid);
    for (let i = 1; i < 8; i++) await pay(a, c, 50_000 + i);
    const before = await coins(a);
    expect(before.length).toBeGreaterThan(10);
    return { c, root, before };
  };
  const coins = async (d: Device) => {
    const rows = (await d.storage.runAsStorageProvider((sp) => sp.findOutputs({ partial: {} }))).filter(
      (o) => o.spendable && o.basketId, // not what it paid to others
    );
    return rows.map((o) => `${o.txid}.${o.vout} ${o.satoshis}`).sort(); // a list, so a coin counted twice shows
  };

  test('before it the money is not there; after it every coin is, once', async () => {
    const { c, root, before } = await spent();
    const b = await restoreFromWords(root, c, undefined, { search: false });
    expect(await coins(b)).toEqual([]);
    const s = newSearch(root, c);
    expect(await s.open(b)).toBe('done');
    expect(await coins(b)).toEqual(before);
    expect(s.kept.search!.addedSats).toBe(before.reduce((n, l) => n + Number(l.split(' ')[1]), 0));
    const lookups = s.net.lookups;
    expect(await s.open(b)).toBe('nothing'); // it is over: later openings ask nobody anything
    expect(s.net.lookups).toBe(lookups);
  }, 120_000);

  test('cut off at any point, and begun again at the next opening: the same coins', async () => {
    const { c, root, before } = await spent();
    for (let after = 1; after < 30; after += 3) {
      const b = await restoreFromWords(root, c, undefined, { search: false });
      const s = newSearch(root, c);
      let left = after;
      s.net.onLookup = () => void left--;
      const first = await s.open(b, () => left > 0);
      if (first !== 'done') expect(s.kept.search!.state).toBe('looking');
      s.net.onLookup = () => undefined;
      expect(['done', 'nothing']).toContain(await s.open(b));
      expect({ after, coins: await coins(b) }).toEqual({ after, coins: before });
    }
  }, 300_000);

  test('runs too short to finish go on from where the last one stopped', async () => {
    const { c, root, before } = await spent();
    const b = await restoreFromWords(root, c, undefined, { search: false });
    const s = newSearch(root, c, { runMs: 5_000 }); // four lookups a run
    expect(await s.open(b)).toBe('done');
    expect(s.kept.scan!.runs).toBeGreaterThan(2);
    expect(await coins(b)).toEqual(before);
  }, 120_000);

  test('no network for several openings: it says so, never that it is done, and finds it all once there is one', async () => {
    const { c, root, before } = await spent();
    const b = await restoreFromWords(root, c, undefined, { search: false });
    const s = newSearch(root, c);
    s.net.up = false;
    for (let i = 1; i <= 5; i++) {
      expect(await s.open(b)).toBe('again');
      expect(s.kept.search!.tries).toBe(i);
      expect(await s.open(b)).toBe('later'); // not again at once
      s.at.now += 25 * 3600_000;
    }
    expect(await coins(b)).toEqual([]);
    s.net.up = true;
    expect(await s.open(b)).toBe('done');
    expect(await coins(b)).toEqual(before);
  }, 120_000);

  test('the network goes half-way: nothing false is kept, and the next time finishes it', async () => {
    const { c, root, before } = await spent();
    for (let after = 2; after < 24; after += 5) {
      const b = await restoreFromWords(root, c, undefined, { search: false });
      const s = newSearch(root, c);
      let left = after;
      s.net.onLookup = () => void (s.net.up = --left > 0);
      const first = await s.open(b);
      s.net.onLookup = () => undefined;
      s.net.up = true;
      s.at.now += 25 * 3600_000;
      if (first !== 'done') expect(await s.open(b)).toBe('done');
      expect({ after, coins: await coins(b) }).toEqual({ after, coins: before });
    }
  }, 300_000);

  test('another account is opened while it runs: nothing more is added, and it goes on when this one is back', async () => {
    const { c, root, before } = await spent();
    const b = await restoreFromWords(root, c, undefined, { search: false });
    const s = newSearch(root, c);
    let here = true;
    s.net.onLookup = () => void (here = s.net.lookups < 6);
    expect(await s.open(b, () => here)).toBe('later');
    const then = await coins(b);
    const asked = s.net.lookups;
    expect(asked).toBeLessThan(10); // it stops there, not at the end of the walk
    expect(await s.open(b, () => false)).toBe('later');
    expect(s.net.lookups).toBe(asked);
    expect(await coins(b)).toEqual(then);
    s.net.onLookup = () => undefined;
    expect(await s.open(b)).toBe('done');
    expect(await coins(b)).toEqual(before);
  }, 120_000);

  test('on two devices at once: each has the same coins, each once', async () => {
    const { c, root, before } = await spent();
    const [x, y] = [
      await restoreFromWords(root, c, undefined, { search: false }),
      await restoreFromWords(root, c, undefined, { search: false }),
    ];
    // recoverSeedChange joins two runs of one account in one process, so they take turns here, a run each.
    const [sx, sy] = [newSearch(root, c, { runMs: 8_000 }), newSearch(root, c)];
    expect(await sx.open(x)).toBe('done');
    expect(await sy.open(y)).toBe('done');
    expect(await coins(x)).toEqual(before);
    expect(await coins(y)).toEqual(before);
  }, 120_000);

  test('two devices that share one backup: after both have saved, each coin is in it once, and the next device agrees', async () => {
    const { c, root, before } = await spent();
    const backup = await openBackup(c);
    for (let i = 0; i < 2; i++) {
      const d = await restoreFromWords(root, c, undefined, { search: false });
      await d.storage.addWalletStorageProvider(backup);
      await d.storage.setActive(d.store.getSettings().storageIdentityKey); // this device's records stay the ones in use
      expect(await newSearch(root, c).open(d)).toBe('done');
      await d.storage.updateBackups();
      await d.storage.updateBackups(); // saved again: nothing is added twice
      expect(await coins(d)).toEqual(before);
    }
    const rows = (await backup.findOutputs({ partial: {} })).filter((o) => o.spendable && o.basketId);
    expect(rows.map((o) => `${o.txid}.${o.vout} ${o.satoshis}`).sort()).toEqual(before);
  }, 120_000);

  describe('what it must never call finished', () => {
    /** storage.local of one browser, which outlives the wallet's own records. */
    const withBrowser = async (run: (kept: Record<string, unknown>) => Promise<void>) => {
      const g = globalThis as { chrome?: unknown };
      const was = g.chrome;
      const kept: Record<string, unknown> = {};
      g.chrome = {
        storage: {
          local: {
            get: async (k: string) => (k in kept ? { [k]: structuredClone(kept[k]) } : {}),
            set: async (x: object) => void Object.assign(kept, structuredClone(x)),
            remove: async (k: string) => void delete kept[k],
          },
        },
      };
      try {
        await run(kept);
      } finally {
        g.chrome = was;
      }
    };
    /** Paid by name only, so nothing of it was ever on an address the words make; then three payments. */
    const byName = async (paid: (a: Device, c: Chain) => Promise<void> = async () => undefined) => {
      const c = newChain();
      const root = PrivateKey.fromRandom();
      const a = await openDevice(root, c);
      const d = {
        derivationPrefix: Utils.toBase64([7, 7]),
        derivationSuffix: Utils.toBase64([8]),
        senderIdentityKey: new PrivateKey(1).toPublicKey().toString(),
      };
      const txid = paidBy(c, [{ script: brc29Script(a.kd, d), satoshis: 3_000_000 }]);
      await a.wallet.internalizeAction({
        tx: beefOf(c, txid).toBinaryAtomic(txid),
        outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: d }],
        description: 'paid by name',
      });
      await paid(a, c);
      for (const n of [50_000, 60_000, 70_000]) await pay(a, c, n);
      const before = await coins(a);
      expect(before.length).toBeGreaterThan(5);
      return { c, root, a, before };
    };
    for (const how of ['cut off', 'cut off with some of it dealt with', 'finished'] as const)
      test(`paid by name, and an earlier search here was ${how}: its coins are where the new one starts`, async () => {
        await withBrowser(async (kept) => {
          const { c, root, a, before } = await byName();
          // Short runs: what one has found is dealt with at its end.
          const s = newSearch(root, c, { stored: true, runMs: how.includes('some') ? 14_000 : undefined });
          const some = () => JSON.stringify(kept).includes('"state":"already"');
          await wantChangeSearch(a.kd.identityKey, 1);
          let left = how === 'cut off' ? 12 : Infinity;
          s.net.onLookup = () => void left--;
          await s.open(a, () => left > 0 && !(how.includes('some') && some()));
          expect(some()).toBe(how.includes('some')); // or it ended, and only the ids are kept
          s.net.onLookup = () => undefined;
          // The records are gone, and the same words are typed in the same browser.
          const b = await restoreFromWords(root, c, undefined, { search: false });
          await wantChangeSearch(b.kd.identityKey, 2);
          expect(await s.open(b)).toBe('done');
          expect(await coins(b)).toEqual(before);
        });
      }, 120_000);

    test('the backup doesn’t answer, and only it knows where the money is: not done, and all of it once it does', async () => {
      // The backup has the payment that came in; the three made since never reached it.
      let backup!: Awaited<ReturnType<typeof openBackup>>;
      const { c, root, before } = await byName(async (a, chain) => {
        backup = await openBackup(chain);
        await a.storage.addWalletStorageProvider(backup);
        await a.storage.setActive(a.store.getSettings().storageIdentityKey);
        await a.storage.updateBackups();
      });
      // A new device that has the backup connected and hasn't copied it yet.
      const b = await restoreFromWords(root, c, undefined, { search: false });
      const connected = {
        storage: Object.assign(Object.create(backup) as typeof backup, {}),
        user: (await backup.findUsers({ partial: { identityKey: b.kd.identityKey } }))[0],
      };
      (b.storage as unknown as { _stores: object[] })._stores.push(connected);
      connected.storage.findOutputsAuth = async () => Promise.reject(new Error('503'));
      const s = newSearch(root, c, { backupsConfigured: 1 });
      expect(await s.open(b)).toBe('again');
      expect(await coins(b)).toEqual([]);
      connected.storage.findOutputsAuth = backup.findOutputsAuth.bind(backup);
      s.at.now += 25 * 3600_000;
      expect(await s.open(b)).toBe('done');
      expect(await coins(b)).toEqual(before);
    }, 120_000);

    test('a backup that isn’t connected at all counts as not read', async () => {
      const { c, root } = await spent();
      const b = await restoreFromWords(root, c, undefined, { search: false });
      const s = newSearch(root, c, { backupsConfigured: 1 });
      expect(await s.open(b)).toBe('again');
    }, 120_000);
  });

  // A payment that starts while the wallet's own push is going still waits for that push (pushView.ts): not this rule's.
  test('while somebody pays it neither begins nor adds a coin, and it starts no push of its own for a payment to wait on', async () => {
    const { c, root } = await spent();
    const backup = await openBackup(c);
    const b = await restoreFromWords(root, c, undefined, { search: false });
    await b.storage.addWalletStorageProvider(backup);
    await b.storage.setActive(b.store.getSettings().storageIdentityKey);
    const real = backup.processSyncChunk.bind(backup);
    let slow = 0;
    backup.processSyncChunk = async (...x) => {
      slow++;
      await new Promise((res) => setTimeout(res, 1_500)); // a page to a slow backup
      return real(...x);
    };
    let asked = 0;
    let paying = true;
    let waited = 0;
    const idle = async () => {
      if (paying) waited++;
      while (paying) await new Promise((res) => setTimeout(res, 5));
    };
    const s = newSearch(root, c, { saveSoon: () => void asked++, idle });
    const searching = s.open(b);
    await new Promise((res) => setTimeout(res, 50));
    expect(s.net.lookups).toBe(0); // somebody is paying: it hasn't begun
    paying = false;
    await searching;
    const t0 = Date.now();
    await b.wallet.createAction({
      description: 'pay someone',
      outputs: [{ lockingScript: '51', satoshis: 1000, outputDescription: 'payment' }],
      options: { acceptDelayedBroadcast: false, noSend: true },
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect({ asked, slow, waited }).toEqual({ asked: 1, slow: 0, waited: 1 });
  }, 120_000);

  test('a payment of it waits for a block: not done until that is in one', async () => {
    const { c, root } = await spent();
    const a = await restoreFromWords(root, c);
    const r = await a.wallet.createAction({
      description: 'pay someone',
      outputs: [{ lockingScript: '51', satoshis: 1000, outputDescription: 'payment' }],
      options: { acceptDelayedBroadcast: false },
    });
    mine(c, await rawOf(a, r.txid!), false);
    const b = await restoreFromWords(root, c, undefined, { search: false });
    const s = newSearch(root, c);
    expect(await s.open(b)).toBe('again');
    c.mined.set(r.txid!, HEIGHT + c.mined.size);
    s.at.now += 25 * 3600_000;
    expect(await s.open(b)).toBe('done');
    expect((await coins(b)).some((l) => l.startsWith(r.txid!))).toBe(true);
  }, 120_000);
});
