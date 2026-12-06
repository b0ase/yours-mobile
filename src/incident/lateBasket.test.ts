/**
 * INCIDENT (6 Dec 2026, the owner's account on the phone and on web.bwalletx.com): "Retry moving this account to this
 * device" always failed with "copy to this device failed: WERR_INTERNAL: An integer is required."
 *
 * Cause (services/basketParents.ts): a basket another copy of the wallet made reached the backup (wallet.1sat.app) later
 * than this device's pull cursor, with its own older time, so no pull ever sent it and this device's sync map has no
 * entry for it. When a coin in that basket changes on the backup, the coin comes alone, and the toolbox's merge
 * (EntityOutput.mergeExisting → mappedBasketId → verifyId(undefined)) refuses the page. The move to this device copies
 * the backup in with the same pull, so it stops at the same page every time.
 *
 * Real wallet-toolbox: two StorageIdb stores on fake-indexeddb (the device, and wallet.1sat.app as a provider that
 * merges unchecked), a real WalletStorageManager, the inbound guard installed as initWallet installs it. No network.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PrivateKey, Random, Utils } from '@bsv/sdk';
import { StorageIdb, StorageProvider, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import * as IS from '../services/inboundSync';
import { _setPullOverlap, withFullPassMode } from '../services/fullPass';
import { attachBasketSource, explainMergeError, pageProblems, unmappedBaskets } from '../services/basketParents';

const svc = new Proxy(
  { chain: 'main' },
  {
    get: (t, p) =>
      p in t || typeof p === 'symbol' || p === 'then'
        ? (t as Record<string, unknown>)[p as string]
        : async () => {
            throw new Error(`mock services: ${String(p)}`);
          },
  },
) as never;

let dbn = 0;
async function idb(name: string) {
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  (s as unknown as { dbName: string }).dbName = `${name}-${++dbn}`;
  await s.migrate(name, `sik-${name}-${dbn}`);
  await s.makeAvailable();
  s.setServices(svc);
  return s;
}

const at = (msAgo: number) => new Date(Date.now() - msAgo);
const MIN = 60_000;

/** The backup's rows for one payment and its coin, with the times the copy that wrote them gave them. */
async function payment(backup: StorageIdb, userId: number, basketId: number, time: Date) {
  const txid = Utils.toHex(Random(32));
  const transactionId = await backup.insertTransaction({
    transactionId: 0,
    created_at: time,
    updated_at: time,
    userId,
    status: 'completed',
    reference: Utils.toBase64(Random(12)),
    isOutgoing: false,
    satoshis: 1000,
    description: 'deposit',
    version: 1,
    lockTime: 0,
    txid,
  } as never);
  const outputId = await backup.insertOutput({
    outputId: 0,
    created_at: time,
    updated_at: time,
    userId,
    transactionId,
    basketId,
    spendable: true,
    change: false,
    vout: 0,
    satoshis: 1000,
    providedBy: 'you',
    purpose: '',
    type: 'custom',
    txid,
    lockingScript: [0x6a],
    outputDescription: '',
  } as never);
  return { txid, transactionId, outputId };
}

async function world() {
  const identityKey = PrivateKey.fromRandom().toPublicKey().toString();
  const backup = await idb('late-basket-wallet-1sat');
  IS._mergeUnchecked(backup); // wallet.1sat.app: in the app a StorageClient, never a guarded device store
  const { user } = await backup.findOrInsertUser(identityKey);
  const userId = user.userId;
  const dflt = await backup.findOrInsertOutputBasket(userId, 'default');

  const device = await idb('late-basket-device');
  const sm = new WalletStorageManager(identityKey, device, [backup]);
  await sm.makeAvailable();
  const sik = device.getSettings().storageIdentityKey;
  const logs: string[] = [];
  const off = IS.registerInboundVerifier(sik, identityKey, {
    owns: async () => false,
    spent: async () => ({ state: 'unclear' }) as never,
    log: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
  });
  const pull = () => withFullPassMode(sik, 'slice', () => sm.syncFromReader(identityKey, backup as never));

  // 1. A payment in the default basket, 30 minutes ago; this device pulls it (its cursor moves to that time).
  await payment(backup, userId, dflt.basketId, at(30 * MIN));
  await pull();
  // 2. The other copy made a basket three days ago and pushes it now: it lands with its own (older) time.
  const lateBasket = await backup.insertOutputBasket({
    basketId: 0,
    userId,
    name: 'tokens',
    numberOfDesiredUTXOs: 0,
    minimumDesiredUTXOValue: 0,
    isDeleted: false,
    created_at: at(72 * 60 * MIN),
    updated_at: at(72 * 60 * MIN),
  } as never);
  // 3. A payment it filed in that basket 10 minutes ago: newer than the cursor, so the next page carries it, alone.
  const p = await payment(backup, userId, lateBasket, at(10 * MIN));
  return { identityKey, backup, device, sm, userId, lateBasket, p, pull, logs, off };
}

const errOf = (q: Promise<unknown>) =>
  q.then(
    () => undefined,
    (e: unknown) => e as Error,
  );

