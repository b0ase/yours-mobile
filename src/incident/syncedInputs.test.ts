/**
 * A payment made on another device, and the coin it spends (comparing two devices of one account, 30 Dec 2026): it
 * arrives with its change while this device still counts the coin. The coin is marked spent from the payment's own bytes,
 * in the same sync, whatever the backup's row for the coin says.
 * The two-device sim: the wallet's own services over a stand-in chain and backup, no real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Script, Transaction } from '@bsv/sdk';
import { queuedSend } from '../services/repeatGuard';
import { resolveUnsent } from '../services/stuckSends';
import { _forgetPushMemory } from '../services/pushParents';
import {
  _forgetToMark,
  loadToMark,
  markInputs,
  markOldPaymentsOnce,
  noteToMark,
  OLD_PAYMENTS_MS,
} from '../services/spentByPayments';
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
const COIN = 100_000;
const row = async (d: { findOutputs: Device['s']['findOutputs'] }) =>
  (await d.findOutputs({ partial: {}, noScript: true })).find((o) => o.satoshis === COIN)!;
const shown = async (d: Device) => (await w.view(d)).shown;
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const both = async () => {
  for (const d of [w.A, w.B]) {
    await w.sync(d);
    await w.admit(d);
  }
};
/** Both devices count one coin of 100,000. */
const open = async (coins = [COIN]) => {
  w = await World.open({ seed: 5 });
  for (const c of coins) await w.receive('A', c);
  await both();
  await both();
  expect(await shown(w.B)).toBe(coins.reduce((a, b) => a + b, 0));
  w.advance(HOUR);
};
const pay = async (d: Device, sats: number): Promise<string> => {
  try {
    return (await w.send(d, sats)).txid;
  } catch (e) {
    if (!queuedSend(e)) throw e;
    return (e as { sendWithResults: { txid: string }[] }).sendWithResults[0].txid;
  }
};
const linked = async (txid: string) => {
  const [t] = await w.B.s.findTransactions({ partial: { txid } });
  const o = await row(w.B.s);
  return { spendable: o.spendable, byIt: o.spentBy != null && o.spentBy === t?.transactionId };
};

describe('a synced payment marks the coin it spends as it arrives', () => {
  /** Why the page's own row for the coin isn't merged: it is older than this device's, or was never sent. */
  const lost: Record<string, { before?: () => Promise<unknown>; after?: () => Promise<unknown> }> = {
    'this device wrote the coin since': {
      after: async () => w.B.s.updateOutput((await row(w.B.s)).outputId, { spendingDescription: 'looked at' }),
    },
    'a fast clock wrote it here before': {
      before: async () =>
        w.B.s.updateOutput((await row(w.B.s)).outputId, { updated_at: new Date(Date.now() + 2 * HOUR) }),
    },
    'the backup never had it': {
      after: async () =>
        w.backup.updateOutput((await row(w.backup)).outputId, {
          spendable: true,
          spentBy: undefined,
          updated_at: new Date(1),
        }),
    },
  };
  for (const [why, x] of Object.entries(lost))
    test(`${why}`, async () => {
      await open();
      await x.before?.();
      const p = await pay(w.A, 20_000);
      await w.sync('A');
      w.advance(10 * 60_000);
      await x.after?.();
      await w.sync('B');
      expect(await linked(p)).toEqual({ spendable: false, byIt: true });
      expect(await shown(w.B)).toBeLessThanOrEqual(truth()); // never both
      await w.admit(w.B);
      expect(await shown(w.B)).toBe(truth()); // without the coin check
    }, 60_000);

  test('a payment still on its way too, whose bytes come with its request; freed again if it is given up', async () => {
    await open();
    w.fault('broadcast', '500', 20);
    const p = await pay(w.A, 20_000);
    w.chain.clearFaults();
    await w.sync('A');
    w.advance(10 * 60_000);
    await w.B.s.updateOutput((await row(w.B.s)).outputId, { spendingDescription: 'looked at' });
    await w.sync('B');
    expect(await linked(p)).toEqual({ spendable: false, byIt: true });
    await w.giveUp('A', p);
    for (let i = 0; i < 4; i++) {
      await both();
      w.advance(1.1 * HOUR);
    }
    expect(await shown(w.B)).toBe(COIN);
  }, 60_000);

  test('not one cancelled here: its coin stays free when the payment’s rows come again', async () => {
    await open();
    w.fault('broadcast', '500', 20);
    const p = await pay(w.A, 20_000);
    w.chain.clearFaults();
    await both();
    w.offline.add(w.A.name);
    expect((await resolveUnsent(w.unsentDeps(w.B), p, 'cancel')).ok).toBe(true);
    const [t] = await w.backup.findTransactions({ partial: { txid: p } });
    await w.backup.updateTransaction(t.transactionId, { description: 'sent again', updated_at: new Date() });
    _forgetPushMemory();
    await w.sync('B');
    expect((await row(w.B.s)).spendable).toBe(true);
    expect((await w.statusOf('B', p)).tx).toBe('failed');
  }, 60_000);
});

