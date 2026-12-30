/**
 * A restore onto a new device (30 Dec 2026): coins passed over for good, money checked last, and a balance that looked
 * final before it was. The two-device sim: the wallet's own services over a stand-in chain and backup, no real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { coinCheckProgress, pendingAdmissions, requeueHeldCoins, type AdmitStore } from '../services/inboundSync';
import { arrivingFromAdmissions } from '../services/balanceTruth';
import { teardownSim, World, type Device } from '../testing/twoDeviceSim/world';

let w: World;
const realFetch = globalThis.fetch;
const [warn, log] = [console.warn, console.log];
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
afterEach(() => w.close());
afterAll(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, { warn, log });
  teardownSim();
});
const HOUR = 3_600_000;
const SITE = 'a site’s own';
type Store = Device['s'];
const outs = async (s: Store) => (await s.findOutputs({ partial: {}, noScript: true })).filter((o) => o.basketId);
const shown = async () => (await w.view(w.B)).shown;
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const store = () => w.B.s as unknown as AdmitStore;
const progress = () => coinCheckProgress(store(), w.identityKey);

/** A wallet with a payment made (many change coins, one spent) and coins in a site's own basket. */
const used = async (site = 3) => {
  w = await World.open({ seed: 5 });
  await w.receive('A', 100_000);
  await w.send('A', 20_000);
  for (let i = 0; i < Math.ceil(site / 10); i++)
    await w.A.wallet.createAction({
      description: 'A site’s save',
      outputs: Array.from({ length: Math.min(10, site) }, () => ({
        lockingScript: w.externalScript(),
        satoshis: 1,
        outputDescription: 'marks a save',
        basket: SITE,
      })),
      options: { acceptDelayedBroadcast: false },
    });
  w.chain.mine();
  await w.prove('A');
  await w.sync('A');
};
const listed = async (d: Device) =>
  (await d.wallet.listOutputs({ basket: SITE, limit: 100 })).outputs.map((o) => o.outpoint).sort();

/**
 * B restores, and before its chain check has run it fills a backup that has nothing yet, as a device's first push to a
 * new backup does: its own page, held coins and all. The next device restores from that one.
 */
const filledByARestoredDevice = async () => {
  await w.sync('B');
  const page = await w.B.s.getSyncChunk({
    fromStorageIdentityKey: w.B.sik,
    toStorageIdentityKey: 'a new backup',
    identityKey: w.identityKey,
    maxItems: 10_000,
    maxRoughSize: 1e8,
    offsets: [
      ...['provenTx', 'outputBasket', 'outputTag', 'txLabel', 'transaction', 'output', 'txLabelMap', 'outputTagMap'],
      ...['certificate', 'certificateField', 'commission', 'provenTxReq'],
    ].map((name) => ({ name, offset: 0 })),
  } as never);
  let held = 0;
  for (const o of page.outputs ?? []) {
    const [b] = await w.backup.findOutputs({ partial: { txid: o.txid, vout: o.vout }, noScript: true });
    if (b.spendable && !o.spendable) held++;
    expect(o.updated_at).toEqual(b.updated_at); // the very same time: neither copy ever corrects the other
    await w.backup.updateOutput(b.outputId, { spendable: o.spendable, updated_at: o.updated_at });
  }
  await w.wipe('B');
  return held;
};

describe('coins a copy was still checking when it filled a backup', () => {
  test('are asked about by the next device restored from it, money and a site’s alike', async () => {
    await used();
    const before = await listed(w.A);
    expect(before.length).toBe(3);
    expect(await filledByARestoredDevice()).toBeGreaterThan(3);
    await w.sync('B');
    expect(await listed(w.B)).toEqual([]); // the site is shown none of its own until they are checked
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
    expect(await listed(w.B)).toEqual(before);
    // What it freed is written later than it was, so the backup hears of it: no later device meets it held.
    await w.sync('B');
    const free = async (s: Store) =>
      (await outs(s)).filter((o) => o.spendable).map((o) => `${o.txid}.${o.vout}`).sort(); // prettier-ignore
    expect(await free(w.backup as unknown as Store)).toEqual(await free(w.B.s));
  }, 60_000);

  test('one the chain calls spent stays spent, at once, and is never written again for the other copies', async () => {
    await used(0);
    const [coin] = (await outs(w.A.s)).filter((o) => o.spendable);
    w.chain.spentBy.set(`${coin.txid}.${coin.vout}`, 'cd'.repeat(32));
    await filledByARestoredDevice();
    await w.sync('B');
    const row = async () => (await outs(w.B.s)).find((o) => o.txid === coin.txid && o.vout === coin.vout)!;
    const was = await row();
    await w.admit(w.B);
    expect(await row()).toEqual(was);
    expect(await pendingAdmissions(store(), w.identityKey)).toEqual([]);
  }, 60_000);

  test('with no answer from the chain they wait, and are never counted', async () => {
    await used(0);
    await filledByARestoredDevice();
    await w.sync('B');
    w.fault('woc', '500', 500);
    w.fault('txo', '500', 500);
    await w.admit(w.B);
    expect(await shown()).toBe(0);
    expect(await progress()).toMatchObject({ done: 0 });
    w.chain.clearFaults();
    w.advance(HOUR);
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
  }, 60_000);

  test('are not said to be arriving: no copy calls them spendable', async () => {
    await used(0);
    await filledByARestoredDevice();
    await w.sync('B');
    const [u] = await w.B.s.findUsers({ partial: {} });
    const entries = await pendingAdmissions(store(), w.identityKey);
    expect(entries.length).toBeGreaterThan(0);
    expect(await arrivingFromAdmissions(w.B.s as never, u.userId, entries, { outpoints: [], spenders: [] })).toBe(0);
  }, 60_000);

  test('a device that was restored before this finds them again, but not one its own coin check set aside', async () => {
    await used();
    const before = await listed(w.A);
    await w.sync('B');
    await w.admit(w.B);
    // As the old restore left it: held, no spend, nothing on the list.
    for (const o of await outs(w.B.s))
      if (o.spendable) await w.B.s.updateOutput(o.outputId, { spendable: false, updated_at: o.updated_at });
    const mine = (await outs(w.B.s)).find((o) => o.spentBy == null && o.satoshis > 1000)!;
    const skip = new Set([`${mine.txid}.${mine.vout}`]);
    expect(await requeueHeldCoins(store(), w.identityKey, { skip })).toBeGreaterThan(3);
    await w.admit(w.B);
    expect(await listed(w.B)).toEqual(before);
    expect(await shown()).toBe(truth() - mine.satoshis);
    expect(await requeueHeldCoins(store(), w.identityKey, { skip })).toBe(0);
  }, 60_000);
});

