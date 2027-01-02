/**
 * Two devices on ONE seed, one shared backup, one fake chain: the harness behind src/incident/twoDeviceSim.test.ts.
 *
 * REAL (the app's own code, unchanged):
 *  - the wallet-toolbox: StorageIdb (fake-indexeddb), WalletStorageManager, Wallet, createAction / signAction /
 *    internalizeAction / abortAction / listNoSendActions, the toolbox's sync (syncFromReader / syncToWriter / chunks);
 *  - legacy action batches (services/actionBatchMode.ts), so a noSend payment is written to storage when it is signed;
 *  - device sync as initWallet wires it: createDeviceSync (services/deviceSync.ts) with the pull initWallet runs
 *    (pullThenAdmitSoon, requestFullPass, requestTailPass, withFullPassMode 'slice', withDeadlines, syncFromReader,
 *    then pullIntegrity's afterPull on builds that have it, loaded by URL: postPullStep) and the push (makeBackupPush / pushView); the inbound guard (installInboundSyncGuard, registerInboundVerifier)
 *    with the production verifier shape (walletOwnership, walletRecords, eitherChainSource over wocChainLookups +
 *    oneSatChainLookups); admission (admitPending);
 *  - the push before a broadcast (services/changeWriteAhead.ts watchStorage + onBroadcast, wired as initWallet wires it:
 *    the device sync's in-flight records, pushNow as its urgent retry, its push clearing the marks), on builds that
 *    have it (loaded by URL: writeAheadModule);
 *  - autoCoinResync (runAutoResyncIfDue → autoResyncCoins) with background.ts's deps (readAutoResyncCoins, the same
 *    markSpent/markUnspent writes, txo.getSpends, a copy of its private wocSpendStatus over the fake fetch);
 *  - the Store's release (settleStorePayments → releaseNeverSent, memoryOutbox, signStorePayment) behind the
 *    background's abort guard (abortTargetKnownOnChain + knownOnChain over chainLookups);
 *  - unsentExpiry (expireOnce) with initWallet's deps: the app's own wiring (services/unsentExpiryWiring.ts
 *    makeExpiryDeps: conflict check, detach/re-mark on the device's store, storage gate, Store kind) where the build
 *    has it, else a copy of the older inline deps (listNoSendActions, abortAction, sendWith, expiryLookups, wocSpent,
 *    wocHeight);
 *  - the toolbox Monitor's proof tasks (TaskCheckForProofs, TaskCheckNoSends), send task (TaskSendWaiting) and
 *    abandoned-payment sweep (TaskFailAbandoned), on demand only (prove(), sendWaiting(), failAbandoned());
 *  - the stuck-send release (services/stuckSends.ts releaseStuckSends with initWallet's stuckDeps: releaseStuck());
 *  - a device's database deleted and restored from the backup (wipe(): the extension's Remove + reload);
 *  - the balance the wallet shows (depositBalance.balanceSplit over wallet.balance()).
 * FAKED:
 *  - the chain and every network source (chain.ts), with per-source 404/429/500/timeout faults;
 *  - wallet.1sat.app: a StorageIdb (merges unchecked, as a StorageClient would) whose sync calls can fail; a device
 *    can be put offline (its pulls and pushes fail);
 *  - time: Date.now() is moved while a World is open (settle() jumps it 25 h after its first round and 10 min after
 *    the others, between calls, never during one), so deadlines, back-offs and the daily / 6-hourly pull passes come
 *    due as they would; `new Date()` (the toolbox's row times) is the real clock; retry delays are zero; the
 *    15-minute pull overlap can be scaled to milliseconds (scaleOverlap) to play late pushes;
 *  - the receive path: a paymail (BRC-29 'wallet payment') internalize, not the address sync; tokens are taken in
 *    as a 'bsv21' basket insertion with a plaintext key record (the address sync writes it through the permissions
 *    manager, encrypted), not by the 1Sat indexer pipeline;
 *  - not run: the Monitor's schedule, the receive guard and receive watcher, coinPreflight (only inside a send),
 *    keepDeviceStoreActive heals, the address sync and deposit sweep, Find missing coins (a manual tool).
 * Both devices share one process clock (no clock skew between devices).
 * Test support only.
 */