/** A payment made on A that hasn't gone out yet, and its rows on the backup. */
const waiting = async () => {
  w.fault('broadcast', '500', 20);
  const p = await pay(w.A, 20_000);
  w.chain.clearFaults();
  await w.sync('A');
  w.advance(10 * 60_000);
  return p;
};
/** This device's row for the coin is later than the backup's will be. */
const written = async () => w.B.s.updateOutput((await row(w.B.s)).outputId, { spendingDescription: 'looked at' });
/** The coin counts here again: how the old build left it. */
const counted = async () => w.B.s.updateOutput((await row(w.B.s)).outputId, { spendable: true, spentBy: undefined });

describe('the payment is given up on where it was made: its coin comes back here', () => {
  const comesBack = async (p: string) => {
    await w.giveUp('A', p);
    for (let i = 0; i < 8; i++) {
      await both();
      await w.autoResync(w.B);
      w.advance(HOUR / 2);
    }
    expect((await w.statusOf('B', p)).tx).toBe('failed');
    expect(await shown(w.B)).toBe(truth());
    expect(truth()).toBe(COIN);
  };
  test('after a fast clock here lost the backup’s word on the coin', async () => {
    await open();
    await w.B.s.updateOutput((await row(w.B.s)).outputId, { updated_at: new Date(Date.now() + HOUR / 12) });
    const p = await waiting();
    await w.sync('B');
    expect(await linked(p)).toEqual({ spendable: false, byIt: true });
    await comesBack(p);
  }, 60_000);
  test('when the coin was wrong here from before', async () => {
    await open();
    const p = await waiting();
    await w.sync('B');
    await counted();
    w.advance(HOUR);
    await comesBack(p);
  }, 60_000);
  test('never on the backup’s word alone: the network has the payment, so the coin is spent', async () => {
    await open();
    const p = await pay(w.A, 20_000);
    await both();
    await counted();
    const [t] = await w.backup.findTransactions({ partial: { txid: p } });
    await w.backup.updateTransaction(t.transactionId, { status: 'failed', updated_at: new Date(Date.now() + 1000) });
    await w.sync('B');
    await w.admit(w.B);
    expect((await w.statusOf('B', p)).tx).toBe('unproven');
    expect(await linked(p)).toEqual({ spendable: false, byIt: true });
  }, 60_000);
});

test('a payment the backup already calls failed marks nothing', async () => {
  await open();
  const p = await waiting();
  await w.giveUp('A', p);
  await w.sync('A');
  await written();
  await w.sync('B');
  expect((await w.statusOf('B', p)).tx).toBe('failed');
  expect(await shown(w.B)).toBe(COIN);
}, 60_000);

test('an unconfirmed payment’s rows coming again don’t take back a coin freed here since', async () => {
  await open();
  const p = await pay(w.A, 20_000);
  await both();
  await counted(); // as the coin check does for a payment the network dropped
  const [t] = await w.backup.findTransactions({ partial: { txid: p } });
  await w.backup.updateTransaction(t.transactionId, { description: 'sent again', updated_at: new Date() });
  await w.sync('B');
  expect((await row(w.B.s)).spendable).toBe(true);
  // Confirmed: nothing left to doubt.
  w.chain.mine();
  await w.prove('A');
  await w.sync('A');
  w.advance(HOUR / 6);
  await w.sync('B');
  expect(await linked(p)).toEqual({ spendable: false, byIt: true });
}, 60_000);