test('a 1-sat change coin is money like any other: not taken for a token, and checked', async () => {
  await used(0);
  const [coin] = (await outs(w.A.s)).filter((o) => o.spendable && o.change);
  // A made-up payment to the same key, one satoshi.
  const { Script, Transaction } = await import('@bsv/sdk');
  const [full] = await w.A.s.findOutputs({ partial: { outputId: coin.outputId } });
  const tx = new Transaction();
  tx.addInput({ sourceTXID: 'ef'.repeat(32), sourceOutputIndex: 0, unlockingScript: Script.fromHex('') } as never);
  tx.addOutput({ satoshis: 1, lockingScript: Script.fromBinary(Array.from(full.lockingScript!)) });
  const txid = tx.id('hex');
  w.chain.accept(tx, { walletBroadcast: true });
  const [t] = await w.A.s.findTransactions({ partial: { transactionId: coin.transactionId }, noRawTx: true });
  const [p] = await w.A.s.findProvenTxs({ partial: { provenTxId: t.provenTxId } });
  const now = new Date();
  const provenTxId = await w.A.s.insertProvenTx({ ...p, provenTxId: 0, txid, rawTx: tx.toBinary(), updated_at: now });
  const transactionId = await w.A.s.insertTransaction({
    ...t,
    transactionId: 0,
    txid,
    provenTxId,
    reference: 'one satoshi',
    updated_at: now,
  });
  await w.A.s.insertOutput({ ...full, outputId: 0, transactionId, txid, vout: 0, satoshis: 1, updated_at: now });
  await w.sync('A');
  await w.sync('B');
  const row = async () => (await outs(w.B.s)).find((o) => o.txid === txid)!;
  expect(await row()).toMatchObject({ satoshis: 1, spendable: false });
  await w.admit(w.B);
  expect(await row()).toMatchObject({ satoshis: 1, spendable: true });
}, 60_000);

describe('the order and the speed of it', () => {
  test('money first, the biggest coin first, whatever else is waiting; many coins a request', async () => {
    await used(30);
    await w.sync('B');
    const asked: string[] = [];
    const look = w.B.verifier.look!;
    let requests = 0;
    w.B.verifier.look = async (ops) => {
      requests++;
      asked.push(...ops);
      return look(ops);
    };
    const one = w.chain.calls.woc;
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
    const rows = new Map((await outs(w.B.s)).map((o) => [`${o.txid}.${o.vout}`, o]));
    const sats = asked.flatMap((op) => rows.get(op) ?? []); // not what the wallet paid to someone else
    const money = sats.filter((o) => o.change);
    expect(sats.slice(0, money.length)).toEqual(money);
    expect(money.map((o) => o.satoshis)).toEqual(money.map((o) => o.satoshis).sort((a, b) => b - a));
    expect(asked.length).toBeGreaterThan(30);
    expect(requests).toBe(Math.ceil(asked.length / 20));
    expect(w.chain.calls.woc - one).toBe(requests); // nothing asked one by one
  }, 90_000);

  test('a coin the bulk lookup has no clean answer for is asked about on its own', async () => {
    await used(0);
    await w.sync('B');
    w.B.verifier.look = async () => new Map();
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
  }, 60_000);

  test('one it has never seen is not taken as unspent', async () => {
    await used(0);
    await w.sync('B');
    w.B.verifier.look = async (ops) => new Map(ops.map((op) => [op, { state: 'unknown' as const }]));
    await w.admit(w.B);
    expect(await shown()).toBe(0);
    expect(await progress()).toMatchObject({ waiting: true });
  }, 60_000);
});

test('how far the check has got: money only, until every one is settled', async () => {
  await used(5);
  await w.sync('B');
  const all = (await progress())!;
  expect(all.done).toBe(0);
  expect(all.total).toBe((await outs(w.A.s)).filter((o) => o.spendable && o.change).length);
  await import('../services/inboundSync').then((IS) =>
    IS.admitPending(store(), w.identityKey, w.B.verifier, { limit: 3 }),
  );
  expect(await progress()).toEqual({ done: 3, total: all.total });
  expect(await shown()).toBeLessThan(truth());
  await w.admit(w.B);
  expect(await progress()).toBeUndefined();
  expect(await shown()).toBe(truth());
}, 60_000);
