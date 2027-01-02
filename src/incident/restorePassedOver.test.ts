/**
 * A restore onto a new device (30 Dec 2026): coins passed over for good, money checked last, and a balance that looked
 * final before it was. The two-device sim: the wallet's own services over a stand-in chain and backup, no real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  admissionListFor,
  pendingAdmissions,
  requeueHeldCoins,
  verifyInboundChunk,
  type AdmitStore,
} from '../services/inboundSync';
import { arrivingFromAdmissions } from '../services/balanceTruth';
import { Beef } from '@bsv/sdk';
import { coinCheckLine } from '../utils/coinCheck';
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
const UNSENT = 3 * 60_000;
const SITE = 'a site’s own';
type Store = Device['s'];
const outs = async (s: Store) => (await s.findOutputs({ partial: {}, noScript: true })).filter((o) => o.basketId);
const shown = async () => (await w.view(w.B)).shown;
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const store = () => w.B.s as unknown as AdmitStore;
/** The coins' part of it: how long ago the whole wallet was last checked is sameBalance.test.ts's. */
const progress = async () => {
  const p = await w.unsureOnceRead(w.B);
  if (!p || p.done === p.total) return undefined;
  const { done, total, waiting, held, second } = p;
  return { done, total, ...(waiting && { waiting }), ...(held && { held }), ...(second && { second }) };
};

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

  test('created long ago, touched yesterday by another device’s repair, with no spender and unspent on both: freed at once', async () => {
    await used(0);
    w.advance(80 * 24 * HOUR);
    const [coin] = (await outs(w.A.s)).filter((o) => o.spendable && o.change);
    const find = async (s: Store) => (await outs(s)).find((o) => o.txid === coin.txid && o.vout === coin.vout)!;
    const yesterday = new Date(Date.now() - 24 * HOUR);
    for (const s of [w.A.s, w.backup as unknown as Store])
      await s.updateOutput((await find(s)).outputId, { spendable: false, spentBy: undefined, updated_at: yesterday });
    await w.sync('B');
    expect((await find(w.B.s)).spendable).toBe(false);
    await w.admit(w.B);
    expect((await find(w.B.s)).spendable).toBe(true);
    expect(await shown()).toBe(truth());
  }, 60_000);

  for (const status of ['failed', 'completed'])
    test(`a payment made this week spends it (${status} here): held until that is a week old, and it says so`, async () => {
      await used(0);
      const { Script, Transaction } = await import('@bsv/sdk');
      await w.sync('B');
      await w.admit(w.B);
      w.advance(30 * 24 * HOUR);
      const mine = (await outs(w.B.s)).find((o) => o.spendable && (o.satoshis ?? 0) > 1000)!;
      // Known here only by its own bytes: nothing links the coin to it. Never sent, and it still might be.
      const tx = new Transaction();
      tx.addInput({
        sourceTXID: mine.txid!,
        sourceOutputIndex: mine.vout,
        unlockingScript: Script.fromHex(''),
      } as never);
      tx.addOutput({ satoshis: 1, lockingScript: Script.fromHex('51') });
      const [like] = await w.B.s.findTransactions({ partial: { transactionId: mine.transactionId }, noRawTx: true });
      await w.B.s.insertTransaction({
        ...like,
        transactionId: 0,
        txid: tx.id('hex'),
        rawTx: tx.toBinary(),
        status: status as 'failed',
        provenTxId: undefined,
        reference: 'made on a lost device',
        created_at: new Date(Date.now()),
        updated_at: new Date(Date.now()),
      });
      await w.B.s.updateOutput(mine.outputId, { spendable: false, updated_at: new Date(0) });
      const row = async () => (await outs(w.B.s)).find((o) => o.outputId === mine.outputId)!;
      expect(await requeueHeldCoins(store(), w.identityKey)).toBeGreaterThan(0);
      await w.admit(w.B);
      expect((await row()).spendable).toBe(false);
      expect(await progress()).toMatchObject({ held: true });
      w.advance(6 * 24 * HOUR);
      // A repair touches the row: its week doesn't start again.
      await w.B.s.updateOutput(mine.outputId, { spendable: false, updated_at: new Date() });
      await w.admit(w.B);
      expect((await row()).spendable).toBe(false);
      w.advance(1.1 * 24 * HOUR);
      await w.admit(w.B);
      expect((await row()).spendable).toBe(true);
    }, 60_000);

  describe('one that came as used by a payment, the link dropped here', () => {
    /** B has the coin on file, held; a page from some copy then says `spentBy` 999 has it. */
    const page = async (o: { filed: boolean; spender?: object; when?: number }) => {
      await used(0);
      await w.sync('B');
      const [u] = await w.B.s.findUsers({ partial: {} });
      const coin = (await outs(w.B.s)).find((x) => !x.spendable && x.spentBy == null && x.change)!;
      const [t] = await w.B.s.findTransactions({ partial: { transactionId: coin.transactionId }, noRawTx: true });
      const [full] = await w.B.s.findOutputs({ partial: { outputId: coin.outputId } });
      const report = await verifyInboundChunk(
        w.B.s as never,
        { identityKey: w.identityKey, fromStorageIdentityKey: 'some copy' } as never,
        {
          fromStorageIdentityKey: 'some copy',
          userIdentityKey: w.identityKey,
          outputBaskets: await w.B.s.findOutputBaskets({ partial: {} }),
          transactions: [
            { ...t, transactionId: 901, userId: u.userId },
            ...(o.spender
              ? [{ ...t, transactionId: 999, reference: 'r999', txid: 'ee'.repeat(32), ...o.spender }]
              : []),
          ],
          outputs: [
            {
              ...full,
              outputId: 902,
              transactionId: 901,
              vout: o.filed ? full.vout : 77,
              spendable: false,
              spentBy: 999,
              updated_at: new Date(Date.now() + (o.when ?? HOUR)),
            },
          ],
        } as never,
        w.B.verifier,
      );
      return { report, op: `${coin.txid}.${o.filed ? coin.vout : 77}`, coin };
    };

    for (const filed of [true, false])
      test(`written down: a coin this device ${filed ? 'has on file' : 'has never seen'}, a payment it has no copy of`, async () => {
        const { report, op } = await page({ filed });
        expect(report.linksDropped).toBe(1);
        expect(report.usedBy).toEqual([{ op, by: 'some copy:999', payment: undefined }]);
        expect(report.admissions.some((a) => a.kind === 'coin' && `${a.txid}.${a.vout}` === op)).toBe(false);
      }, 60_000);

    test('written down too when the page changes nothing here, and for a payment it knows, by when that was made', async () => {
      expect((await page({ filed: true, when: -1000 * HOUR })).report.usedBy?.length).toBe(1);
      w.close();
      const made = new Date(Date.now() - 2 * HOUR);
      const { report, op } = await page({ filed: true, spender: { status: 'failed', created_at: made } });
      expect(report.usedBy).toEqual([
        { op, by: 'some copy:999', txid: 'ee'.repeat(32), payment: 'r999', made: made.getTime() },
      ]);
      expect(report.told).toContainEqual({ by: 'some copy:999', txid: 'ee'.repeat(32), failed: true });
      w.close();
      expect((await page({ filed: false, spender: { status: 'completed' } })).report.usedBy).toBeUndefined();
    }, 60_000);

    test('it then waits a week from that, whatever else says it is unspent', async () => {
      const { op, coin } = await page({ filed: true });
      const list = admissionListFor(w.B.s.getSettings().storageIdentityKey);
      await list.setNote(w.identityKey, `linked|${op}|some copy:999||`, Date.now());
      for (const e of await list.list(w.identityKey)) await list.put({ ...e, quiet: true } as never);
      const free = async () => (await outs(w.B.s)).find((o) => o.outputId === coin.outputId)!.spendable;
      await w.admit(w.B);
      expect(await free()).toBe(false);
      w.advance(7.1 * 24 * HOUR);
      await w.admit(w.B);
      expect(await free()).toBe(true);
    }, 60_000);

    test('a page that comes through a sync leaves its note, once', async () => {
      await used(0);
      const coin = (await outs(w.A.s)).find((o) => o.spendable && o.change)!;
      const [b] = await w.backup.findOutputs({ partial: { txid: coin.txid, vout: coin.vout }, noScript: true });
      const [t] = await w.backup.findTransactions({ partial: { transactionId: b.transactionId } });
      const made = new Date(Date.now() - 24 * HOUR);
      const by = await w.backup.insertTransaction({
        ...t,
        transactionId: 0,
        txid: 'ee'.repeat(32),
        reference: 'made on a lost device',
        status: 'failed',
        provenTxId: undefined,
        rawTx: [1, 2, 3], // unreadable
        inputBEEF: undefined,
        created_at: made,
      });
      await w.backup.updateOutput(b.outputId, { spendable: false, spentBy: by });
      await w.sync('B');
      const notes = await admissionListFor(w.B.s.getSettings().storageIdentityKey).notes(w.identityKey);
      const mine = [...notes].filter(([n]) => n.startsWith(`linked|${coin.txid}.${coin.vout}|`));
      expect(mine.map(([n, at]) => [n.endsWith(`|${'ee'.repeat(32)}|made on a lost device`), at])).toEqual([
        [true, made.getTime()],
      ]);
      const free = async () => (await outs(w.B.s)).find((o) => o.txid === coin.txid && o.vout === coin.vout)!.spendable;
      await requeueHeldCoins(store(), w.identityKey);
      await w.admit(w.B);
      expect(await free()).toBe(false);
      w.advance(6.1 * 24 * HOUR);
      await w.admit(w.B);
      expect(await free()).toBe(true);
    }, 60_000);

    for (const date of ['no date', 'a date a year ahead'])
      test(`a payment with ${date}: held a week from when it was first seen here, not for ever`, async () => {
        const { Script, Transaction } = await import('@bsv/sdk');
        await used(0);
        await w.sync('B');
        await w.admit(w.B);
        w.advance(30 * 24 * HOUR);
        const mine = (await outs(w.B.s)).find((o) => o.spendable && o.change)!;
        const tx = new Transaction();
        tx.addInput({
          sourceTXID: mine.txid!,
          sourceOutputIndex: mine.vout,
          unlockingScript: Script.fromHex(''),
        } as never);
        tx.addOutput({ satoshis: 1, lockingScript: Script.fromHex('51') });
        const ahead = date === 'no date' ? undefined : new Date(Date.now() + 365 * 24 * HOUR);
        const find = w.B.s.findTransactions.bind(w.B.s);
        const [like] = await find({ partial: { transactionId: mine.transactionId }, noRawTx: true });
        const id = await w.B.s.insertTransaction({
          ...like,
          transactionId: 0,
          txid: tx.id('hex'),
          rawTx: tx.toBinary(),
          status: 'failed',
          provenTxId: undefined,
          reference: 'no date',
        });
        w.B.s.findTransactions = async (a) =>
          (await find(a)).map((t) => (t.transactionId === id ? { ...t, created_at: ahead as never } : t));
        await w.B.s.updateOutput(mine.outputId, { spendable: false });
        await requeueHeldCoins(store(), w.identityKey);
        const free = async () => (await outs(w.B.s)).find((o) => o.outputId === mine.outputId)!.spendable;
        for (let day = 0; day < 7; day++) {
          await w.admit(w.B);
          expect([day, await free()]).toEqual([day, false]);
          expect(await progress()).toMatchObject({ held: true });
          w.advance(24 * HOUR);
        }
        w.advance(HOUR);
        await w.admit(w.B);
        expect(await free()).toBe(true);
        // Its note stays while the payment is here, and goes once it is not, a month on.
        const list = admissionListFor(w.B.s.getSettings().storageIdentityKey);
        const noted = async () =>
          [...(await list.notes(w.identityKey)).keys()].filter((n) => n.startsWith('undated|')).length;
        const again = async () => {
          w.advance(31 * 24 * HOUR);
          await w.B.s.updateOutput(mine.outputId, { spendable: false });
          await requeueHeldCoins(store(), w.identityKey);
          await w.admit(w.B);
        };
        await again();
        expect([await noted(), await free()]).toEqual([1, true]);
        const all = w.B.s.findTransactions;
        w.B.s.findTransactions = async (a) => (await all(a)).filter((t) => t.transactionId !== id);
        await again();
        expect([await noted(), await free()]).toEqual([0, true]);
      }, 60_000);

    test('a payment whose bytes can’t be read: what its input BEEF carries is held', async () => {
      await used(0);
      await w.sync('B');
      await w.admit(w.B);
      const mine = (await outs(w.B.s)).find((o) => o.spendable && o.change)!;
      const beef = new Beef();
      beef.mergeTransaction(w.chain.txs.get(mine.txid!)!.tx);
      const [like] = await w.B.s.findTransactions({ partial: { transactionId: mine.transactionId }, noRawTx: true });
      await w.B.s.insertTransaction({
        ...like,
        transactionId: 0,
        txid: 'ab'.repeat(32),
        rawTx: [1, 2, 3],
        inputBEEF: beef.toBinary(),
        status: 'failed',
        provenTxId: undefined,
        reference: 'unreadable',
        created_at: new Date(Date.now()),
      });
      await w.B.s.updateOutput(mine.outputId, { spendable: false });
      await requeueHeldCoins(store(), w.identityKey);
      await w.admit(w.B);
      expect((await outs(w.B.s)).find((o) => o.outputId === mine.outputId)!.spendable).toBe(false);
      expect(await progress()).toMatchObject({ held: true });
    }, 60_000);
  });

  test('a restore keeps the date a payment was made: that is what a week is counted from', async () => {
    await used(0);
    const [t] = await w.A.s.findTransactions({ partial: { status: 'completed' }, noRawTx: true });
    const made = new Date(Date.now() - 3 * 24 * HOUR);
    const [b] = await w.backup.findTransactions({ partial: { txid: t.txid } });
    await w.backup.updateTransaction(b.transactionId, { created_at: made });
    await w.sync('B');
    const [r] = await w.B.s.findTransactions({ partial: { txid: t.txid }, noRawTx: true });
    expect(new Date(r.created_at).getTime()).toBe(made.getTime());
  }, 60_000);

  test('one that came linked to a payment is not asked about this way: that payment’s own give-up does it', async () => {
    await used(0);
    w.advance(8 * 24 * HOUR);
    const [coin] = (await outs(w.A.s)).filter((o) => o.spendable && o.change);
    const [b] = await w.backup.findOutputs({ partial: { txid: coin.txid, vout: coin.vout }, noScript: true });
    const [t] = await w.backup.findTransactions({ partial: { transactionId: b.transactionId } });
    const by = await w.backup.insertTransaction({
      ...t,
      transactionId: 0,
      txid: 'ee'.repeat(32),
      reference: 'not known to be sent',
      status: 'failed',
      provenTxId: undefined,
    });
    await w.backup.updateOutput(b.outputId, { spendable: false, spentBy: by });
    await w.sync('B');
    const list = await pendingAdmissions(store(), w.identityKey);
    expect(list.some((e) => e.kind === 'coin' && e.txid === coin.txid && e.vout === coin.vout)).toBe(false);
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

describe('a payment another device has begun and not signed (review of #818)', () => {
  /** A begins a two-step payment; its rows reach the backup; B is restored from it. */
  const begun = async (what: 'money' | 'item', before?: () => Promise<void>) => {
    await used(what === 'item' ? 1 : 0);
    const item = (await outs(w.A.s)).find((o) => o.satoshis === 1);
    const beef = new Beef();
    if (item) {
      const t = w.chain.txs.get(item.txid!)!;
      beef.mergeRawTx(t.raw, beef.mergeBump(w.chain.merklePath(item.txid!)!));
    }
    await w.A.wallet.createAction({
      description: 'A two-step payment',
      ...(item && {
        inputs: [{ outpoint: `${item.txid}.${item.vout}`, inputDescription: 'the save', unlockingScriptLength: 108 }],
        inputBEEF: beef.toBinary(),
      }),
      outputs: [{ lockingScript: w.externalScript(), satoshis: 30_000, outputDescription: 'payment' }],
      options: { signAndProcess: false, acceptDelayedBroadcast: false },
    });
    const [t] = await w.A.s.findTransactions({ partial: { status: 'unsigned' }, noRawTx: true });
    const uses = new Set(
      (await outs(w.A.s)).filter((o) => o.spentBy === t.transactionId).map((o) => `${o.txid}.${o.vout}`),
    );
    if (item) expect(uses.has(`${item.txid}.${item.vout}`)).toBe(true);
    w.advance(UNSENT); // an unsigned payment stays on its own device for two minutes
    await w.sync('A');
    await before?.();
    await w.sync('B');
    return uses;
  };
  const freed = async (uses: Set<string>) =>
    (await outs(w.B.s)).filter((o) => o.spendable && uses.has(`${o.txid}.${o.vout}`)).length;

  for (const what of ['money', 'item'] as const)
    test(`the ${what === 'money' ? 'coins' : 'item of a site’s'} it uses stay held on a restored device`, async () => {
      const uses = await begun(what);
      expect(uses.size).toBeGreaterThan(0);
      await w.admit(w.B);
      expect(await freed(uses)).toBe(0);
      await requeueHeldCoins(store(), w.identityKey);
      await w.admit(w.B);
      expect(await freed(uses)).toBe(0);
    }, 60_000);

  for (const unclear of [false, true])
    test(`given up on there: its coins come back here at the next look${unclear ? ', though the first look got no clear answer' : ''}`, async () => {
      const uses = await begun('money');
      const v = w.B.verifier;
      const { look, spent } = v;
      await requeueHeldCoins(store(), w.identityKey);
      if (unclear) {
        v.look = async () => new Map();
        v.spent = async () => ({ state: 'unclear' });
        await w.admit(w.B);
        Object.assign(v, { look, spent });
        w.advance(HOUR);
      }
      await w.admit(w.B);
      expect(await freed(uses)).toBe(0);
      const [t] = await w.A.s.findTransactions({ partial: { status: 'unsigned' }, noRawTx: true });
      await w.A.wallet.abortAction({ reference: t.reference });
      w.advance(HOUR);
      await w.sync('A');
      await w.sync('B');
      await w.admit(w.B);
      expect(await freed(uses)).toBe(uses.size);
    }, 60_000);

  /** A gives its unsigned payment up, and the backup hears of it. */
  const givenUp = async () => {
    const [t] = await w.A.s.findTransactions({ partial: { status: 'unsigned' }, noRawTx: true });
    await w.A.wallet.abortAction({ reference: t.reference });
    w.advance(HOUR);
    await w.sync('A');
  };
  const list = () => admissionListFor(w.B.s.getSettings().storageIdentityKey);
  const coinOf = (k: string) => ({ kind: 'coin' as const, txid: k.slice(0, 64), vout: Number(k.slice(65)) });
  const checkHeld = async () => {
    await requeueHeldCoins(store(), w.identityKey);
    await w.admit(w.B);
  };

  test('begun after the restore, before this device has checked its coins: held (Y1)', async () => {
    await used(0);
    await w.sync('B'); // restored, its coins still to be checked
    const starts = [
      () =>
        w.A.wallet.createAction({
          description: 'Unsigned',
          outputs: [{ lockingScript: w.externalScript(), satoshis: 5_000, outputDescription: 'payment' }],
          options: { signAndProcess: false, acceptDelayedBroadcast: false },
        }),
      () => w.storePay('A', 5_000),
      () => w.sendDelayed('A', 5_000),
    ];
    for (const start of starts) await start();
    const uses = new Set(
      (await outs(w.A.s)).filter((o) => !o.spendable && o.spentBy != null).map((o) => `${o.txid}.${o.vout}`),
    );
    expect(uses.size).toBeGreaterThan(2);
    w.advance(UNSENT);
    await w.sync('A');
    await w.sync('B');
    await w.admit(w.B);
    expect(await freed(uses)).toBe(0);
  }, 60_000);

  for (const when of ['look', 'second'] as const)
    test(`a link that arrives while the coins are being checked (${when} source) is seen before any is freed`, async () => {
      await used(0);
      if (when === 'second') await filledByARestoredDevice();
      await w.sync('B');
      const v = w.B.verifier;
      const real = v[when]!;
      let uses = new Set<string>();
      v[when] = (async (ops: string[]) => {
        v[when] = real as never;
        const said = await real(ops);
        await w.A.wallet.createAction({
          description: 'Unsigned',
          outputs: [{ lockingScript: w.externalScript(), satoshis: 75_000, outputDescription: 'payment' }],
          options: { signAndProcess: false, acceptDelayedBroadcast: false },
        });
        uses = new Set(
          (await outs(w.A.s)).filter((o) => o.spentBy != null && !o.spendable).map((o) => `${o.txid}.${o.vout}`),
        );
        w.advance(UNSENT);
        await w.sync('A');
        await w.sync('B');
        return said;
      }) as never;
      await w.admit(w.B);
      expect(uses.size).toBeGreaterThan(0);
      expect(await freed(uses)).toBe(0);
    }, 60_000);

  test('a third device that never knew of it frees the coin and writes it newer: still held (Y3)', async () => {
    const uses = await begun('money');
    await checkHeld();
    w.advance(HOUR);
    for (const k of uses) {
      const { txid, vout } = coinOf(k);
      const [b] = await w.backup.findOutputs({ partial: { txid, vout }, noScript: true });
      const updated_at = new Date(Date.now());
      await w.backup.updateOutput(b.outputId, { spendable: true, spentBy: undefined, updated_at });
    }
    for (let i = 0; i < 3; i++) {
      await w.sync('B');
      await checkHeld();
      expect(await freed(uses)).toBe(0);
      w.advance(6 * HOUR);
    }
  }, 60_000);

  test('a copy that is behind, with no word of the payment, says spendable: still held, to the end of the week', async () => {
    const uses = await begun('money');
    await checkHeld();
    await list().add(
      w.identityKey,
      [...uses].map((k) => ({ ...coinOf(k), from: ['a copy that is behind'] })),
      Date.now(),
    );
    await w.admit(w.B);
    expect(await freed(uses)).toBe(0);
    expect(await progress()).toMatchObject({ held: true });
  }, 60_000);

  test('two copies link it, one has it as failed and the other still going: held', async () => {
    const uses = await begun('money');
    const [t] = await w.A.s.findTransactions({ partial: { status: 'unsigned' }, noRawTx: true });
    for (const k of uses) await list().setNote(w.identityKey, `linked|${k}|another copy:7||${t.reference}`, Date.now());
    await checkHeld();
    await givenUp();
    await w.sync('B');
    await w.admit(w.B);
    expect(await freed(uses)).toBe(0);
  }, 60_000);

  test('failed, then going again in the same copy: held again', async () => {
    const uses = await begun('money');
    await checkHeld();
    await givenUp();
    await w.sync('B');
    const [t] = await w.backup.findTransactions({ partial: { status: 'failed' }, noRawTx: true });
    w.advance(HOUR);
    await w.backup.updateTransaction(t.transactionId, { status: 'sending', updated_at: new Date(Date.now()) });
    await w.sync('B');
    await w.admit(w.B);
    expect(await freed(uses)).toBe(0);
  }, 60_000);

  for (const here of [true, false])
    test(`a payment made ${here ? 'and cancelled on this device: its coin is not held' : 'elsewhere, failed in this device’s own row alone: held'}`, async () => {
      await used(0);
      await w.sync('B');
      await w.admit(w.B);
      const { txid, inputs } = await w.storePay('B', 5_000);
      await w.abortTxid('B', txid);
      expect((await w.statusOf('B', txid)).tx).toBe('failed');
      if (!here) w.B.verifier.madeHere = () => false;
      const k = inputs[0];
      const row = (await outs(w.B.s)).find((o) => `${o.txid}.${o.vout}` === k)!;
      await w.B.s.updateOutput(row.outputId, { spendable: false });
      await list().setNote(w.identityKey, `linked|${k}|a copy:3|${txid}|`, Date.now());
      await checkHeld();
      expect(await freed(new Set([k]))).toBe(here ? 1 : 0);
    }, 60_000);

  test('known to the copy by its reference alone, with no bytes at all: held for the week', async () => {
    const uses = await begun('money', async () => {
      const [t] = await w.backup.findTransactions({ partial: { status: 'unsigned' } });
      expect(t.txid ?? null).toBe(null);
      const raw = t as { rawTx?: number[]; inputBEEF?: number[] };
      delete raw.rawTx;
      delete raw.inputBEEF;
      await w.backup.updateTransaction(t.transactionId, { inputBEEF: undefined, rawTx: undefined });
    });
    // The payment isn't filed here (services/plansOnPage.ts): its coins are held all the same.
    expect(await w.B.s.findTransactions({ partial: { status: 'unsigned' } })).toEqual([]);
    for (let day = 0; day < 6; day++) {
      await requeueHeldCoins(store(), w.identityKey);
      await w.admit(w.B);
      expect(await freed(uses)).toBe(0);
      w.advance(24 * HOUR);
    }
  }, 60_000);
});

describe('what "not spent" is worth (review of #818)', () => {
  const restored = async () => {
    await used(0);
    await w.sync('B');
    return w.B.verifier;
  };

  test('many-at-once "unspent" for a transaction the chain has never seen: held, and asked once a transaction', async () => {
    const v = await restored();
    v.rootStands = async () => false; // the copy's proofs are made up
    v.look = async (ops) => new Map(ops.map((op) => [op, { state: 'unspent' as const }]));
    const asked: string[] = [];
    v.txKnown = async (txid) => (asked.push(txid), 'unknown');
    await w.admit(w.B);
    expect(await shown()).toBe(0);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked).size).toBe(asked.length);
  }, 60_000);

  test('proven in a block by its header: not asked about again; no headers to be had: asked about', async () => {
    const v = await restored();
    const known = v.txKnown!;
    let asked = 0;
    v.txKnown = async (txid) => (asked++, known(txid));
    await w.admit(w.B);
    expect([asked, await shown()]).toEqual([0, truth()]);
    await w.wipe('B');
    await w.sync('B');
    const again = w.B.verifier;
    again.rootStands = async () => Promise.reject(new Error('offline'));
    const real = again.txKnown!;
    again.txKnown = async (txid) => (asked++, real(txid));
    await w.admit(w.B);
    expect(asked).toBeGreaterThan(0);
    expect(await shown()).toBe(truth());
  }, 60_000);

  test('a coin no copy calls spendable is freed only when both sources call it unspent', async () => {
    for (const said of ['spent', 'nothing', 'unspent'] as const) {
      await used(0);
      await filledByARestoredDevice();
      await w.sync('B');
      const op = (await outs(w.B.s))
        .filter((o) => !o.spendable && o.spentBy == null)
        .map((o) => `${o.txid}.${o.vout}`)[0];
      const real = w.B.verifier.second!;
      w.B.verifier.second = async (ops) => {
        const m = await real(ops);
        if (said === 'spent') m.set(op, { state: 'spent', by: 'ab'.repeat(32) });
        if (said === 'nothing') m.delete(op);
        return m;
      };
      await w.admit(w.B);
      const row = (await outs(w.B.s)).find((o) => `${o.txid}.${o.vout}` === op)!;
      expect([said, row.spendable]).toEqual([said, said === 'unspent']);
      if (said !== 'unspent') w.close();
    }
  }, 90_000);

  test('one source wrong, the other says spent: a copy saying spendable later does not switch the second one off', async () => {
    await used(0);
    await w.sync('B');
    await w.admit(w.B);
    const c = (await outs(w.B.s)).find((o) => o.spendable && o.change)!;
    const op = `${c.txid}.${c.vout}`;
    await w.B.s.updateOutput(c.outputId, { spendable: false });
    w.chain.spentBy.set(op, 'cd'.repeat(32));
    const v = w.B.verifier;
    const look = v.look!;
    v.look = async (ops) => {
      const said = await look(ops);
      if (said.has(op)) said.set(op, { state: 'unspent' });
      return said;
    };
    const free = async () => (await outs(w.B.s)).find((o) => o.outputId === c.outputId)!.spendable;
    await requeueHeldCoins(store(), w.identityKey);
    await w.admit(w.B);
    expect(await free()).toBe(false);
    w.advance(HOUR);
    const [b] = await w.backup.findOutputs({ partial: { txid: c.txid, vout: c.vout }, noScript: true });
    await w.backup.updateOutput(b.outputId, { spendable: true, updated_at: new Date(Date.now()) });
    await w.sync('B');
    expect((await pendingAdmissions(store(), w.identityKey)).length).toBeGreaterThan(0);
    await w.admit(w.B);
    expect(await free()).toBe(false);
  }, 60_000);

  test('only the second source is missing: said as a second check for as long as that is so, and freed when it answers', async () => {
    await used(0);
    await filledByARestoredDevice();
    await w.sync('B');
    const v = w.B.verifier;
    const second = v.second!;
    v.second = async () => new Map();
    await w.admit(w.B);
    expect(await progress()).toMatchObject({ second: true });
    expect(coinCheckLine(await progress())).toContain('waiting for a second check');
    for (let h = 0; h < 40; h += 4) {
      w.advance(4 * HOUR);
      await w.admit(w.B);
    }
    expect(await progress()).toMatchObject({ second: true });
    expect(await shown()).toBe(0);
    v.second = second;
    w.advance(7 * HOUR);
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
  }, 60_000);

  test('a big coin with no proof does not go ahead of the money proven in a block', async () => {
    await used(0);
    await w.receive('A', 500_000);
    await w.sync('A');
    await w.sync('B');
    const fake = (await outs(w.B.s)).find((o) => o.satoshis === 500_000)!.txid;
    const stands = w.B.verifier.rootStands!;
    w.B.verifier.rootStands = async (root, height) => root !== fake && stands(root, height); // its proof is made up
    const asked: string[] = [];
    const look = w.B.verifier.look!;
    w.B.verifier.look = async (ops) => (asked.push(...ops), look(ops));
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
    const rows = (await outs(w.B.s)).filter((o) => asked.includes(`${o.txid}.${o.vout}`));
    const at = (o: { txid?: string | null; vout: number }) => asked.indexOf(`${o.txid}.${o.vout}`);
    const big = rows.find((o) => o.satoshis === 500_000)!;
    const others = rows.filter((o) => o !== big);
    expect(others.length).toBeGreaterThan(3);
    for (const o of others) expect(at(o)).toBeLessThan(at(big));
  }, 60_000);

  test('never seen by the chain, said twice an hour apart: no longer counted as on its way, and still found if it turns up', async () => {
    const v = await restored();
    const look = v.look!;
    v.look = async (ops) => new Map(ops.map((op) => [op, { state: 'unknown' as const }]));
    await w.admit(w.B);
    expect(await progress()).toMatchObject({ waiting: true });
    w.advance(HOUR / 2);
    await w.admit(w.B);
    expect(await progress()).toMatchObject({ waiting: true });
    w.advance(HOUR);
    await w.admit(w.B);
    expect(await progress()).toBeUndefined();
    const [u] = await w.B.s.findUsers({ partial: {} });
    const entries = await pendingAdmissions(store(), w.identityKey);
    expect(entries.length).toBeGreaterThan(0);
    expect(await arrivingFromAdmissions(w.B.s as never, u.userId, entries, { outpoints: [], spenders: [] })).toBe(0);
    v.look = look;
    w.advance(7 * HOUR);
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
  }, 60_000);
});