let uninstall = () => undefined as void;
beforeAll(() => {
  uninstall = IS.installInboundSyncGuard(StorageIdb);
  _setPullOverlap(0);
});
afterAll(() => {
  _setPullOverlap();
  uninstall();
  IS._resetInboundVerifiers();
});

const storeOf = (w: World) => w.backup.getSettings().storageIdentityKey;
const stateOf = async (w: World) => (await w.device.findSyncStates({ partial: { storageIdentityKey: storeOf(w) } }))[0];
const nextArgs = async (w: World) =>
  w.sm.loadSyncRequest(
    await w.sm.getAuth(),
    w.device as never,
    w.backup.getSettings(),
    w.device.getSettings().storageIdentityKey,
  );
type World = Awaited<ReturnType<typeof world>>;

describe('6 Dec: a coin filed under a basket an earlier pull never sent', () => {
  test('diagnosis: the page carries the coin, not its basket; the toolbox merge refuses it: "An integer is required."', async () => {
    const w = await world();
    try {
      const args = await nextArgs(w);
      const page = await w.backup.getSyncChunk(args as never);
      // The coin is on the page; its basket is not (the page may repeat rows the overlap already sent).
      expect(page.outputs?.map((o) => o.outputId)).toContain(w.p.outputId);
      expect((page.outputBaskets ?? []).map((b) => b.basketId)).not.toContain(w.lateBasket);
      const state = await stateOf(w);
      expect(unmappedBaskets(page as never, state.syncMap)).toEqual([w.lateBasket]);
      expect(pageProblems(page as never, state.syncMap)).toBe(
        `output ${w.p.outputId} under basket ${w.lateBasket}, which this device was never sent`,
      );
      // The toolbox's own merge (what setActive and every pull ran before the fix), as the move to this device ran it.
      const e = await errOf(IS.unguardedProcessSyncChunk(w.device)(args, page));
      expect(e?.name).toBe('WERR_INTERNAL');
      expect(e?.message).toBe('An integer is required.');
      // What the guard now adds to any merge that still fails: the row it couldn't file, by id.
      expect(explainMergeError(e!, page as never, state.syncMap).message).toBe(
        `An integer is required. (backup page: output ${w.p.outputId} under basket ${w.lateBasket}, which this device was never sent)`,
      );
    } finally {
      w.off();
    }
  });

  test("fix: the page can read its backup's baskets; the merge files the basket by name and the coin goes in", async () => {
    const w = await world();
    try {
      // As offerBasketParents does for a StorageClient: each page can read the backup's baskets for the account.
      const read = w.backup.getSyncChunk.bind(w.backup);
      let asked = 0;
      (w.backup as unknown as { getSyncChunk: unknown }).getSyncChunk = async (a: never) =>
        attachBasketSource(await read(a), async () => {
          asked++;
          return w.backup.findOutputBaskets({ partial: { userId: w.userId } });
        });
      const when = (await stateOf(w)).when;

      await w.pull();

      expect(asked).toBe(1);
      const mine = (await w.device.findOutputs({ partial: { txid: w.p.txid, vout: 0 } }))[0];
      const tokens = (await w.device.findOutputBaskets({ partial: { name: 'tokens' } }))[0];
      expect(tokens?.basketId).toBeGreaterThan(0);
      expect(mine?.basketId).toBe(tokens.basketId);
      const after = await stateOf(w);
      const map = JSON.parse(after.syncMap) as { outputBasket: { idMap: Record<string, number> } };
      expect(map.outputBasket.idMap[String(w.lateBasket)]).toBe(tokens.basketId);
      // Nothing pulled again: the cursor only moved forward.
      expect(new Date(after.when!).getTime()).toBeGreaterThan(new Date(when!).getTime());
      expect(w.logs.some((l) => l.includes('filed by name'))).toBe(true);
      expect(w.logs.some((l) => l.includes('pulling this backup again'))).toBe(false);

      // The coin is spent on the other copy: its row comes alone again and merges.
      await new Promise((r) => setTimeout(r, 5));
      await w.backup.updateOutput(w.p.outputId, { spendable: false });
      await w.pull();
      expect((await w.device.findOutputs({ partial: { txid: w.p.txid, vout: 0 } }))[0]?.spendable).toBe(false);
    } finally {
      w.off();
    }
  });

  test("a reader that can't list its baskets: the pass is pulled again from further back, never refused", async () => {
    const w = await world();
    try {
      const e = await errOf(w.pull());
      expect(e?.message ?? '').not.toContain('An integer is required');
      expect(w.logs.some((l) => l.includes('1 basket(s) an earlier pull skipped'))).toBe(true);
      // From the start, the basket came with the first page, and the coin went in under it.
      await w.pull();
      const tokens = (await w.device.findOutputBaskets({ partial: { name: 'tokens' } }))[0];
      expect(tokens?.basketId).toBeGreaterThan(0);
      expect((await w.device.findOutputs({ partial: { txid: w.p.txid, vout: 0 } })).length).toBe(1);
    } finally {
      w.off();
    }
  });
});
