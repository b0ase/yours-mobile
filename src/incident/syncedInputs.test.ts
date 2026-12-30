/**
 * A payment made on another device, and the coin it spends (comparing two devices of one account, 30 Dec 2026): it
 * arrives with its change while this device still counts the coin. The coin is marked spent from the payment's own bytes,
 * in the same sync, whatever the backup's row for the coin says.
 * The two-device sim: the wallet's own services over a stand-in chain and backup, no real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { queuedSend } from '../services/repeatGuard';
import { resolveUnsent } from '../services/stuckSends';
import { _forgetPushMemory } from '../services/pushParents';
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
const open = async () => {
  w = await World.open({ seed: 5 });
  await w.receive('A', COIN);
  await both();
  await both();
  expect(await shown(w.B)).toBe(COIN);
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