import { endLocalCancels } from '../../services/localCancel';
import { Beef, KeyDeriver, P2PKH, PrivateKey, Transaction, Utils, type WalletProtocol } from '@bsv/sdk';
import { Monitor, StorageIdb, StorageProvider, Wallet, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import { BSV21 } from '@1sat/templates';
import { DEPOSIT_BASKET } from '@1sat/types';
import { forceLegacyActionBatch } from '../../services/actionBatchMode';
import * as IS from '../../services/inboundSync';
import { buriedLookup, neverGoes } from '../../services/neverGoes';
import { _servers, planClock } from '../../services/plansOnPage';
import { createDeviceSync, pullThenAdmitSoon, type DeviceSync } from '../../services/deviceSync';
import {
  _setPullOverlap,
  requestFullPass,
  requestTailPass,
  withDeadlines,
  withFullPassMode,
} from '../../services/fullPass';
import { createInFlight, makeBackupPush, type InFlight } from '../../services/pushView';
import { eitherChainSource, oneSatChainLookups } from '../../services/chainSources';
import { wocChainLookups } from '../../services/seedChange';
import { askAboutUnsure, coinCheckProgress, coinCheckState } from '../../services/balanceCheck';
import { balanceSplit } from '../../services/depositBalance';
import { sameCoin } from '../../services/sameCoin';
import {
  emptyState,
  expireOnce,
  wocHeight,
  wocSpent,
  type ExpiryReport,
  type ExpiryState,
  type NoSendAction,
} from '../../services/unsentExpiry';
import {
  chainHasSeen,
  chainLookups,
  expiryLookups,
  knownToAny,
  releaseLookups,
  wocLookup,
} from '../../services/unsentGuard';
import { noteHeldBack, notePosted } from '../../services/repeatGuard';
import { abortTargetKnownOnChain, knownOnChain } from '../../services/recoverFailed';
import {
  listQueuedSends,
  cancelQueued,
  releaseStuckSends,
  sendHeld,
  type QueueStore,
  type UnsentDeps,
} from '../../services/stuckSends';
import { createReleaseMarks, markReleases, watchSigned, type ReleaseMarks } from '../../services/releaseMarks';
import { guardPostBeef, heldLocally, knownByServices, sentElsewhere } from '../../services/beefAncestors';
import { guardReclaimActivation, reclaimLockFor, reclaimVerdict } from '../../services/reclaimGuard';
import {
  AUTO_RESYNC_GAP_MS,
  AUTO_RESYNC_KEY,
  OWN_PENDING_STATUSES,
  readAutoResyncCoins,
  recordAutoCleared,
  runAutoResyncIfDue,
  type AutoResyncReader,
  type AutoResyncReport,
  type AutoResyncState,
  type WocAnswer,
} from '../../services/autoCoinResync';
import { memoryOutbox, signStorePayment, type Outbox, type OutboxEntry } from '../../mobile/themeOrder/storePay';
import { FakeChain, op, rng, type Rng, type Source } from './chain';

export const TOKEN_BASKET = 'bsv21';
const BRC29: WalletProtocol = [2, '3241645161d8'];
/** Token keys: the wallet's BRC-29 protocol with a key id of their own (any protocol the record names works). */
const TOKEN_PROTOCOL: WalletProtocol = BRC29;
const COUNTED_STATUSES = new Set(['completed', 'unproven', 'nosend', 'sending', 'unprocessed', 'unsigned']);
const noSleep = async () => undefined;

type OutRow = {
  outputId: number;
  transactionId: number;
  basketId?: number | null;
  txid?: string | null;
  vout: number;
  satoshis: number;
  spendable: boolean;
  spentBy?: number | null;
  change?: boolean;
};
type TxRow = { transactionId: number; txid?: string | null; status: string };

export type Device = {
  name: string;
  s: StorageIdb;
  sm: WalletStorageManager;
  wallet: Wallet;
  sik: string;
  sync: DeviceSync;
  verifier: IS.InboundVerifier;
  outbox: Outbox;
  expiry: { state: ExpiryState | null; reports: ExpiryReport[] };
  /** The "Store payments made here" record unsentExpiry reads (storeHeard.ts; chrome.storage.local in the app). */
  created: Record<string, { quoteId: string; at: number }>;
  posted: string[];
  /** Store opens (settleStorePayments) and their reports. */
  storeReports: unknown[];
  /** Results of every device-sync run. */
  syncs: { ok: boolean; error?: string }[];
  /** The last pull asked for another soon (initWallet's onMore): its turn ended, or it left payments to look at. */
  more?: boolean;
  /** autoCoinResync's persisted state (chrome.storage.local in the app) and its reports. */
  resync: { kv: Record<string, unknown>; reports: AutoResyncReport[] };
  svc: unknown;
  /** The toolbox's Monitor for this store (only its proof task is run, by prove()). */
  monitor: Monitor;
  /** The push before a broadcast (services/changeWriteAhead.ts), on builds that have it. */
  writeAhead?: WriteAheadLike;
  /** This device's release / arm marks (services/releaseMarks.ts; chrome.storage.local in the app, lost on a wipe). */
  marks: ReleaseMarks;
};

let dbn = 0;
/** The wallet's own originator in the sim (initWallet's ADMIN_ORIGINATOR); a call with none is the wallet's too. */
export const SIM_ADMIN = 'admin.sim';
/** The real clock, captured before any World moves Date.now. */
const realNow = Date.now.bind(Date);
let uninstallGuard: (() => void) | undefined;
/** Take the inbound guard off StorageIdb again (call once the test file is done: bun runs every file in one process). */
export function teardownSim() {
  uninstallGuard?.();
  uninstallGuard = undefined;
  Date.now = realNow;
  _setPullOverlap();
}

export type WorldOptions = {
  seed?: number;
  log?: boolean;
  /** The push before a broadcast's deadline (changeWriteAhead budgetMs; the app's is WRITE_AHEAD_MS, 8 s). */
  writeAheadBudgetMs?: number;
  /** The least time left to start the push's first data page (pushView FIRST_PAGE_MIN_MS, 2 s in the app). */
  writeAheadFirstPageMinMs?: number;
};

export class World {
  readonly chain = new FakeChain();
  readonly rand: Rng;
  readonly root: PrivateKey;
  readonly kd: KeyDeriver;
  readonly identityKey: string;
  backup!: StorageIdb;
  devices: Device[] = [];
  /** How far Date.now() runs ahead of the real clock while this World is open (settle() moves it). */
  offsetMs = 0;
  /** Move Date.now() forward (between calls only). */
  advance(ms: number) {
    this.offsetMs += ms;
  }
  readonly logs: string[] = [];
  readonly steps: string[] = [];
  /** The next device-sync pull from the backup is cut between its transaction rows and its output rows. */
  interruptPull?: { stage: 'cut' | 'fail'; cut?: { transactions: number; outputs: number } };
  lastCut?: { transactions: number; outputs: number };
  /** Devices with no network to the backup (their pulls and pushes fail). */
  readonly offline = new Set<string>();
  /**
   * A slow backup: each push page it is sent (processSyncChunk) waits the next delay in this list (ms) before it is
   * merged, and is merged even when the device gave up waiting (as a real backup would). Empty: no delay.
   */
  readonly backupPageDelays: number[] = [];
  /** Push pages the backup has merged, in order (their row counts). */
  readonly backupPages: number[] = [];
  /** Push pages the backup is still waiting on or merging. */
  private backupMerging = new Set<Promise<unknown>>();
  readonly writeAheadBudgetMs?: number;
  readonly writeAheadFirstPageMinMs?: number;
  private storeKey: PrivateKey;
  /** The wallet's `owns`, made once as initWallet makes it (its key cache then lasts, and the keys aren't redone). */
  private readonly owns: ReturnType<typeof IS.walletOwnership>;
  private n = 0;
  private offs: (() => void)[] = [];

  constructor(o: WorldOptions = {}) {
    this.rand = rng(o.seed ?? 1);
    this.root = new PrivateKey(this.rand.bytes(32));
    this.kd = new KeyDeriver(this.root);
    this.identityKey = this.kd.identityKey;
    this.owns = IS.walletOwnership(this.root);
    this.storeKey = new PrivateKey(this.rand.bytes(32));
    this.chain.external.add(new P2PKH().lock(this.storeKey.toAddress()).toHex());
    this.writeAheadBudgetMs = o.writeAheadBudgetMs;
    this.writeAheadFirstPageMinMs = o.writeAheadFirstPageMinMs;
    if (o.log) this.log = (...a: unknown[]) => console.log('[sim]', ...a);
  }
  log: (...a: unknown[]) => void = (...a: unknown[]) =>
    void this.logs.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));

  get A() {
    return this.devices[0];
  }
  get B() {
    return this.devices[1];
  }

  /** The backup, the phone (A) and the extension (B), both with their own store active. */
  static async open(o: WorldOptions = {}): Promise<World> {
    const w = new World(o);
    Date.now = () => realNow() + w.offsetMs;
    planClock.running = () => performance.now() + w.offsetMs;
    uninstallGuard ??= IS.installInboundSyncGuard(StorageIdb);
    w.backup = await w.store(`sim-backup-${++dbn}`);
    w.wireBackupFaults();
    _servers.add(w.backup);
    IS._mergeUnchecked(w.backup); // wallet.1sat.app: in the app a StorageClient, never a guarded device store
    w.slowBackupPages();
    w.devices.push(await w.device('phone'));
    w.devices.push(await w.device('extension'));
    return w;
  }

  async close() {
    Date.now = realNow;
    planClock.running = () => performance.now();
    _setPullOverlap();
    for (const off of this.offs) off();
    for (const d of this.devices) d.writeAhead?.stop();
    for (const d of this.devices) await d.wallet.destroy().catch(() => undefined);
  }

  private async store(name: string) {
    const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
    (s as unknown as { dbName: string }).dbName = name;
    await s.migrate(name, `sik-${name}`);
    await s.makeAvailable();
    s.setServices(this.chain.services() as never);
    return s;
  }

  /** Push pages wait backupPageDelays (a slow backup), then merge whether or not the device is still waiting. */
  private slowBackupPages() {
    const b = this.backup as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const merge = b.processSyncChunk.bind(this.backup);
    b.processSyncChunk = (args: unknown, chunk: unknown) => {
      const ms = this.backupPageDelays.shift() ?? 0;
      const page = (async () => {
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        const r = await merge(args, chunk);
        this.backupPages.push(
          Object.values((chunk ?? {}) as Record<string, unknown>).reduce<number>(
            (n, v) => n + (Array.isArray(v) ? v.length : 0),
            0,
          ),
        );
        return r;
      })();
      this.backupMerging.add(page);
      void page.then(
        () => this.backupMerging.delete(page),
        () => this.backupMerging.delete(page),
      );
      return page;
    };
  }

  /** Wait until the backup has merged every push page it was sent, including ones the device gave up waiting for. */
  async backupMerged() {
    while (this.backupMerging.size) await Promise.allSettled([...this.backupMerging]);
  }

  /** The backup's row for a coin (`txid.vout`): spendable, and what spent it. */
  async backupCoin(outpoint: string) {
    const [txid, vout] = outpoint.split('.');
    const [t] = await this.backup.findTransactions({ partial: { txid }, noRawTx: true });
    if (!t) return undefined;
    const [o] = await this.backup.findOutputs({
      partial: { transactionId: t.transactionId, vout: Number(vout) },
      noScript: true,
    });
    return o ? { spendable: !!o.spendable, spentBy: o.spentBy ?? undefined } : undefined;
  }

  /** wallet.1sat.app's sync calls can fail ('backup' faults), and a pull can be cut between pages. */
  private wireBackupFaults() {
    const b = this.backup as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const proto = StorageIdb.prototype as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const read = (args: unknown) => proto.getSyncChunk.call(this.backup, args);
    b.getSyncChunk = async (args: unknown) => {
      await this.chain.gate('backup');
      const cut = this.interruptPull;
      if (cut?.stage === 'fail') {
        this.interruptPull = undefined;
        throw new Error('network: the connection to the backup dropped mid-pull');
      }
      if (cut?.stage === 'cut') {
        const probe = (await read(args)) as Record<string, unknown[] | undefined>;
        const before = ['provenTxs', 'outputBaskets', 'outputTags', 'txLabels', 'transactions'].reduce(
          // Not the rows pushParents adds (the epoch as their time): this store's reader is patched as a device's is.
          (n, k) =>
            n + (probe[k]?.filter((r) => +new Date((r as { updated_at?: Date }).updated_at ?? 1) !== 0).length ?? 0),
          0,
        );
        if (probe.transactions?.length && probe.outputs?.length) {
          // The same page, ending after its transaction rows: the next page (the outputs) never arrives.
          const page = (await read({ ...(args as object), maxItems: before })) as Record<string, unknown[] | undefined>;
          cut.stage = 'fail';
          this.lastCut = { transactions: page.transactions?.length ?? 0, outputs: page.outputs?.length ?? 0 };
          return page;
        }
        return probe;
      }
      return read(args);
    };
    // Pushes reach the backup through makeAvailable first (syncToWriter); processSyncChunk is left as
    // _mergeUnchecked set it (the toolbox's own merge: the guard's reader treats such a store as wallet.1sat.app).
    b.makeAvailable = async (...a: unknown[]) => {
      await this.chain.gate('backup');
      return proto.makeAvailable.apply(this.backup, a);
    };
  }

  private async device(name: string): Promise<Device> {
    const posted: string[] = [];
    const svc = this.chain.services(posted);
    const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
    const dbName = `sim-${name}-${++dbn}`;
    (s as unknown as { dbName: string }).dbName = dbName;
    await s.migrate(dbName, `sik-${dbName}`);
    await s.makeAvailable();
    s.setServices(svc as never);
    const sm = new WalletStorageManager(this.identityKey, s, [this.backup]);
    await sm.makeAvailable();
    const sik = s.getSettings().storageIdentityKey;
    await sm.setActive(sik);
    sm.setServices(svc as never);
    const wallet = new Wallet({ chain: 'main', keyDeriver: this.kd, storage: sm, services: svc } as never);
    if (!forceLegacyActionBatch(wallet)) throw new Error('legacy action batches not set');

    const monitor = new Monitor({
      chain: 'main',
      services: svc as never,
      storage: sm,
      chaintracks: { isValidRootForHeight: async () => true, currentHeight: async () => this.chain.height } as never,
      msecsWaitPerMerkleProofServiceReq: 0,
      taskRunWaitMsecs: 0,
      abandonedMsecs: 300_000,
      unprovenAttemptsLimitTest: 10,
      unprovenAttemptsLimitMain: 144,
      maxRebroadcastAttempts: 0,
    } as never);
    monitor.addDefaultTasks();
    // initWallet's broadcast stack (task 54 review, rounds 3 and 4): the wallet's own actions make this device's
    // records (held, released, who made what); every post keeps only the named transactions and their ancestors and
    // refuses one carrying a payment held here without a release, or a reclaim that isn't structurally the wallet's
    // own; the toolbox activates a reclaim only when that same check passes.
    const marks = createReleaseMarks();
    markReleases(wallet, marks, { admin: SIM_ADMIN });
    if (!watchSigned(sm, marks)) throw new Error('storage processAction not watched');
    const lockFor = reclaimLockFor(wallet as never);
    if (
      !guardPostBeef(svc, {
        released: (txid) => marks.released(txid),
        known: async (txid) => {
          const k = await knownByServices(svc as never, txid);
          if (k) await marks.markSeen(txid);
          return k;
        },
        held: heldLocally(marks, () => s as never),
        sentElsewhere: sentElsewhere(
          marks,
          () => s as never,
          (txid) => chainHasSeen(txid, [wocLookup(this.chain.fetch)]),
        ),
        onHeldBack: noteHeldBack,
        onPosted: notePosted,
        reclaim: (txid) => reclaimVerdict(s as never, txid, lockFor),
        log: (m) => this.log(`[${name}] ${m}`),
      })
    )
      throw new Error('postBeef not guarded');
    if (!guardReclaimActivation(s, lockFor, (m) => this.log(`[${name}] ${m}`))) throw new Error('reclaims not guarded');
    const log = (...a: unknown[]) => this.log(`[${name}]`, ...a);
    const woc = wocChainLookups({
      fetch: this.chain.fetch,
      minIntervalMs: 0,
      attempts: 2,
      timeoutMs: 1_000,
      sleep: noSleep,
    });
    // initWallet's checkBackupRows verifier, over the fake chain (WhatsOnChain first, then the 1Sat stack).
    const verifier: IS.InboundVerifier = {
      owns: this.owns,
      ...eitherChainSource(woc, () => oneSatChainLookups(svc)),
      look: woc.look,
      madeHere: (txid) => marks.owner(txid) !== undefined,
      second: async (ops) => (await oneSatChainLookups(svc)?.spentMany(ops)) ?? new Map(),
      rootStands: async (root, height) => this.chain.txs.get(root)?.block === height,
      readRecord: IS.walletRecords(this.root),
      knownAnywhere: (txid) => knownToAny(txid, chainLookups(this.chain.fetch)),
      buried: buriedLookup(this.chain.fetch),
      log,
    };
    this.offs.push(IS.registerInboundVerifier(sik, this.identityKey, verifier));

    const managed = sm as unknown as { _backups?: { storage: unknown }[] };
    const inFlight = new WeakMap<object, InFlight>();
    const inFlightFor = (b: object) => {
      let f = inFlight.get(b);
      if (!f) inFlight.set(b, (f = createInFlight()));
      return f;
    };
    // initWallet's push before a broadcast (services/changeWriteAhead.ts), on a build that has it; set up below, once
    // the device sync exists (its pushNow is the urgent retry, its push reports to it).
    let writeAhead: WriteAheadLike | undefined;
    const backupPush = makeBackupPush({
      storage: sm as never,
      backups: () => managed._backups ?? [],
      waiting: () => false,
      inFlightFor,
    });
    const sync = createDeviceSync({
      applies: () => sm.isActiveStorageProvider() && (managed._backups?.length ?? 0) > 0,
      ensureBackup: async () => (managed._backups?.length ?? 0) > 0,
      // initWallet's pull: due passes, merge, then admission soon after (settle runs it).
      pull: pullThenAdmitSoon(
        async () => {
          if (this.offline.has(name)) throw new Error('network: this device is offline');
          const reader = managed._backups?.[0]?.storage;
          if (!reader) throw new Error('backup storage is not connected');
          // initWallet's fullPassIfDue and requestTailPass, on the virtual clock (daily / 6-hourly passes come due as
          // settle() moves it).
          const backupSik = (reader as StorageIdb).getSettings().storageIdentityKey;
          const plan = await requestFullPass({
            manager: sm as never,
            store: s as never,
            identityKey: this.identityKey,
            readerSik: backupSik,
            phone: name === 'phone',
            wifi: async () => true,
          }).catch((e: unknown) => `failed: ${e instanceof Error ? e.message : String(e)}`);
          if (plan !== 'resuming' && plan !== 'not-due') log(`[deviceSync] full pass: ${plan}`);
          const tail = await requestTailPass({
            manager: sm as never,
            store: s as never,
            identityKey: this.identityKey,
            readerSik: backupSik,
            reader: withDeadlines(reader as object) as never,
          }).catch(() => 'unknown');
          if (tail === 'tail')
            log('[deviceSync] the backup has rows this device never had (pushed late): pulling from the first');
          const bounded = withDeadlines(reader as object) as Parameters<typeof sm.syncFromReader>[1];
          const here = this.devices.find((x) => x.name === name);
          if (here) here.more = false;
          verifier.onMore = () => void (here && (here.more = true));
          await withFullPassMode(sik, 'slice', () => sm.syncFromReader(this.identityKey, bounded));
          // The app's post-pull step, on a build that has one (services/pullIntegrity.ts, fix/sync-atomic-pull),
          // wired as initWallet wires it: the backup's output rows read with findOutputsAuth.
          const integrity = await postPullStep();
          if (integrity) {
            const r = await integrity
              .afterPull({
                manager: sm,
                store: s,
                identityKey: this.identityKey,
                readerSik: backupSik,
                backupOutputs: async (backupTxId: number) => {
                  const m = managed._backups?.[0] as { storage: StorageIdb; user?: { userId: number } } | undefined;
                  if (!m) throw new Error('backup storage is not connected');
                  return m.storage.findOutputsAuth({ identityKey: this.identityKey, userId: m.user?.userId } as never, {
                    partial: { transactionId: backupTxId },
                    noScript: true,
                  });
                },
                stop: () => false,
                log,
              })
              .catch((e: unknown) => void log('[sync-integrity] the coin check after the pull did not run:', e));
            if (r?.more) verifier.onMore();
            if (r?.plan && r.plan !== 'none') log(`[deviceSync] after the pull: ${r.plan}`);
          }
          return undefined;
        },
        () => undefined,
      ),
      push: offlineGuard(
        () => this.offline.has(name),
        // As initWallet: a push that went through clears the write-ahead's "not backed up yet" marks it carried.
        async () => {
          const cap = writeAhead?.checkpoint();
          const r = await backupPush();
          if (r !== 'yielded' && cap !== undefined) writeAhead?.pushed(cap);
          return r;
        },
      ),
      // Tests drive every sync themselves: nothing is scheduled on real timers.
      setTimer: () => null,
      clearTimer: () => undefined,
      log,
    });
    const wam = await writeAheadModule();
    if (wam) {
      writeAhead = wam.createChangeWriteAhead({
        applies: () => sm.isActiveStorageProvider() && (managed._backups?.length ?? 0) > 0,
        // An offline device's backup requests fail (as its pulls and pushes do).
        backups: () => (this.offline.has(name) ? [{ storage: OFFLINE_BACKUP }] : (managed._backups ?? [])),
        storage: sm as never,
        inFlightFor,
        ...(this.writeAheadBudgetMs !== undefined ? { budgetMs: this.writeAheadBudgetMs } : {}),
        ...(this.writeAheadFirstPageMinMs !== undefined ? { firstPageMinMs: this.writeAheadFirstPageMinMs } : {}),
        pushNow: () => sync.pushNow({ busyWaitMs: [] }),
        // Tests run the urgent retry themselves (retryNow) or through a sync: no real timers.
        retryTimer: { set: () => null, clear: () => undefined },
        log: (m: string) => log(m),
      });
      if (!wam.watchStorage(sm, writeAhead) || !wam.onBroadcast(svc, writeAhead))
        throw new Error('write-ahead not installed');
    }
    return {
      name,
      s,
      sm,
      wallet,
      sik,
      sync,
      verifier,
      outbox: memoryOutbox(),
      expiry: { state: null, reports: [] },
      created: {},
      posted,
      storeReports: [],
      syncs: [],
      resync: { kv: {}, reports: [] },
      svc,
      monitor,
      writeAhead,
      marks,
    };
  }

  /** One more device on the same seed and backup, empty until its first sync. */
  async addDevice(name: string) {
    this.step(`${name} is set up from the same words`);
    const d = await this.device(name);
    this.devices.push(d);
    return d;
  }

  /**
   * The wallet pays itself through a one-off address (its own paymail), and another of its devices takes the payment in
   * from the sender's message before it has synced the payment.
   */
  async paySelf(from: Device | 'A' | 'B', on: Device | 'A' | 'B', sats: number) {
    const [a, b] = [this.dev(from), this.dev(on)];
    this.step(`${a.name} pays ${sats} to the wallet's own name, and ${b.name} takes it in`);
    const anyone = new PrivateKey(1).toPublicKey().toString();
    const derivationPrefix = Utils.toBase64(this.rand.bytes(8));
    const derivationSuffix = Utils.toBase64(this.rand.bytes(8));
    const priv = this.kd.derivePrivateKey(BRC29, `${derivationPrefix} ${derivationSuffix}`, anyone);
    const script = new P2PKH().lock(priv.toPublicKey().toAddress()).toHex();
    const r = await a.wallet.createAction({
      description: 'Send to self',
      outputs: [{ lockingScript: script, satoshis: sats, outputDescription: 'payment' }],
      options: { acceptDelayedBroadcast: false },
    });
    const beef = Beef.fromBinary(r.tx as number[]);
    const vout = beef.findTxid(r.txid!)!.tx!.outputs.findIndex((o) => o.lockingScript.toHex() === script);
    return {
      txid: r.txid!,
      vout,
      takeIn: () =>
        b.wallet.internalizeAction({
          tx: beef.toBinaryAtomic(r.txid!),
          outputs: [
            {
              outputIndex: vout,
              protocol: 'wallet payment',
              paymentRemittance: { derivationPrefix, derivationSuffix, senderIdentityKey: anyone },
            },
          ],
          description: 'Paymail payment',
        }),
    };
  }

  dev(x: Device | 'A' | 'B'): Device {
    return x === 'A' ? this.A : x === 'B' ? this.B : x;
  }

  step(s: string) {
    this.steps.push(s);
    this.log(`── step ${this.steps.length}: ${s}`);
  }

  // ── what happens to the wallet ──

  /** A mined BRC-29 payment to the wallet, taken in on `on` only (a paymail payment lands on one device). */
  async receive(on: Device | 'A' | 'B', sats: number) {
    const d = this.dev(on);
    this.step(`${d.name} receives ${sats}`);
    const anyone = new PrivateKey(1).toPublicKey().toString();
    const derivationPrefix = Utils.toBase64(this.rand.bytes(8));
    const derivationSuffix = Utils.toBase64(this.rand.bytes(8));
    const priv = this.kd.derivePrivateKey(BRC29, `${derivationPrefix} ${derivationSuffix}`, anyone);
    const tx = new Transaction();
    tx.addInput({
      sourceTXID: Utils.toHex(this.rand.bytes(32)),
      sourceOutputIndex: 0,
      unlockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
      sequence: 0xffffffff,
    });
    tx.addOutput({ lockingScript: new P2PKH().lock(priv.toPublicKey().toAddress()), satoshis: sats });
    const txid = this.mineIncoming(tx, { sats });
    const beef = new Beef();
    beef.mergeTransaction(tx);
    await d.wallet.internalizeAction({
      tx: beef.toBinaryAtomic(txid),
      outputs: [
        {
          outputIndex: 0,
          protocol: 'wallet payment',
          paymentRemittance: { derivationPrefix, derivationSuffix, senderIdentityKey: anyone },
        },
      ],
      description: 'Received payment',
    });
    return txid;
  }

  /**
   * A mined 1-sat BSV-21 transfer inscription to a key of the wallet, taken in on `on` as the token intake files it
   * ('bsv21' basket, bsv21:/amt: tags, the key's record).
   */
  async receiveToken(on: Device | 'A' | 'B', amt = 1000n) {
    const d = this.dev(on);
    this.step(`${d.name} receives a 1-sat BSV-21 token (${amt})`);
    const keyID = `sim-token ${++this.n}`;
    const pub = this.kd.derivePublicKey(TOKEN_PROTOCOL, keyID, 'self', true);
    const tokenId = `${Utils.toHex(this.rand.bytes(32))}_0`;
    const lockingScript = BSV21.transfer(tokenId, amt).lock(new P2PKH().lock(pub.toAddress()));
    const tx = new Transaction();
    tx.addInput({
      sourceTXID: Utils.toHex(this.rand.bytes(32)),
      sourceOutputIndex: 0,
      unlockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
      sequence: 0xffffffff,
    });
    tx.addOutput({ lockingScript, satoshis: 1 });
    const txid = this.mineIncoming(tx, { sats: 1, token: tokenId });
    const beef = new Beef();
    beef.mergeTransaction(tx);
    await d.wallet.internalizeAction({
      tx: beef.toBinaryAtomic(txid),
      outputs: [
        {
          outputIndex: 0,
          protocol: 'basket insertion',
          insertionRemittance: {
            basket: TOKEN_BASKET,
            tags: [`bsv21:${tokenId}`, `amt:${amt}`],
            customInstructions: JSON.stringify({ protocolID: TOKEN_PROTOCOL, keyID, counterparty: 'self' }),
          },
        },
      ],
      description: 'Received token',
    });
    return { txid, tokenId };
  }

  private mineIncoming(tx: Transaction, own: { sats: number; token?: string }) {
    const txid = tx.id('hex');
    this.chain.accept(tx);
    this.chain.height++;
    this.chain.txs.get(txid)!.block = this.chain.height;
    this.chain.owned.set(op(txid, 0), own);
    tx.merklePath = this.chain.merklePath(txid);
    return txid;
  }

  /** The wallet's own BSV send to someone else, broadcast at once. */
  async send(from: Device | 'A' | 'B', sats: number) {
    const d = this.dev(from);
    this.step(`${d.name} sends ${sats}`);
    const r = await d.wallet.createAction({
      description: `Send ${sats}`,
      outputs: [{ lockingScript: this.externalScript(), satoshis: sats, outputDescription: 'payment' }],
      options: { acceptDelayedBroadcast: false },
    });
    const tx = Transaction.fromAtomicBEEF(r.tx as number[]);
    return { txid: r.txid!, inputs: inputsOf(tx), tx };
  }

  /**
   * The wallet's own send queued for the Monitor to broadcast (acceptDelayedBroadcast, as bigDelayed's big mints are):
   * the toolbox writes it with its request already 'unsent'; sendWaiting() posts it.
   */
  async sendDelayed(from: Device | 'A' | 'B', sats: number) {
    const d = this.dev(from);
    this.step(`${d.name} queues a send of ${sats} (delayed broadcast)`);
    const r = await d.wallet.createAction({
      description: `Delayed send ${sats}`,
      outputs: [{ lockingScript: this.externalScript(), satoshis: sats, outputDescription: 'payment' }],
      options: { acceptDelayedBroadcast: true },
    });
    const tx = Transaction.fromAtomicBEEF(r.tx as number[]);
    return { txid: r.txid!, inputs: inputsOf(tx), tx };
  }

  /**
   * A Store payment: signStorePayment (noSend, written to storage at once) and the outbox entry, then the app stops
   * (killed, or the backup failed): never told the Store, never broadcast. `outbox: false`: no entry on this device (a
   * noSend signed elsewhere in the app, by an old build, or an outbox the page lost).
   */
  async storePay(from: Device | 'A' | 'B', sats: number, o: { outbox?: boolean; intentAt?: null | undefined } = {}) {
    const d = this.dev(from);
    this.step(
      `${d.name} signs a Store payment of ${sats} (noSend) and never sends it${o.outbox === false ? ' (no outbox entry)' : ''}`,
    );
    const outputs = [
      {
        lockingScript: new P2PKH().lock(this.storeKey.toAddress()).toHex(),
        satoshis: sats,
        outputDescription: 'Theme',
      },
    ];
    const { txid, beefHex } = await signStorePayment(d.wallet as never, {
      description: 'Theme purchase · Gold',
      outputs,
    });
    if (o.outbox !== false) {
      const entry: OutboxEntry = {
        kind: 'buy',
        quoteId: `q-${++this.n}`,
        txid,
        beefHex,
        key: `pack-${this.n}`,
        state: 'signed',
        at: Date.now(),
        intentAt: 'intentAt' in o ? o.intentAt : null,
      };
      d.outbox.put(entry);
    }
    return { txid, inputs: inputsOf(Transaction.fromAtomicBEEF(Utils.toArray(beefHex, 'hex'))) };
  }

  /** A payment created but not signed (a site's two-step action), then aborted. */
  async createThenAbort(from: Device | 'A' | 'B', sats: number) {
    const d = this.dev(from);
    this.step(`${d.name} creates an unsigned payment of ${sats}, then aborts it`);
    const r = await d.wallet.createAction({
      description: `Unsigned ${sats}`,
      outputs: [{ lockingScript: this.externalScript(), satoshis: sats, outputDescription: 'payment' }],
      options: { signAndProcess: false, acceptDelayedBroadcast: false },
    });
    await d.wallet.abortAction({ reference: r.signableTransaction!.reference });
  }

  /** The manual release (abortAction by txid), as the owner ran it. */
  async abortTxid(on: Device | 'A' | 'B', txid: string) {
    const d = this.dev(on);
    this.step(`${d.name} aborts ${txid.slice(0, 8)}…`);
    return d.wallet.abortAction({ reference: txid });
  }

  /**
   * `on`'s wallet database is deleted (the extension's Remove + reload, owner 11 Oct 2026) and the wallet reinstalled on
   * the same seed with the same backup: a fresh, empty store that gets everything from the backup at its first sync.
   * Nothing this device had not pushed survives.
   */
  async wipe(on: Device | 'A' | 'B') {
    const d = this.dev(on);
    this.step(`${d.name}'s wallet database is deleted (Remove + reload) and restored from the backup`);
    d.writeAhead?.stop();
    // Only its own store goes: wallet.destroy() would close the shared backup too.
    await d.s.destroy().catch(() => undefined);
    const fresh = await this.device(d.name);
    this.devices[this.devices.indexOf(d)] = fresh;
    return fresh;
  }

  /** Device sync (pull then push), as on wallet open; failures are recorded, not thrown. */
  async sync(on: Device | 'A' | 'B') {
    const d = this.dev(on);
    const r = await d.sync.syncNow();
    d.syncs.push(r.ok ? { ok: true } : { ok: false, error: r.error });
    if (!r.ok) this.log(`[${d.name}] sync failed: ${r.error}`);
    return r;
  }

  /** `on`'s next pull is cut after the page holding the transaction rows (the app is closed, or the network drops). */
  async interruptedPull(on: Device | 'A' | 'B') {
    const d = this.dev(on);
    this.step(`${d.name} pulls, cut between the transaction rows and their outputs`);
    this.interruptPull = { stage: 'cut' };
    const r = await this.sync(d);
    const cut = this.lastCut;
    this.interruptPull = undefined;
    return { result: r, cut };
  }

  /**
   * The Monitor's proof task on `on` (TaskCheckForProofs): mined transactions get their proofs and go 'completed'.
   * `noSends`: its 'nosend' proof task too (TaskCheckNoSends), as its daily scheduled run (every 'nosend' request; the
   * new-block run's age tiers read rows' created_at, which the harness clock does not move).
   */
  async prove(on: Device | 'A' | 'B', o: { noSends?: boolean } = {}) {
    const d = this.dev(on);
    this.step(`${d.name} collects proofs for what was mined`);
    const m = d.monitor as unknown as {
      lastNewHeader?: { height: number };
      _tasks: { name: string; constructor: { checkNow: boolean } }[];
      runTask: (n: string) => Promise<string>;
    };
    m.lastNewHeader = { height: this.chain.height };
    const names = o.noSends ? ['CheckForProofs', 'CheckNoSends'] : ['CheckForProofs'];
    let out = '';
    for (const name of names) {
      const task = m._tasks.find((t) => t.name === name);
      if (!task) throw new Error(`no ${name} task`);
      task.constructor.checkNow = name === 'CheckForProofs';
      const r = await m.runTask(name);
      this.log(`[${d.name}] ${name}: ${r.replace(/\n/g, ' | ').slice(0, 300)}`);
      out += r;
    }
    return out;
  }

  /**
   * The Monitor's abandoned-payment sweep on `on` (TaskFailAbandoned, run at every wallet open in the app), with every
   * 'unprocessed' / 'unsigned' transaction counted as old enough (abandonedMsecs 0): such a payment is failed and its
   * inputs freed.
   */
  async failAbandoned(on: Device | 'A' | 'B') {
    const d = this.dev(on);
    this.step(`${d.name} runs the abandoned-payment sweep`);
    const m = d.monitor as unknown as {
      options: { abandonedMsecs: number };
      _tasks: { name: string }[];
      runTask: (n: string) => Promise<string>;
    };
    if (!m._tasks.some((t) => t.name === 'FailAbandoned')) throw new Error('no FailAbandoned task');
    const was = m.options.abandonedMsecs;
    m.options.abandonedMsecs = 0;
    await new Promise((r) => setTimeout(r, 2)); // rows written this millisecond count as older
    try {
      const out = await m.runTask('FailAbandoned');
      if (out) this.log(`[${d.name}] FailAbandoned: ${out.replace(/\n/g, ' | ').slice(0, 300)}`);
      return out;
    } finally {
      m.options.abandonedMsecs = was;
    }
  }

  /**
   * The Monitor's send task on `on` (TaskSendWaiting: posts every 'unsent' / 'sending' proof request, as each copy's
   * Monitor does every few seconds in the app), with every request old enough. Returns what `on` broadcast in it.
   */
  async sendWaiting(on: Device | 'A' | 'B') {
    const d = this.dev(on);
    this.step(`${d.name}'s Monitor sends what is waiting`);
    const m = d.monitor as unknown as { _tasks: { name: string }[]; runTask: (n: string) => Promise<string> };
    if (!m._tasks.some((t) => t.name === 'SendWaiting')) throw new Error('no SendWaiting task');
    this.advance(10 * 60_000); // past its 7 s age and 5 min 'sending' limits
    const before = d.posted.length;
    // What it posted counts even when the task then fails (e.g. updating a payment this device holds as failed).
    const out = await m.runTask('SendWaiting').catch((e: unknown) => `failed after posting: ${String(e)}`);
    if (out) this.log(`[${d.name}] SendWaiting: ${out.replace(/\n/g, ' | ').slice(0, 300)}`);
    return d.posted.slice(before);
  }

  /**
   * The stuck-send release on `on` (services/stuckSends.ts releaseStuckSends with initWallet's stuckDeps: outgoing
   * 'sending' payments and their request's attempts and status, the network check over the chain lookups, the cancel).
   */
  async releaseStuck(on: Device | 'A' | 'B') {
    const d = this.dev(on);
    this.step(`${d.name} gives up on queued sends the network never had`);
    return releaseStuckSends({ ...this.stuckDeps(d), log: (m) => this.log(`[${d.name}] ${m}`) });
  }

  /**
   * initWallet's by-hand send/cancel deps on `on` (resolveUnsent): its stuck-send deps, the Monitor's SendWaiting, the
   * wallet's own post of a held payment (sendHeld), and the spending kill switch (`paused`: it refuses).
   */
  unsentDeps(on: Device | 'A' | 'B', o: { paused?: boolean } = {}): UnsentDeps {
    const d = this.dev(on);
    const m = d.monitor as unknown as { runTask: (n: string) => Promise<string> };
    return {
      ...this.stuckDeps(d),
      sendWaiting: () => m.runTask('SendWaiting'),
      sendWith: sendHeld(d.wallet as never),
      assertSpending: async () => {
        if (o.paused) throw new Error('Payments are paused for now');
      },
    };
  }

  private stuckDeps(d: Device) {
    const f = this.chain.fetch;
    const sm = d.sm as unknown as { runAsStorageProvider: <T>(fn: (sp: StorageIdb) => Promise<T>) => Promise<T> };
    return {
      listQueued: () =>
        sm.runAsStorageProvider((sp) =>
          listQueuedSends(sp as unknown as QueueStore, (t) => d.marks.released(t), this.owns as never, {
            heldHere: (t) => d.marks.heldHere(t),
            seen: (t) => d.marks.seen(t),
          }),
        ),
      knownOnChain: (txid) => knownOnChain(txid, chainLookups(f)),
      neverGoes: (txid) =>
        neverGoes(txid, {
          raw: async (t) => (await d.s.getProvenOrRawTx(t)).rawTx,
          lookups: chainLookups(f),
          spent: (o) => d.verifier.spent(o),
          buried: buriedLookup(f),
        }),
      cancel: (q, by) => sm.runAsStorageProvider((sp) => cancelQueued(sp, q, by, IS.queueForAdmission)),
      endCancels: (after, now) =>
        endLocalCancels({
          run: (fn) => sm.runAsStorageProvider(fn),
          knownOnChain: (txid) => knownOnChain(txid, chainLookups(f)),
          queue: IS.queueForAdmission,
          after,
          now,
        }),
    } satisfies Parameters<typeof releaseStuckSends>[0];
  }

  /** `on` gives up on a payment (as the stuck-send release does): request 'invalid', payment failed, inputs freed. */
  async giveUp(on: Device | 'A' | 'B', txid: string) {
    const d = this.dev(on);
    this.step(`${d.name} gives up on ${txid.slice(0, 8)}… (failed, inputs freed)`);
    const sm = d.sm as unknown as { runAsStorageProvider: <T>(f: (sp: StorageIdb) => Promise<T>) => Promise<T> };
    await sm.runAsStorageProvider(async (sp) => {
      const [q] = await sp.findProvenTxReqs({ partial: { txid } });
      if (q) await sp.updateProvenTxReq(q.provenTxReqId, { status: 'invalid' });
      const [t] = await sp.findTransactions({ partial: { txid } });
      if (!t) throw new Error(`no transaction ${txid}`);
      await sp.updateTransactionStatus('failed', t.transactionId);
    });
  }

  /** The status of `txid`'s transaction and proof request in `on`'s store (or the backup's). */
  async statusOf(on: Device | 'A' | 'B' | 'backup', txid: string) {
    const s = on === 'backup' ? this.backup : this.dev(on).s;
    const [t] = await s.findTransactions({ partial: { txid }, noRawTx: true });
    const [q] = await s.findProvenTxReqs({ partial: { txid } });
    return { tx: t?.status as string | undefined, req: q?.status as string | undefined };
  }

  /**
   * Scale the pull overlap (fullPass PULL_OVERLAP_MS, 15 min) down to `ms`, so "a push more than 15 minutes late"
   * can be played with a few real milliseconds. Restored on close().
   */
  scaleOverlap(ms: number) {
    _setPullOverlap(ms);
  }

  externalScript() {
    const s = new P2PKH().lock(new PrivateKey(this.rand.bytes(32)).toAddress()).toHex();
    this.chain.external.add(s);
    return s;
  }

  /** Rows the backup holds that point at something it lacks, and payments on it that are only planned. */
  async backupFaults(): Promise<string[]> {
    const all = async (k: string) =>
      (await (this.backup as unknown as Record<string, (a: object) => Promise<Record<string, unknown>[]>>)[k]({
        partial: {},
      })) ?? [];
    const [txs, outs] = [await all('findTransactions'), await all('findOutputs')];
    const ids = (rows: Record<string, unknown>[], k: string) => new Set(rows.map((r) => r[k]));
    const [tx, out] = [ids(txs, 'transactionId'), ids(outs, 'outputId')];
    const [label, tag, basket] = [
      ids(await all('findTxLabels'), 'txLabelId'),
      ids(await all('findOutputTags'), 'outputTagId'),
      ids(await all('findOutputBaskets'), 'basketId'),
    ];
    const bad: string[] = [];
    for (const t of txs) if (t.status === 'unsigned' && !t.txid) bad.push(`a plan: #${t.transactionId}`);
    for (const o of outs) {
      if (!tx.has(o.transactionId)) bad.push(`output #${o.outputId}: no payment`);
      if (o.spentBy != null && !tx.has(o.spentBy)) bad.push(`output #${o.outputId}: no spender`);
      if (o.basketId != null && !basket.has(o.basketId)) bad.push(`output #${o.outputId}: no basket`);
    }
    for (const m of await all('findTxLabelMaps'))
      if (!tx.has(m.transactionId) || !label.has(m.txLabelId)) bad.push(`label of #${m.transactionId}`);
    for (const m of await all('findOutputTagMaps'))
      if (!out.has(m.outputId) || !tag.has(m.outputTagId)) bad.push(`tag of output #${m.outputId}`);
    return bad;
  }

  // ── what the app does by itself ──

  /** When each device last put its held coins back on the list (chrome.storage.local in the app). */
  private readonly heldAt = new Map<string, number>();
  /** admitPending, as initWallet's admitBackupRows runs it soon after a pull: every 6 hours the coins held here with no
   * spend recorded are listed first (requeueHeldCoinsIfDue, requeueHeldTokensIfDue). */
  async admit(d: Device) {
    const at = `${d.name}|${(d.s as unknown as IS.AdmitStore).getSettings().storageIdentityKey}`;
    if (Date.now() - (this.heldAt.get(at) ?? 0) >= 6 * 3_600_000) {
      this.heldAt.set(at, Date.now());
      const st = d.s as unknown as IS.AdmitStore;
      const auto = d.resync.kv[AUTO_RESYNC_KEY] as AutoResyncState | undefined;
      const skip = new Set(
        Object.keys(auto?.[this.identityKey]?.cleared ?? {}).map((o) => o.toLowerCase().replace('_', '.')),
      );
      await IS.requeueHeldCoins(st, this.identityKey, { skip });
      await IS.requeueHeldTokenCoins(st, this.identityKey);
    }
    const r = await IS.admitPending(d.s as unknown as IS.AdmitStore, this.identityKey, d.verifier).catch(
      (e: unknown) => void this.log(`[${d.name}] admission failed:`, e),
    );
    const { cleared } = await coinCheckState(this.coinKv(d), this.identityKey);
    await askAboutUnsure(d.s as unknown as IS.AdmitStore, this.identityKey, d.verifier, { cleared });
    if (r && (r.admitted || r.applied || r.refused || r.waiting || r.retired || r.left))
      this.log(
        `[${d.name}] admission: admitted ${r.admitted}, applied ${r.applied}, refused ${r.refused}, waiting ${r.waiting}, left ${r.left}${r.deferred ? ', deferred' : ''}`,
      );
    return r;
  }

  private coinKv(d: Device) {
    return { get: async (k: string) => ({ [k]: structuredClone(d.resync.kv[k]) }) };
  }
  /** What the balance says about not being final, as initWallet's coinCheck asks. Undefined: shown as final. */
  async unsure(on: Device | 'A' | 'B', fresh = false) {
    const d = this.dev(on);
    return coinCheckProgress(d.s as unknown as IS.AdmitStore, this.identityKey, {
      ...(await coinCheckState(this.coinKv(d), this.identityKey)),
      backup: true,
      fresh,
    });
  }
  /** The same once the coins have been read since the last write: hours go by here in less time than one reading. */
  unsureOnceRead(on: Device | 'A' | 'B') {
    return this.unsure(on, true);
  }

  /** The wallet's abortAction behind the background's abort guard (processCWIAbortAction). */
  guardedWallet(d: Device) {
    const f = this.chain.fetch;
    const guardAbort = async (args: { reference: string }) => {
      const onChain = await abortTargetKnownOnChain(String(args?.reference ?? ''), {
        txidForReference: async () => null,
        knownOnChain: (t) => knownOnChain(t, chainLookups(f)),
      });
      if (onChain) {
        this.log(`[${d.name}] abort guard: may be on chain, not aborting ${args.reference}`);
        return { aborted: false };
      }
      return d.wallet.abortAction(args);
    };
    return new Proxy(d.wallet, {
      get(t, p) {
        if (p === 'abortAction') return guardAbort;
        const v = Reflect.get(t, p, t) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
  }

  private resyncTick = 0;
  /**
   * The background's automatic coin check (maybeAutoCoinResync → runAutoResyncIfDue), with autoResyncDeps' reads and
   * writes. Always due here (its clock moves a full gap per run).
   */
  async autoResync(d: Device) {
    const f = this.chain.fetch;
    const txo = (d.svc as { txo: { getSpends: (o: string[]) => Promise<(string | null)[]> } }).txo;
    // A copy of background.ts wocSpendStatus (private there), over the fake chain.
    const wocSpendStatus = async (outpoint: string): Promise<WocAnswer> => {
      const [txid, vout] = outpoint.split('_');
      const r = await f(`https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/${vout}/spent`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`woc ${r.status}`);
      const j = (await r.json()) as { txid?: string; status?: string };
      if (typeof j.txid !== 'string') throw new Error('woc: no spender');
      return { txid: j.txid, confirmed: j.status === 'confirmed' };
    };
    const kv = {
      get: async (k: string) => ({ [k]: structuredClone(d.resync.kv[k]) }),
      set: async (items: Record<string, unknown>) => void Object.assign(d.resync.kv, structuredClone(items)),
    };
    const sm = d.sm as unknown as {
      runAsReader: <T>(f: (r: unknown) => Promise<T>) => Promise<T>;
      runAsStorageProvider: <T>(f: (sp: StorageIdb) => Promise<T>) => Promise<T>;
      isActiveStorageProvider: () => boolean;
    };
    const now = Date.now() + ++this.resyncTick * AUTO_RESYNC_GAP_MS;
    const r = await runAutoResyncIfDue(
      this.identityKey,
      kv,
      async (cleared) => {
        const read = await readAutoResyncCoins(
          {
            runAsReader: (fn) => sm.runAsReader((rd) => fn(rd as AutoResyncReader)),
            isActiveStorageProvider: () => sm.isActiveStorageProvider(),
          },
          this.identityKey,
          [...OWN_PENDING_STATUSES],
        );
        if (!read) return null;
        const { userId } = read;
        const setSpendable = (outpoint: string, spendable: boolean, spender?: string) =>
          sm.runAsStorageProvider(async (sp) => {
            const [txid, vout] = outpoint.split('_');
            const spentBy = spender
              ? (await sp.findTransactions({ partial: { userId, txid: spender }, noRawTx: true }))[0]
              : undefined;
            let n = 0;
            for (const o of await sp.findOutputs({
              partial: { userId, txid, vout: Number(vout), spendable: !spendable },
              noScript: true,
            }))
              n += await sp.updateOutput(o.outputId, {
                spendable,
                spentBy: spendable ? undefined : spentBy?.transactionId,
              });
            return n;
          });
        return {
          coins: read.coins,
          sats: read.sats,
          cleared,
          ownPendingTxids: read.ownPendingTxids,
          ownPendingInputs: read.ownPendingInputs,
          getSpends: (b) => txo.getSpends(b),
          woc: wocSpendStatus,
          markSpent: (o, by) => setSpendable(o, false, by),
          markUnspent: (o) => setSpendable(o, true),
          // Tests drive time themselves: a 429's back-off is not waited out on the real clock.
          sleep: noSleep,
        };
      },
      now,
    ).catch((e: unknown) => void this.log(`[${d.name}] auto coin resync failed:`, e));
    if (r) {
      d.resync.reports.push(r);
      if (r.released || r.restored)
        this.log(`[${d.name}] auto coin resync: released ${r.released}, restored ${r.restored}`);
    }
    return r;
  }

  /** The Store opens (settleStorePayments), with this device's outbox and the fake chain behind every lookup. */
  async storeOpen(d: Device) {
    const api = await import('../../mobile/themeOrder/api');
    const f = this.chain.fetch;
    const wallet = this.guardedWallet(d);
    const status = async (txid: string) => {
      const { userId } = await d.sm.getAuth(true);
      const rows = (await d.s.findTransactions({ partial: { userId, txid }, noRawTx: true })) as { status?: string }[];
      return rows[0]?.status;
    };
    const r = await api.settleStorePayments({ wallet } as never, f as never, {
      deps: {
        outbox: d.outbox,
        backup: async () => {
          const s = await d.sync.pushNow({ busyWaitMs: [] });
          return s.ok ? { ok: true } : { ok: false, error: s.error };
        },
        intent: async () => ({ ok: false, refused: false, error: 'the Store is not part of this simulation' }),
        actionStatus: status,
        storeHeardOf: async () => 'no',
        markMayBeOut: async () => undefined,
        lookups: chainLookups(f),
        releaseLookups: releaseLookups(f),
        recheckDelaysMs: [0, 0, 0],
        sleep: noSleep,
        now: () => Date.now(),
        log: (m) => this.log(`[${d.name}]`, m),
      },
      claimed: { has: () => false, add: () => undefined },
      log: (m) => this.log(`[${d.name}]`, m),
    });
    d.storeReports.push(r);
    return r;
  }

  /**
   * unsentExpiry at a wallet open, with initWallet's deps (expireUnsent): the app's own wiring
   * (services/unsentExpiryWiring.ts makeExpiryDeps) on builds that have it, else the hand copy below (builds before
   * 13 Nov 2026, e.g. origin/bwallet 5.2.54, wired these deps inline in initWallet).
   */
  async expire(d: Device) {
    const f = this.chain.fetch;
    const kv = {
      load: async () => (d.expiry.state ? structuredClone(d.expiry.state) : emptyState()),
      save: async (s: ExpiryState) => void (d.expiry.state = structuredClone(s)),
    };
    const timing = {
      nowS: () => Math.floor(Date.now() / 1000),
      delaysMs: [0, 0, 0],
      sleep: noSleep,
      log: (m: string) => this.log(`[${d.name}]`, m),
    };
    const wiring = await expiryWiring();
    if (wiring) {
      const resyncKV = {
        get: async (k: string) => ({ [k]: structuredClone(d.resync.kv[k]) }),
        set: async (items: Record<string, unknown>) => void Object.assign(d.resync.kv, structuredClone(items)),
      };
      const r = await expireOnce(
        wiring.makeExpiryDeps({
          wallet: d.wallet,
          storage: d.sm,
          services: d.svc,
          identityKey: this.kd.identityKey,
          kv,
          fetch: f,
          woc: { minIntervalMs: 0, attempts: 2, timeoutMs: 1_000, sleep: noSleep },
          // The coin check's cleared list, in this device's autoCoinResync state (chrome.storage.local in the app).
          recordCleared: (outpoint: string, spender: string) =>
            recordAutoCleared(resyncKV, this.kd.identityKey, { [outpoint]: spender }),
          // This device's "Store payments made here" record (chrome.storage.local in the app).
          createdKV: {
            get: async () => structuredClone(d.created),
            set: async (v: Record<string, { quoteId: string; at: number }>) => void (d.created = structuredClone(v)),
          },
          // The sim's Store payments carry no memo, so the Store is never asked (as on a build that sells nothing).
          storePaid: false,
          extra: timing,
        }),
      );
      d.expiry.reports.push(r);
      return r;
    }
    const r = await expireOnce({
      listNoSend: async () => {
        const out: NoSendAction[] = [];
        const page = await d.wallet.listNoSendActions({
          labels: [],
          includeLabels: true,
          includeInputs: true,
          limit: 500,
        });
        for (const a of page.actions)
          out.push({
            txid: a.txid,
            labels: a.labels,
            inputs: (a.inputs ?? []).map((i) => ({ sourceOutpoint: i.sourceOutpoint })),
          });
        return out;
      },
      abort: (txid) => d.wallet.abortAction({ reference: txid }),
      sendWith: (txid) =>
        d.wallet.createAction({
          description: 'Payment the network has',
          options: { sendWith: [txid], acceptDelayedBroadcast: false },
        }),
      lookups: expiryLookups(f),
      spent: wocSpent(f),
      height: wocHeight(f),
      kv: {
        load: async () => (d.expiry.state ? structuredClone(d.expiry.state) : emptyState()),
        save: async (s) => void (d.expiry.state = structuredClone(s)),
      },
      nowS: () => Math.floor(Date.now() / 1000),
      delaysMs: [0, 0, 0],
      sleep: noSleep,
      log: (m) => this.log(`[${d.name}]`, m),
    });
    d.expiry.reports.push(r);
    return r;
  }

  /**
   * Let the app settle: three rounds of (device sync, admission, autoCoinResync, Store open, unsentExpiry) on each
   * device, the clock
   * moved 25 h after the first (deadlines pass), then a last sync A → B → A so each sees the other's final rows.
   */
  async settle(o: { hours?: number; rounds?: number } = {}) {
    this.log('── settle');
    const rounds = o.rounds ?? 3;
    for (let round = 0; round < rounds; round++) {
      for (const d of this.devices) {
        await this.sync(d);
        await this.admit(d);
        await this.autoResync(d);
        await this.storeOpen(d).catch((e: unknown) => this.log(`[${d.name}] Store open failed:`, e));
        await this.expire(d);
      }
      this.advance(round === 0 ? (o.hours ?? 25) * 3_600_000 : 10 * 60_000);
    }
    for (const d of [...this.devices, ...this.devices.slice(0, -1).reverse()]) {
      await this.sync(d);
      await this.admit(d);
    }
  }

  // ── the invariant ──

  async rows(d: Device) {
    const txs = (await d.s.findTransactions({ partial: {}, noRawTx: true })) as unknown as TxRow[];
    const outs = (await d.s.findOutputs({ partial: {}, noScript: true })) as unknown as OutRow[];
    const baskets = (await d.s.findOutputBaskets({ partial: {} })) as unknown as { basketId: number; name: string }[];
    const basketName = new Map(baskets.map((b) => [b.basketId, b.name]));
    const txById = new Map(txs.map((t) => [t.transactionId, t]));
    return { txs, outs, basketName, txById };
  }

  /** What the device shows (balanceSplit.total) and the rows behind it. */
  async view(d: Device) {
    const [u] = await d.s.findUsers({ partial: { identityKey: this.identityKey } });
    const twice = await sameCoin(d.s as never, u.userId);
    const notMoney = async () => [...twice.change.values()].reduce((a, b) => a + b, 0);
    const shown = (await balanceSplit(d.wallet as never, { notMoney })).total;
    const { outs, basketName, txById } = await this.rows(d);
    const describe = (o: OutRow) => {
      const t = txById.get(o.transactionId);
      const spender = o.spentBy != null ? txById.get(o.spentBy) : undefined;
      return [
        `basket=${basketName.get(o.basketId ?? -1) ?? '∅'}`,
        `spendable=${o.spendable}`,
        `tx=${t?.status ?? '?'}`,
        o.spentBy != null ? `spentBy=${spender?.txid?.slice(0, 8) ?? '#' + o.spentBy}(${spender?.status ?? '?'})` : '',
      ]
        .filter(Boolean)
        .join(' ');
    };
    const bsv = new Map<string, { sats: number; why: string }>();
    const tokens = new Map<string, { sats: number; why: string }>();
    const all = new Map<string, string>();
    for (const o of outs) {
      if (!o.txid) continue;
      const k = op(o.txid, o.vout);
      all.set(k, `${o.satoshis} sats, ${describe(o)}`);
      const basket = basketName.get(o.basketId ?? -1);
      const status = txById.get(o.transactionId)?.status ?? '';
      if (!o.spendable || o.spentBy != null || !COUNTED_STATUSES.has(status) || twice.change.has(k)) continue;
      if (basket === 'default' || basket === DEPOSIT_BASKET) bsv.set(k, { sats: o.satoshis, why: describe(o) });
      if (basket === TOKEN_BASKET) tokens.set(k, { sats: o.satoshis, why: describe(o) });
    }
    return { shown, bsv, tokens, all };
  }

  /**
   * Both devices show the same balance, equal to the wallet's unspent BSV on chain (to the sat), and hold the same
   * spendable tokens as the chain. `ok` false: `text` says where they first part, outpoint by outpoint.
   */
  async check(label = 'after settle') {
    const chainBsv = this.chain.unspent('bsv');
    const chainTok = this.chain.unspent('token');
    const truth = sum(chainBsv);
    const views = await Promise.all(this.devices.map((d) => this.view(d)));
    const problems: string[] = [];
    views.forEach((v, i) => {
      const d = this.devices[i];
      if (v.shown !== truth)
        problems.push(`${d.name} shows ${v.shown} sats, the chain holds ${truth} (${fmt(v.shown - truth)})`);
    });
    if (new Set(views.map((v) => v.shown)).size > 1)
      problems.push(views.map((v, i) => `${this.devices[i].name} shows ${v.shown}`).join(', '));
    views.forEach((v, i) => {
      const toks = [...v.tokens.keys()].sort().join(',');
      const want = [...chainTok.keys()].sort().join(',');
      if (toks !== want) problems.push(`${this.devices[i].name} spendable tokens differ from the chain`);
    });
    if (!problems.length) return { ok: true as const, text: '', truth, views };
    const lines = [
      `FIRST DIVERGENCE ${label}, after: ${this.steps.join(' → ') || '(no steps)'}`,
      ...problems.map((p) => `  ! ${p}`),
    ];
    views.forEach((v, i) => {
      const name = this.devices[i].name;
      lines.push(`  ${name}: shown ${v.shown}, spendable BSV rows ${sum(v.bsv)}`);
      for (const [k, sats] of chainBsv)
        if (!v.bsv.has(k))
          lines.push(`    - on chain, not counted here: ${k} ${sats} sats (${v.all.get(k) ?? 'no row'})`);
      for (const [k, x] of v.bsv)
        if (!chainBsv.has(k)) {
          const [txid] = k.split('.');
          const why = !this.chain.has(txid)
            ? 'its tx is not on chain'
            : this.chain.spentBy.has(k)
              ? `spent on chain by ${this.chain.spentBy.get(k)!.slice(0, 8)}`
              : 'not the wallet’s';
          lines.push(`    + counted here, not unspent on chain: ${k} ${x.sats} sats [${x.why}] (${why})`);
        }
      for (const k of chainTok.keys())
        if (!v.tokens.has(k))
          lines.push(`    - token on chain, not spendable here: ${k} (${v.all.get(k) ?? 'no row'})`);
      for (const [k, x] of v.tokens)
        if (!chainTok.has(k)) lines.push(`    + token spendable here, not on chain: ${k} [${x.why}]`);
    });
    const faults = Object.entries(this.chain.faultsHit).filter(([, n]) => n > 0);
    if (faults.length) lines.push(`  faults hit: ${faults.map(([s, n]) => `${s}×${n}`).join(' ')}`);
    if (this.chain.unmocked.length) lines.push(`  unmocked calls: ${[...new Set(this.chain.unmocked)].join(', ')}`);
    const tail = this.logs
      .filter((l) => /bwx-expiry|bwx-store|abort guard|sync failed|admission|kept/.test(l))
      .slice(-12);
    if (tail.length) lines.push('  last app log lines:', ...tail.map((l) => `    ${l}`));
    return { ok: false as const, text: lines.join('\n'), truth, views };
  }

  /** Throw the readable diff if the invariant does not hold. */
  async expectAgree(label?: string) {
    const r = await this.check(label);
    if (!r.ok) throw new Error(r.text);
    return r;
  }

  /** Settle, then check. */
  async settleAndCheck(label?: string) {
    await this.settle();
    return this.expectAgree(label);
  }

  /** A fault for a source's next `n` calls. */
  fault(source: Source, kind: '404' | '429' | '500' | 'timeout', n = 1) {
    this.chain.fault(source, kind, n);
  }
}

/**
 * The app's post-pull step (services/pullIntegrity.ts afterPull), when the build under test has it. Loaded by URL so
 * the harness still runs on builds without it (origin/bwallet 5.2.54): there the pull ends at syncFromReader, as
 * initWallet's does.
 */
type PostPullStep = {
  afterPull: (o: {
    manager: unknown;
    store: unknown;
    identityKey: string;
    readerSik: string;
    backupOutputs: (backupTxId: number) => Promise<unknown[]>;
    stop?: () => boolean;
    log?: (m: string) => void;
  }) => Promise<{ plan?: string } | undefined>;
};
let postPull: Promise<PostPullStep | undefined> | undefined;
export const postPullStep = (): Promise<PostPullStep | undefined> =>
  (postPull ??= import(/* @vite-ignore */ new URL('../../services/pullIntegrity.ts', import.meta.url).href).then(
    (m: Partial<PostPullStep>) => (typeof m.afterPull === 'function' ? (m as PostPullStep) : undefined),
    (e: unknown) => {
      // Only "this build has no such file" means "no post-pull step"; a module that fails to load is a failure.
      if (/cannot find module|module not found/i.test(String((e as Error)?.message ?? e))) return undefined;
      throw e;
    },
  ));

/** The push before a broadcast (services/changeWriteAhead.ts) as the harness uses it. */
export type WriteAheadLike = {
  checkpoint(): number;
  pushed(cap: number): void;
  retryNow(): Promise<boolean>;
  count(): number;
  unbacked(): { txid: string; at: number }[];
  stop(): void;
};
type WriteAheadModule = {
  createChangeWriteAhead: (d: Record<string, unknown>) => WriteAheadLike;
  watchStorage: (manager: unknown, wa: WriteAheadLike) => boolean;
  onBroadcast: (services: unknown, wa: WriteAheadLike) => boolean;
};
let writeAheadMod: Promise<WriteAheadModule | undefined> | undefined;
/** services/changeWriteAhead.ts when the build under test has it (loaded by URL, as postPullStep). */
export const writeAheadModule = (): Promise<WriteAheadModule | undefined> =>
  (writeAheadMod ??= import(
    /* @vite-ignore */ new URL('../../services/changeWriteAhead.ts', import.meta.url).href
  ).then(
    (m: Partial<WriteAheadModule>) =>
      typeof m.createChangeWriteAhead === 'function' ? (m as WriteAheadModule) : undefined,
    (e: unknown) => {
      if (/cannot find module|module not found/i.test(String((e as Error)?.message ?? e))) return undefined;
      throw e;
    },
  ));

/** An offline device's view of the backup: every request fails. */
const OFFLINE_BACKUP = new Proxy(
  {},
  {
    get: (_t, p) => (p === 'then' ? undefined : () => Promise.reject(new Error('network: this device is offline'))),
  },
);

/** A push that fails while the device is offline. */
const offlineGuard =
  (offline: () => boolean, push: () => Promise<void | 'yielded'>) => async (): Promise<void | 'yielded'> => {
    if (offline()) throw new Error('network: this device is offline');
    return push();
  };

const sum = (m: Map<string, number | { sats: number }>) =>
  [...m.values()].reduce<number>((a, b) => a + (typeof b === 'number' ? b : b.sats), 0);
const fmt = (n: number) => (n > 0 ? `+${n}` : `${n}`);
export const inputsOf = (tx: Transaction) =>
  tx.inputs.map((i) => op((i.sourceTXID ?? i.sourceTransaction!.id('hex')).toLowerCase(), i.sourceOutputIndex));

/**
 * The app's unsentExpiry wiring (services/unsentExpiryWiring.ts makeExpiryDeps), when the build under test has it.
 * Loaded by URL, like postPullStep, so the harness still runs on builds without it.
 */
type ExpiryWiringModule = { makeExpiryDeps: (o: Record<string, unknown>) => Parameters<typeof expireOnce>[0] };
let expiryWiringMod: Promise<ExpiryWiringModule | undefined> | undefined;
const expiryWiring = (): Promise<ExpiryWiringModule | undefined> =>
  (expiryWiringMod ??= import(
    /* @vite-ignore */ new URL('../../services/unsentExpiryWiring.ts', import.meta.url).href
  ).then(
    (m: Partial<ExpiryWiringModule>) =>
      typeof m.makeExpiryDeps === 'function' ? (m as ExpiryWiringModule) : undefined,
    (e: unknown) => {
      if (/cannot find module|module not found/i.test(String((e as Error)?.message ?? e))) return undefined;
      throw e;
    },
  ));