describe('a coin a payment of this device’s own is using', () => {
  /** B's own payment holds the coin, unsent; A's goes out with the same coin and reaches B. */
  const contested = async () => {
    await open();
    w.offline.add(w.B.name);
    w.fault('broadcast', '500', 20);
    const mine = await pay(w.B, 30_000);
    w.chain.clearFaults();
    const theirs = await pay(w.A, 20_000);
    await w.sync('A');
    w.advance(HOUR / 6);
    w.offline.delete(w.B.name);
    await w.sync('B');
    expect(await linked(mine)).toEqual({ spendable: false, byIt: true }); // left to it
    return { mine, theirs };
  };
  test('goes to the synced payment when its own fails, never free in between', async () => {
    const { mine, theirs } = await contested();
    await w.giveUp('B', mine);
    expect(await linked(theirs)).toEqual({ spendable: false, byIt: true });
    await w.admit(w.B);
    expect(await shown(w.B)).toBe(truth());
  }, 60_000);
  test('also after the app was closed and opened', async () => {
    const { mine, theirs } = await contested();
    _forgetToMark();
    await loadToMark(w.B.sik, w.identityKey); // the wallet opens
    await w.giveUp('B', mine);
    expect(await linked(theirs)).toEqual({ spendable: false, byIt: true });
  }, 60_000);
  test('also when the backup wrongly called the synced one failed in between', async () => {
    const { mine, theirs } = await contested();
    const [t] = await w.backup.findTransactions({ partial: { txid: theirs } });
    await w.backup.updateTransaction(t.transactionId, { status: 'failed', updated_at: new Date(Date.now() + 1000) });
    await w.sync('B');
    await w.admit(w.B);
    await w.giveUp('B', mine);
    expect(await linked(theirs)).toEqual({ spendable: false, byIt: true });
  }, 60_000);
  test('comes free when both fail', async () => {
    await open();
    w.offline.add(w.B.name);
    w.fault('broadcast', '500', 40);
    const mine = await pay(w.B, 30_000);
    const theirs = await pay(w.A, 20_000);
    w.chain.clearFaults();
    await w.sync('A');
    w.advance(HOUR / 6);
    w.offline.delete(w.B.name);
    await w.sync('B');
    await w.giveUp('B', mine);
    await w.giveUp('A', theirs);
    for (let i = 0; i < 8; i++) {
      await both();
      w.advance(HOUR / 2);
    }
    expect(await shown(w.B)).toBe(COIN);
  }, 60_000);
});

test('the toolbox we ship frees only coins linked to the failed payment, not every coin its bytes name', async () => {
  await open();
  w.offline.add(w.B.name);
  w.fault('broadcast', '500', 20);
  const mine = await pay(w.B, 30_000);
  w.chain.clearFaults();
  const o = await row(w.B.s);
  const [m] = await w.B.s.findTransactions({ partial: { txid: mine } });
  expect(Transaction.fromBinary(Array.from(m.rawTx!)).inputs.map((i) => i.sourceTXID)).toContain(o.txid!);
  const theirs = await w.B.s.insertTransaction({
    ...m,
    transactionId: 0,
    txid: 'ab'.repeat(32),
    reference: 'synced in',
    status: 'unproven',
  });
  await w.B.s.updateOutput(o.outputId, { spendable: false, spentBy: theirs });
  _forgetToMark(); // no note: the toolbox alone
  await w.B.s.updateTransactionStatus('failed', m.transactionId);
  expect(await row(w.B.s)).toMatchObject({ spendable: false, spentBy: theirs });
}, 60_000);

test('the app closed between filing a payment and marking its coin: done at the next sync, once', async () => {
  await open();
  const p = await pay(w.A, 20_000);
  await w.sync('A');
  w.advance(HOUR / 6);
  await written();
  const s = w.B.s as unknown as { updateOutput: (...a: unknown[]) => Promise<unknown> };
  const update = s.updateOutput.bind(w.B.s);
  s.updateOutput = async (id, u, ...r) => {
    if ((u as { spentBy?: number }).spentBy != null) throw new Error('closed');
    return update(id, u, ...r);
  };
  await w.sync('B');
  expect((await w.statusOf('B', p)).tx).toBe('unproven');
  expect((await row(w.B.s)).spendable).toBe(true);
  s.updateOutput = update;
  _forgetToMark(); // a new start: only what was written down is left
  await w.sync('B');
  expect(await linked(p)).toEqual({ spendable: false, byIt: true });
  const after = await row(w.B.s);
  await w.sync('B');
  expect(await row(w.B.s)).toEqual(after);
  expect(await loadToMark(w.B.sik, w.identityKey)).toEqual({});
}, 60_000);