test('a wallet that is not restoring, a held money coin of a payment the network never saw: ten days, no line for ever', async () => {
  await used(0);
  await w.sync('B');
  await w.admit(w.B);
  const mine = (await outs(w.B.s)).find((o) => o.spendable && o.change)!;
  const [t] = await w.B.s.findTransactions({ partial: { transactionId: mine.transactionId }, noRawTx: true });
  const [full] = await w.B.s.findOutputs({ partial: { outputId: mine.outputId } });
  const { Script, Transaction } = await import('@bsv/sdk');
  const tx = new Transaction();
  tx.addInput({ sourceTXID: 'cd'.repeat(32), sourceOutputIndex: 0, unlockingScript: Script.fromHex('') } as never);
  tx.addOutput({ satoshis: 700, lockingScript: Script.fromBinary(Array.from(full.lockingScript!)) });
  const txid = tx.id('hex');
  const transactionId = await w.B.s.insertTransaction({
    ...t,
    transactionId: 0,
    txid,
    rawTx: tx.toBinary(),
    provenTxId: undefined,
    reference: 'never seen',
  });
  await w.B.s.insertOutput({ ...full, outputId: 0, transactionId, txid, vout: 0, satoshis: 700, spendable: false });
  const before = await shown();
  let said = 0;
  for (let h = 0; h < 240; h += 2) {
    if (h % 6 === 0) await requeueHeldCoins(store(), w.identityKey);
    await w.admit(w.B);
    if (await progress()) said = h;
    w.advance(2 * HOUR);
  }
  expect(said).toBeLessThanOrEqual(2);
  expect(await shown()).toBe(before);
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