describe('once, for payments here before this was', () => {
  const kvOf = (kept: Record<string, unknown> = {}) => ({
    kept,
    get: async (k: string) => ({ [k]: kept[k] }),
    set: async (x: Record<string, unknown>) => void Object.assign(kept, x),
  });
  const once = (
    kv: ReturnType<typeof kvOf>,
    o: { stopped?: () => boolean; batch?: number; batchBytes?: number; turn?: () => void } = {},
  ) =>
    markOldPaymentsOnce({
      identityKey: w.identityKey,
      run: (fn) => {
        o.turn?.();
        return (
          w.B.sm as unknown as { runAsStorageProvider: <T>(f: (s: unknown) => Promise<T>) => Promise<T> }
        ).runAsStorageProvider(fn);
      },
      kv,
      stopped: o.stopped ?? (() => false),
      pause: async () => undefined,
      batch: o.batch,
      batchBytes: o.batchBytes,
    });
  const confirmed = async () => {
    w.chain.mine();
    await w.prove('A');
    await both();
    w.advance(HOUR);
    await w.prove('B');
  };
  const quiet = async <T>(f: () => Promise<T>) => {
    const had = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async () => (asked++, new Response('', { status: 404 }))) as unknown as typeof fetch;
    try {
      return await f();
    } finally {
      globalThis.fetch = had;
      expect(asked).toBe(0);
    }
  };

  test('marks a coin a confirmed payment spent, asks the network nothing, and never runs again', async () => {
    await open();
    const p = await pay(w.A, 20_000);
    await both();
    await confirmed();
    await counted();
    const kv = kvOf();
    expect(await quiet(() => once(kv))).toEqual({ finished: true, marked: 1 });
    expect(await linked(p)).toEqual({ spendable: false, byIt: true });
    expect(await shown(w.B)).toBe(truth());
    await counted();
    expect(await once(kv)).toEqual({ finished: true, marked: 0 });
  }, 60_000);

  test('leaves the coin of a payment that failed, or is still unconfirmed', async () => {
    await open();
    const p = await pay(w.A, 20_000);
    await both();
    await counted();
    expect((await once(kvOf())).marked).toBe(0); // unconfirmed
    const [t] = await w.B.s.findTransactions({ partial: { txid: p } });
    await w.B.s.updateTransaction(t.transactionId, { status: 'failed' });
    expect((await once(kvOf())).marked).toBe(0);
    expect((await row(w.B.s)).spendable).toBe(true);
  }, 60_000);

  test('leaves a coin a payment of its own is using', async () => {
    await open();
    const p = await pay(w.A, 20_000);
    await both();
    await confirmed();
    await counted();
    w.offline.add(w.B.name);
    const o = await row(w.B.s);
    const [t] = await w.B.s.findTransactions({ partial: { status: 'completed' }, noRawTx: true });
    const other = await w.B.s.insertTransaction({
      ...t,
      transactionId: 0,
      txid: undefined,
      provenTxId: undefined,
      reference: 'its own',
      status: 'unsigned',
    });
    await w.B.s.updateOutput(o.outputId, { spendable: false, spentBy: other });
    expect((await once(kvOf())).marked).toBe(0);
    expect((await row(w.B.s)).spentBy).toBe(other);
    // …and written down: should that one fail, the coin goes to the confirmed payment.
    _forgetToMark();
    await loadToMark(w.B.sik, w.identityKey);
    await w.B.s.updateTransactionStatus('failed', other);
    expect(await linked(p)).toEqual({ spendable: false, byIt: true });
  }, 60_000);

  test('stopped part way it isn’t done, and goes on from there next time', async () => {
    await open([COIN, 70_000]);
    await pay(w.A, 60_000);
    await both();
    await confirmed();
    await pay(w.A, 50_000);
    await both();
    await confirmed();
    const spent = (await w.B.s.findOutputs({ partial: {}, noScript: true })).filter((o) => o.spentBy != null);
    const by = new Set(spent.map((o) => o.spentBy));
    expect(by.size).toBe(2);
    for (const o of spent) await w.B.s.updateOutput(o.outputId, { spendable: true, spentBy: undefined });
    const kv = kvOf();
    let stop = false;
    const set = kv.set;
    kv.set = async (x) => {
      await set(x);
      if ((await left()) < spent.length) stop = true; // locked after the first payment that marked something
    };
    const left = async () =>
      (await w.B.s.findOutputs({ partial: {}, noScript: true })).filter(
        (o) => o.spendable && spent.some((x) => x.outputId === o.outputId),
      ).length;
    const first = await once(kv, { stopped: () => stop, batch: 1 });
    expect(first.finished).toBe(false);
    expect(await left()).toBeGreaterThan(0);
    stop = false;
    kv.set = set;
    const second = await once(kv, { batch: 1 });
    expect(second.finished).toBe(true);
    expect(first.marked + second.marked).toBe(spent.length);
    expect(await left()).toBe(0);
  }, 60_000);

  test('a turn ends once it has read enough bytes', async () => {
    await open([COIN, 70_000]);
    for (const n of [60_000, 50_000]) {
      await pay(w.A, n);
      await both();
      await confirmed();
    }
    const turns = async (batchBytes?: number) => {
      let n = 0;
      await once(kvOf(), { batchBytes, turn: () => n++ });
      return n;
    };
    const [few, each] = [await turns(), await turns(1)];
    expect(few).toBe(2); // the list, and all of them
    const [, ...rest] = await w.B.s.findTransactions({ partial: { status: 'completed' }, noRawTx: true });
    expect(each).toBe(2 + rest.length); // one payment a turn
  }, 60_000);

  test('token coins too; a payment older than 30 days not', async () => {
    await open();
    const { txid } = await w.receiveToken('B');
    const token = async () => (await w.B.s.findOutputs({ partial: {}, noScript: true })).find((o) => o.txid === txid)!;
    const tx = new Transaction();
    tx.addInput({ sourceTXID: txid, sourceOutputIndex: 0, unlockingScript: Script.fromHex('') } as never);
    tx.addOutput({ satoshis: 1, lockingScript: Script.fromHex(w.externalScript()) });
    const id = tx.id('hex');
    const [like] = await w.B.s.findTransactions({ partial: { txid }, noRawTx: true });
    const now = new Date();
    const provenTxId = await w.B.s.insertProvenTx({
      provenTxId: 0,
      created_at: now,
      updated_at: now,
      txid: id,
      height: 1,
      index: 0,
      merklePath: [],
      rawTx: tx.toBinary(),
      blockHash: id,
      merkleRoot: id,
    });
    const transactionId = await w.B.s.insertTransaction({
      ...like,
      transactionId: 0,
      txid: id,
      provenTxId,
      reference: 'sent elsewhere',
      status: 'completed',
      created_at: new Date(Date.now() - OLD_PAYMENTS_MS - HOUR),
    });
    expect((await token()).spendable).toBe(true);
    expect((await once(kvOf())).marked).toBe(0);
    await w.B.s.updateTransaction(transactionId, { created_at: now });
    expect((await once(kvOf())).marked).toBe(1);
    expect(await token()).toMatchObject({ spendable: false, spentBy: transactionId });
  }, 60_000);
});

test('the marking itself never touches the coin of a payment that has failed here', async () => {
  await open();
  const p = await pay(w.A, 20_000);
  await both();
  await counted();
  const [t] = await w.B.s.findTransactions({ partial: { txid: p } });
  await w.B.s.updateTransaction(t.transactionId, { status: 'failed' });
  expect(await markInputs(w.B.s as never, t.userId, p)).toEqual({ n: 0, held: [] });
  expect((await row(w.B.s)).spendable).toBe(true);
}, 60_000);

test('with no coin here nothing is written down, and the coins are looked for once, until one arrives', async () => {
  w = await World.open({ seed: 5 });
  const s = w.B.s;
  const find = s.findOutputs.bind(s);
  let looked = 0;
  s.findOutputs = async (a, ...r) => {
    if (a.partial.spendable === true) looked++;
    return find(a, ...r);
  };
  const page = (txid: string) =>
    noteToMark(s as never, w.identityKey, { transactions: [{ transactionId: 1, txid }] }, [1], true);
  await s.findOrInsertUser(w.identityKey);
  for (const c of ['a', 'b', 'c']) await page(c.repeat(64));
  expect(looked).toBe(1);
  expect(await loadToMark(w.B.sik, w.identityKey)).toEqual({});
  await w.receive('B', COIN);
  await page('d'.repeat(64));
  expect(Object.keys(await loadToMark(w.B.sik, w.identityKey))).toEqual(['d'.repeat(64)]);
}, 60_000);

/**
 * As it is today, whether the backup's own row for the coin or this marking linked it: the coin check looks again only at
 * coins it marked itself. A payment counted as sent or confirmed that the network doesn't have
 * keeps its coin here: services/unheardPayments.ts looks at those.
 */
for (const status of ['unproven', 'completed'])
  test(`the coin check does not free the coin of a payment held as ${status} that the network doesn’t have`, async () => {
    await open();
    const p = await pay(w.A, 20_000);
    await w.sync('A');
    w.advance(HOUR / 6);
    await w.sync('B');
    w.chain.drop(p);
    const [t] = await w.B.s.findTransactions({ partial: { txid: p } });
    await w.B.s.updateTransaction(t.transactionId, { status: status as never });
    for (let i = 0; i < 6; i++) {
      await both();
      await w.autoResync(w.B);
      w.advance(HOUR);
    }
    expect(truth()).toBe(COIN);
    expect(await linked(p)).toEqual({ spendable: false, byIt: true });
  }, 60_000);
