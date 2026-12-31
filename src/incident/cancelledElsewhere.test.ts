/**
 * What one device decides about a payment another device made (three-device test, 30 Dec 2026):
 *  - a payment the network dropped, and its device gave up on, never goes out again under a payment made here;
 *  - a cancel pressed on a device that didn't make the payment stays on that device: its maker may still send it, so no
 *    other device may free the coins;
 *  - a coin the index says the payment itself spent proves the payment is known, so it isn't given up on.
 * The two-device sim with a third device: the wallet's own services over a stand-in chain and backup, no real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { P2PKH, Script, Transaction, type KeyDeriver } from '@bsv/sdk';
import { recheckInputs } from '../services/paymentInputs';
import { queuedSend } from '../services/repeatGuard';
import { noteCancelledHere, withoutLocalCancels, type SyncPage } from '../services/localCancel';
import { _forgetPushMemory } from '../services/pushParents';
import { passTx } from '../services/pushPassStore';
import {
  ELSEWHERE_CANCELLED,
  ELSEWHERE_CANCELLED_LATER,
  resolveUnsent,
  unsentOutcomeText,
} from '../services/stuckSends';
import { teardownSim, World, type Device } from '../testing/twoDeviceSim/world';
import { installFastFakeIdb, uninstallFastFakeIdb } from '../testing/fastFakeIdb';

let w: World;
const realFetch = globalThis.fetch;
const [warn, log] = [console.warn, console.log];
beforeAll(async () => {
  // fake-indexeddb keeps every transaction a store ever ran and scans them all for each new one: over the hundred-odd
  // syncs of a three-device week that scan was most of the time. Patched as on a real IndexedDB (testing/fastFakeIdb).
  await installFastFakeIdb();
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
afterEach(() => w.close());
afterAll(async () => {
  globalThis.fetch = realFetch;
  Object.assign(console, { warn, log });
  teardownSim();
  await uninstallFastFakeIdb(); // the next file in this process gets fake-indexeddb as it ships
});
const HOUR = 3_600_000;
const pull = async (...ds: Device[]) => {
  for (const d of ds) {
    await w.sync(d);
    await w.admit(d);
  }
};
const shown = async (d: Device) => (await w.view(d)).shown;
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const tx = async (d: Device | 'backup', txid: string) => (await w.statusOf(d, txid)).tx;
/** A payment, sent or only queued: its txid. */
const pay = async (d: Device, sats: number) => {
  try {
    return { txid: (await w.send(d, sats)).txid, queued: false };
  } catch (e) {
    if (!queuedSend(e)) throw e;
    return { txid: (e as { sendWithResults: { txid: string }[] }).sendWithResults[0].txid, queued: true };
  }
};

describe('a payment the network dropped and its device gave up on', () => {
  for (const seen of [true, false]) {
    test(`never goes out again as a parent (seen here before: ${seen})`, async () => {
      w = await World.open({ seed: 2 });
      const { A, B } = w;
      await w.receive('A', 100_000);
      const p = (await w.send('A', 10_000)).txid;
      await pull(A, B);
      if (seen) await B.marks.markSeen(p); // as an earlier look at it here leaves
      w.chain.drop(p);
      await w.giveUp('A', p);
      await pull(A, B);
      // Kept back, or refused because its change isn't counted here any more: either way nothing goes out.
      const child = await pay(B, 20_000).catch((e: Error) => {
        expect(e.message).toMatch(/Insufficient funds/);
        return undefined;
      });
      expect(w.chain.has(p)).toBe(false);
      expect(child && w.chain.has(child.txid)).toBeFalsy();
    }, 60_000);

    test(`nor on a device that hasn’t been told yet, when the payee has been paid again (seen: ${seen})`, async () => {
      w = await World.open({ seed: 2 });
      const { A, B } = w;
      await w.receive('A', 100_000);
      const p = (await w.send('A', 60_000)).txid;
      await pull(A, B);
      if (seen) await B.marks.markSeen(p);
      w.chain.drop(p);
      await w.giveUp('A', p);
      await w.receive('A', 46_000);
      const again = await pay(A, 45_000);
      const child = await pay(B, 20_000);
      expect(w.chain.has(again.txid)).toBe(true);
      expect(w.chain.has(p)).toBe(false); // the payee isn't paid twice
      expect(child.queued).toBe(true);
    }, 60_000);
  }
});

describe('a payment made on one device and cancelled on another', () => {
  /** A's payment is stuck, B and C hold copies, A is offline; B's person cancels it. */
  const cancelled = async () => {
    w = await World.open({ seed: 3 });
    const C = await (w as unknown as { device(n: string): Promise<Device> }).device('laptop');
    w.devices.push(C);
    const { A, B } = w;
    await w.receive('A', 100_000);
    await pull(A, B, C);
    w.fault('broadcast', '500', 20);
    const { txid: p, queued } = await pay(A, 20_000);
    expect(queued).toBe(true);
    await pull(A, B, C);
    w.chain.clearFaults();
    w.offline.add(A.name);
    const r = await resolveUnsent(w.unsentDeps(B), p, 'cancel');
    expect(r.ok).toBe(true);
    expect(await tx(B, p)).toBe('failed');
    return { A, B, C, p, r };
  };
  const backupCoins = async () =>
    (await w.backup.findOutputs({ partial: {}, noScript: true })).filter((o) => o.satoshis === 100_000);
  /** C waits out every delay after which a "failed" would be believed. */
  const wait = async (C: Device, p: string) => {
    for (let i = 0; i < 4; i++) {
      w.advance(1.1 * HOUR);
      await pull(C);
      expect(await tx(C, p)).toBe('sending');
    }
  };

  test('stays there: the backup and the others keep it as on its way, and it still lands for all', async () => {
    const { A, B, C, p } = await cancelled();
    await pull(B);
    expect(await tx('backup', p)).toBe('sending');
    expect((await backupCoins()).map((o) => [o.spendable, o.spentBy != null])).toEqual([[false, true]]);
    await wait(C, p);
    w.offline.delete(A.name);
    await w.sendWaiting('A');
    expect(w.chain.has(p)).toBe(true);
    w.chain.mine();
    await w.prove('A');
    for (let i = 0; i < 4; i++) {
      await pull(A, B, C);
      for (const d of [A, B, C]) await w.autoResync(d);
      w.advance(7 * HOUR);
    }
    for (const d of [A, B, C]) {
      expect(await shown(d)).toBe(truth());
      expect(['unproven', 'completed']).toContain(await tx(d, p));
    }
  }, 60_000);

  test('stays there through a push of everything, an app restart, a backup file and a new device', async () => {
    const { B, C, p } = await cancelled();
    await pull(B);
    // Everything goes again: what was confirmed is forgotten, as on a wallet that has just updated.
    const sik = B.sik;
    const kept = await passTx('readonly', (s) => s.get(`cancelled-here|${sik}`));
    expect(kept).toBeDefined();
    await passTx('readwrite', (s) => s.clear());
    await passTx('readwrite', (s) => s.put(kept, `cancelled-here|${sik}`));
    _forgetPushMemory();
    await pull(B, B);
    expect(await tx('backup', p)).toBe('sending');
    expect((await backupCoins()).every((o) => !o.spendable)).toBe(true);
    // The whole store as one page: what a backup file or a repair reads.
    const identityKey = (await B.s.findUsers({ partial: {} }))[0].identityKey;
    const page = await B.s.getSyncChunk({
      identityKey,
      fromStorageIdentityKey: B.sik,
      toStorageIdentityKey: 'a-file',
      maxItems: 1_000,
      maxRoughSize: 10_000_000,
      offsets: [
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
      ].map((name) => ({ name, offset: 0 })),
    } as never);
    expect(page.transactions!.find((t) => t.txid === p)!.status).toBe('sending');
    expect(page.outputs!.find((o) => o.satoshis === 100_000)!.spendable).toBe(false);
    expect(page.provenTxReqs!.find((q) => q.txid === p)!.status).toBe('nosend');
    // A new device restored from that backup.
    const fresh = await w.wipe(C);
    await wait(fresh, p);
    // It counts none of what the payment spends: only what is certainly its own.
    expect(await shown(fresh)).toBeLessThan(100_000);
  }, 60_000);

  test('goes as it was under a coin of its own that changes here (the parent rows of a push)', async () => {
    const { B, p } = await cancelled();
    await pull(B);
    const [mine] = (await B.s.findOutputs({ partial: { txid: p }, noScript: true })).filter((o) => o.change);
    await B.s.updateOutput(mine.outputId, { outputDescription: 'touched' });
    await pull(B);
    expect(await tx('backup', p)).toBe('sending');
  }, 60_000);

  test('sends nothing more once the backup has it', async () => {
    const { B, p } = await cancelled();
    await pull(B, B);
    await w.receive('B', 5_000); // the backup's cursor passes the cancel
    await pull(B, B);
    const s = w.backup as unknown as { processSyncChunk(a: unknown, c: Record<string, unknown>): Promise<unknown> };
    const real = s.processSyncChunk;
    let rows = 0;
    s.processSyncChunk = function (a, c) {
      for (const v of Object.values(c))
        if (Array.isArray(v))
          for (const r of v as Record<string, unknown>[]) if (r.txid === p || r.satoshis === 100_000) rows++;
      return real.call(this, a, c);
    };
    for (let i = 0; i < 3; i++) await B.sync.pushNow();
    s.processSyncChunk = real;
    expect(rows).toBe(0);
  }, 60_000);

  test('the maker’s own cancel still travels, and frees the coins on the others', async () => {
    const { A, C, p } = await cancelled();
    w.offline.delete(A.name);
    await w.giveUp('A', p);
    await pull(A, C);
    expect(await tx('backup', p)).toBe('failed');
    for (let i = 0; i < 3; i++) {
      w.advance(1.1 * HOUR);
      await pull(C);
    }
    expect(await tx(C, p)).toBe('failed');
    expect(await shown(C)).toBe(truth());
  }, 60_000);

  test('a payment made here with the freed coin goes out and travels, and a block settles it everywhere', async () => {
    const { A, B, C, p } = await cancelled();
    const own = await pay(B, 30_000);
    expect(w.chain.has(own.txid)).toBe(true);
    await pull(B);
    expect((await backupCoins()).every((o) => !o.spendable)).toBe(true);
    w.chain.mine();
    await w.prove('B');
    w.offline.delete(A.name);
    await w.sendWaiting('A'); // refused: its coin is spent, and A says so
    for (let i = 0; i < 4; i++) {
      await pull(B, C, A);
      for (const d of [A, B, C]) await w.autoResync(d);
      w.advance(7 * HOUR);
    }
    expect(w.chain.has(p)).toBe(false);
    for (const d of [B, C]) {
      expect(await tx(d, p)).toBe('failed');
      expect(await shown(d)).toBe(truth());
    }
  }, 60_000);

  test('cancelled on the device restored from a lost one: its coins count again there, and on the others within a week', async () => {
    w = await World.open({ seed: 3 });
    const { B } = w;
    await w.receive('A', 100_000);
    await pull(w.A, B);
    w.fault('broadcast', '500', 20);
    const { txid: p } = await pay(w.A, 20_000);
    await pull(w.A, B);
    w.chain.clearFaults();
    const A = await w.wipe('A');
    await pull(A);
    expect((await resolveUnsent(w.unsentDeps(A), p, 'cancel')).ok).toBe(true);
    for (let i = 0; i < 3; i++) {
      w.advance(1.1 * HOUR);
      await pull(A, B);
    }
    w.advance(8 * 24 * HOUR);
    await w.releaseStuck(B);
    for (let i = 0; i < 4; i++) {
      w.advance(1.1 * HOUR);
      await pull(B, A);
    }
    expect(await shown(B)).toBe(100_000);
    expect(await shown(A)).toBe(100_000);
  }, 60_000);

  test('the person is told that it is only this device', async () => {
    const { r } = await cancelled();
    expect(unsentOutcomeText(r)).toBe(ELSEWHERE_CANCELLED);
    expect(ELSEWHERE_CANCELLED).not.toMatch(/Nothing was paid/);
  }, 60_000);
});

describe('the week after a cancel made here, when the device that made the payment is lost', () => {
  const DAY = 24 * HOUR;
  const COIN = 100_000;
  /** The phone's payment is stuck and the phone is gone; the extension's person cancels it; a new device is restored. */
  const lost = async () => {
    w = await World.open({ seed: 6 });
    w.devices.push(await (w as unknown as { device(n: string): Promise<Device> }).device('laptop'));
    const [A, B, C] = w.devices;
    await w.receive('A', COIN);
    await w.receive('A', 7_000);
    await pull(A, B, C);
    w.fault('broadcast', '500', 20);
    const { txid: p } = await pay(A, 20_000);
    await pull(A, B, C);
    w.chain.clearFaults();
    w.offline.add(A.name);
    expect((await resolveUnsent(w.unsentDeps(B), p, 'cancel')).ok).toBe(true);
    await pull(B);
    const N = await w.wipe(C);
    await pull(N);
    expect(await shown(N)).toBe(7_000);
    return { A, B, N, p };
  };
  /** Each opens: its sync, its review, and its checks over the next hours. */
  const open = async (...ds: Device[]) => {
    _forgetPushMemory();
    for (const d of ds) {
      await pull(d);
      await w.releaseStuck(d);
      await w.autoResync(d);
    }
    for (let i = 0; i < 4; i++) {
      w.advance(1.2 * HOUR);
      await pull(...ds);
      for (const d of ds) await w.autoResync(d);
    }
  };
  const all = (...ds: Device[]) => Promise.all(ds.map(shown));
  const coin = async (s: Device['s']) =>
    (await s.findOutputs({ partial: {}, noScript: true })).find((o) => o.satoshis === COIN)!;
  const land = async (A: Device, p: string) => {
    w.offline.delete(A.name);
    await w.sendWaiting(A);
    w.chain.mine();
    await w.prove(A);
    expect(w.chain.has(p)).toBe(true);
  };

  test('a restored device counts the coin again, and not before the week is over', async () => {
    const { B, N } = await lost();
    w.advance(6 * DAY);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 7_000]);
    expect((await coin(w.backup)).spendable).toBe(false);
    w.advance(DAY);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
    expect((await coin(w.backup)).spendable).toBe(true);
    expect(truth()).toBe(107_000);
  }, 60_000);

  test('so does a device that replaces the one it was cancelled on', async () => {
    const { B, N } = await lost();
    w.advance(8 * DAY);
    await open(B, N);
    const B2 = await w.wipe(B);
    await open(B2, N);
    expect(await all(B2, N)).toEqual([107_000, 107_000]);
  }, 60_000);

  test('closed over day 7 and opened much later', async () => {
    const { B, N } = await lost();
    w.advance(30 * DAY);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
  }, 60_000);

  test('the payment lands on day 6: its coin is never freed on the others', async () => {
    const { A, B, N, p } = await lost();
    w.advance(6 * DAY);
    await land(A, p);
    w.advance(2 * DAY);
    await w.releaseStuck(B); // before it has heard
    await B.sync.pushNow();
    expect((await coin(w.backup)).spendable).toBe(false);
    for (let i = 0; i < 4; i++) {
      await open(A, B, N);
      w.advance(7 * HOUR);
    }
    expect((await coin(w.backup)).spendable).toBe(false);
    expect(await all(A, B, N)).toEqual([truth(), truth(), truth()]);
  }, 60_000);

  test('the payment lands on day 8, after the coin was freed: every device ends right', async () => {
    const { A, B, N, p } = await lost();
    w.advance(7.5 * DAY);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
    await land(A, p);
    for (let i = 0; i < 5; i++) {
      await open(A, B, N);
      w.advance(7 * HOUR);
    }
    expect(truth()).toBeLessThan(107_000);
    expect(await all(A, B, N)).toEqual([truth(), truth(), truth()]);
  }, 60_000);

  test('the network can’t be asked on day 7: nothing is freed until it can', async () => {
    const { B, N } = await lost();
    w.advance(8 * DAY);
    w.fault('woc', '500', 100_000);
    const r = await w.releaseStuck(B);
    expect(r.queued).toBeGreaterThan(0); // so the review runs on
    await B.sync.pushNow();
    expect((await coin(w.backup)).spendable).toBe(false);
    w.chain.clearFaults();
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
  }, 60_000);

  test('run twice, also when the app closed half way: the second changes nothing', async () => {
    const { B, N } = await lost();
    w.advance(8 * DAY);
    const key = `cancelled-here|${B.sik}`;
    const record = await passTx('readonly', (s) => s.get(key));
    expect((await w.releaseStuck(B)).queued).toBe(0);
    const once = await coin(B.s);
    await w.releaseStuck(B);
    expect((await coin(B.s)).updated_at).toEqual(once.updated_at);
    // Closed after the rows were written, before the record went: it is done again, to the same end.
    await passTx('readwrite', (s) => s.put(record, key));
    _forgetPushMemory();
    await open(B, N);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
    expect((await w.releaseStuck(B)).queued).toBe(0);
  }, 60_000);

  test('a cancel is over once its payment has its proof: the review has nothing left to do', async () => {
    const { A, B, p } = await lost();
    w.offline.delete(A.name);
    await w.sendWaiting(A);
    await pull(A, B);
    expect((await w.releaseStuck(B)).queued).toBeGreaterThan(0); // sent, not yet in a block
    w.chain.mine();
    await w.prove(A);
    await pull(A, B);
    await w.prove(B);
    await pull(A, B);
    expect(await tx(B, p)).toBe('completed');
    let asked = 0;
    const real = globalThis.fetch;
    globalThis.fetch = ((u: string, i?: RequestInit) => (asked++, w.chain.fetch(u, i))) as typeof fetch;
    const chain = w.chain as unknown as { fetch: typeof fetch };
    const ask = chain.fetch;
    chain.fetch = ((...a: Parameters<typeof fetch>) => (asked++, ask(...a))) as typeof fetch;
    try {
      for (const d of [0, 1, 9, 39]) {
        w.advance(d * DAY);
        expect((await w.releaseStuck(B)).queued).toBe(0);
      }
      expect(asked).toBe(0); // and the network isn't asked again
    } finally {
      chain.fetch = ask;
      globalThis.fetch = real;
    }
    expect(await passTx('readonly', (s) => s.get(`cancelled-here|${B.sik}`))).toEqual({});
    expect(await shown(B)).toBe(truth());
  }, 60_000);

  /** The extension sleeps; the phone gives the payment up and pays someone else with the coin. */
  const spentMeanwhile = async () => {
    const { A, B, p } = await lost();
    w.offline.add(B.name);
    w.offline.delete(A.name);
    await w.giveUp('A', p);
    const other = await pay(A, 60_000);
    expect(w.chain.has(other.txid)).toBe(true);
    w.chain.mine();
    await w.prove(A);
    await pull(A);
    w.advance(8 * DAY);
    _forgetPushMemory();
    w.offline.delete(B.name);
    return { A, B };
  };

  test('its coin was spent by the maker while this device slept: it is never counted again', async () => {
    const { A, B } = await spentMeanwhile();
    await w.releaseStuck(B); // before its pull
    expect((await coin(B.s)).spendable).toBe(false);
    await w.admit(B);
    expect((await coin(B.s)).spendable).toBe(false);
    await B.sync.pushNow();
    expect((await coin(w.backup)).spendable).toBe(false);
    for (let i = 0; i < 3; i++) await open(B, A);
    expect(await all(A, B)).toEqual([truth(), truth()]);
  }, 60_000);

  test('the chain can’t say whether the coin is spent: not counted, and asked again', async () => {
    const { B, N } = await lost();
    w.advance(8 * DAY);
    // The payment is answered for; the coin isn't.
    const verifier = B.verifier.spent;
    const look = B.verifier.look;
    B.verifier.spent = async () => ({ state: 'unclear' });
    B.verifier.look = async () => new Map();
    expect((await w.releaseStuck(B)).queued).toBe(0);
    for (let i = 0; i < 3; i++) {
      await pull(B);
      expect((await coin(B.s)).spendable).toBe(false);
      w.advance(HOUR);
    }
    expect((await coin(w.backup)).spendable).toBe(false);
    B.verifier.spent = verifier;
    B.verifier.look = look;
    w.advance(7 * HOUR);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
  }, 60_000);

  test('its hold says nothing to a device that has already asked the chain and freed the coin', async () => {
    const { B, N } = await lost();
    w.advance(8 * DAY);
    await open(N);
    expect((await coin(w.backup)).spendable).toBe(true);
    await w.releaseStuck(B); // before its pull
    const held = await coin(B.s);
    expect([held.spendable, new Date(held.updated_at).getTime()]).toEqual([false, 0]);
    await B.sync.pushNow();
    expect((await coin(w.backup)).spendable).toBe(true);
    await pull(N);
    expect(await shown(N)).toBe(107_000);
    await open(B, N);
    expect(await all(B, N)).toEqual([107_000, 107_000]);
  }, 60_000);

  test('a coin spent here since the cancel stays spent when the week ends', async () => {
    const { B, N } = await lost();
    const own = await pay(B, 60_000);
    expect(w.chain.has(own.txid)).toBe(true);
    await pull(B);
    w.advance(8 * DAY);
    await open(B, N);
    expect((await coin(w.backup)).spendable).toBe(false);
    expect(await all(B, N)).toEqual([truth(), truth()]);
  }, 60_000);
});

describe('the give-up on another device’s payment after a week, on a device that nobody pressed anything on', () => {
  const DAY = 24 * HOUR;
  const coin = async (s: Device['s']) =>
    (await s.findOutputs({ partial: {}, noScript: true })).find((o) => o.satoshis === 100_000)!;
  /** The phone's payment is stuck; the extension holds a copy, its coin linked to the payment, and sleeps for a week. */
  const slept = async (meanwhile?: (A: Device, p: string) => Promise<unknown>) => {
    w = await World.open({ seed: 3 });
    const { A, B } = w;
    await w.receive('A', 100_000);
    await w.receive('A', 7_000);
    await pull(A, B);
    w.fault('broadcast', '500', 20);
    const { txid: p } = await pay(A, 20_000);
    await pull(A, B);
    w.chain.clearFaults();
    expect((await coin(B.s)).spentBy).toBeDefined();
    w.offline.add(B.name);
    await meanwhile?.(A, p);
    w.offline.add(A.name);
    w.advance(8 * DAY);
    _forgetPushMemory();
    return { A, B, p };
  };

  test('the coin was spent by the phone meanwhile: it never shows as spendable', async () => {
    const { A, B, p } = await slept(async (A, p) => {
      await w.giveUp('A', p);
      await pay(A, 60_000);
      w.chain.mine();
      await w.prove(A);
      await pull(A);
    });
    w.offline.delete(B.name);
    expect((await w.releaseStuck(B)).released).toHaveLength(1); // before its pull
    expect(await tx(B, p)).toBe('failed');
    const held = await coin(B.s);
    expect([held.spendable, new Date(held.updated_at).getTime()]).toEqual([false, 0]);
    expect(await shown(B)).toBe(7_000);
    await w.admit(B);
    expect((await coin(B.s)).spendable).toBe(false);
    w.offline.delete(A.name);
    for (let i = 0; i < 3; i++) {
      await pull(B, A);
      for (const d of [A, B]) await w.autoResync(d);
      w.advance(7 * HOUR);
    }
    expect(await Promise.all([shown(A), shown(B)])).toEqual([truth(), truth()]);
  }, 60_000);

  test('the coin is unspent: it counts again once the chain has said so', async () => {
    const { B } = await slept();
    await w.releaseStuck(B);
    expect(await shown(B)).toBe(7_000);
    for (let i = 0; i < 2; i++) {
      await w.admit(B);
      w.advance(1.2 * HOUR);
    }
    expect(await shown(B)).toBe(107_000);
    w.offline.delete(B.name);
    await pull(B);
    expect((await coin(w.backup)).spendable).toBe(true);
  }, 60_000);

  for (const write of ['updateOutput', 'updateProvenTxReq', 'updateTransactionStatus'] as const)
    test(`the app closes at ${write}: the next look finishes it`, async () => {
      const { B, p } = await slept();
      const s = B.s as unknown as Record<string, unknown>;
      s[write] = async () => {
        throw new Error('closed');
      };
      expect((await w.releaseStuck(B)).released).toHaveLength(0);
      delete s[write];
      expect((await coin(B.s)).spendable).toBe(false);
      for (let i = 0; i < 3; i++) {
        await w.releaseStuck(B);
        await w.admit(B);
        w.advance(1.2 * HOUR);
      }
      expect(await tx(B, p)).toBe('failed');
      expect(await shown(B)).toBe(107_000);
    }, 60_000);
});

describe('a week after a payment was made on a lost device, and no device left knows which coins it spent', () => {
  const DAY = 24 * HOUR;
  /** The phone pays 20,000 of its 100,000 coin and is lost; `more` runs first. */
  const start = async (seed = 6, more?: (A: Device) => Promise<unknown>) => {
    w = await World.open({ seed });
    const { A, B } = w;
    await w.receive('A', 100_000);
    await w.receive('A', 7_000);
    await more?.(A);
    await pull(A, B);
    w.fault('broadcast', '500', 20);
    const { txid: p } = await pay(A, 20_000);
    await pull(A, B);
    w.chain.clearFaults();
    return { A, B, p };
  };
  const open = async (...ds: Device[]) => {
    _forgetPushMemory();
    for (const d of ds) {
      await pull(d);
      await w.releaseStuck(d);
      await w.autoResync(d);
    }
    for (let i = 0; i < 4; i++) {
      w.advance(1.2 * HOUR);
      await pull(...ds);
      for (const d of ds) await w.autoResync(d);
    }
  };
  const all = (...ds: Device[]) => Promise.all(ds.map(shown));
  const big = async (d: { findOutputs: Device['s']['findOutputs'] }) =>
    (await d.findOutputs({ partial: {}, noScript: true })).find((o) => o.satoshis === 100_000)!;

  /** B's person cancels, a third device is restored, and B itself is replaced on day 3. */
  const replaced = async () => {
    const { A, B, p } = await start();
    w.offline.add(A.name);
    const C = await (w as unknown as { device(n: string): Promise<Device> }).device('laptop');
    w.devices.push(C);
    await pull(C);
    await resolveUnsent(w.unsentDeps(B), p, 'cancel');
    await pull(B);
    w.advance(3 * DAY);
    const B2 = await w.wipe(B);
    await open(B2, C);
    expect(await all(B2, C)).toEqual([7_000, 7_000]);
    return { A, B2, C, p };
  };
  /** Only the restored phone; its person cancels, or not. */
  const alone = async (cancel: boolean) => {
    const { A, B, p } = await start();
    w.offline.add(B.name);
    const N = await w.wipe(A);
    await pull(N);
    if (cancel) {
      const r = await resolveUnsent(w.unsentDeps(N), p, 'cancel');
      // Its coins don't show again yet, and the person is told so.
      expect(unsentOutcomeText(r)).toBe(ELSEWHERE_CANCELLED_LATER);
    }
    w.advance(5 * DAY);
    await open(N);
    expect(await shown(N)).toBe(7_000);
    return { N, p };
  };

  test('the device it was cancelled on is replaced on day 3: the coin is counted again after the week', async () => {
    const { B2, C } = await replaced();
    w.advance(5 * DAY);
    await open(B2, C);
    expect(await all(B2, C)).toEqual([107_000, 107_000]);
    expect((await big(w.backup)).spendable).toBe(true);
  }, 60_000);

  for (const cancel of [true, false])
    test(`only a restored device is left (cancelled by hand: ${cancel})`, async () => {
      const { N } = await alone(cancel);
      w.advance(3 * DAY);
      await open(N);
      expect(await shown(N)).toBe(107_000);
      expect((await big(w.backup)).spendable).toBe(true);
    }, 60_000);

  for (const which of ['replaced', 'alone'] as const)
    test(`the network unreachable on day 7 and back on day 9 (${which})`, async () => {
      const ds = which === 'alone' ? [(await alone(false)).N] : await replaced().then(({ B2, C }) => [B2, C]);
      w.advance(4 * DAY);
      w.fault('woc', '500', 100_000);
      await open(...ds);
      expect((await big(w.backup)).spendable).toBe(false);
      for (const d of ds) expect(await shown(d)).toBe(7_000);
      w.chain.clearFaults();
      w.advance(DAY);
      await open(...ds);
      for (const d of ds) expect(await shown(d)).toBe(107_000);
    }, 60_000);

  test('the network lost between giving up and the check: the coin waits, and is counted once it answers', async () => {
    const { N } = await alone(false);
    w.advance(3 * DAY);
    await pull(N);
    expect((await w.releaseStuck(N)).released).toHaveLength(1);
    w.fault('woc', '500', 100_000);
    w.fault('oneSat', '500', 100_000);
    w.fault('txo', '500', 100_000);
    for (let i = 0; i < 3; i++) {
      w.advance(HOUR);
      await pull(N);
      expect(await shown(N)).toBe(7_000);
    }
    w.chain.clearFaults();
    w.advance(7 * HOUR);
    await open(N);
    expect(await shown(N)).toBe(107_000);
  }, 60_000);

  test('a coin of the payment spent by another one stays spent', async () => {
    const { A, B, p } = await start();
    // The phone gave up and paid someone else with the coin, then was lost before it could say so.
    await w.giveUp('A', p);
    const other = await pay(A, 60_000);
    expect(w.chain.has(other.txid)).toBe(true);
    w.chain.mine();
    w.offline.add(B.name);
    const N = await w.wipe(A);
    await pull(N);
    w.advance(8 * DAY);
    for (let i = 0; i < 3; i++) await open(N);
    const row = await big(N.s);
    expect(row.spendable).toBe(false);
    expect((await big(w.backup)).spendable).toBe(false);
  }, 60_000);

  test('a token it was sending goes back to the token basket, never to the money', async () => {
    let token = '';
    const { A, B } = await start(6, async () => void (token = (await w.receiveToken('A')).txid));
    w.fault('broadcast', '500', 20);
    const beef = await A.s.getBeefForTransaction(token, {});
    const [held] = await A.s.findOutputs({ partial: { txid: token, vout: 0 } });
    const { protocolID, keyID } = JSON.parse(held.customInstructions!) as { protocolID: [2, string]; keyID: string };
    const key = (w as unknown as { kd: KeyDeriver }).kd.derivePrivateKey(protocolID, keyID, 'self');
    const { signableTransaction: st } = await A.wallet.createAction({
      description: 'sends the token',
      inputBEEF: beef.toBinary(),
      inputs: [{ outpoint: `${token}.0`, unlockingScriptLength: 108, inputDescription: 'the token' }],
      outputs: [{ lockingScript: w.externalScript(), satoshis: 500, outputDescription: 'theirs' }],
      options: { acceptDelayedBroadcast: false },
    });
    const t = Transaction.fromAtomicBEEF(st!.tx);
    const n = t.inputs.findIndex((x) => x.sourceTXID === token);
    const lock = Script.fromBinary(Array.from(held.lockingScript!));
    const unlock = await new P2PKH().unlock(key, 'all', false, 1, lock).sign(t, n);
    const e = await A.wallet
      .signAction({
        reference: st!.reference,
        options: { acceptDelayedBroadcast: false },
        spends: { [n]: { unlockingScript: unlock.toHex() } },
      })
      .then(
        () => undefined,
        (x: unknown) => x,
      );
    expect(queuedSend(e)).toBe(true);
    await pull(A);
    w.chain.clearFaults();
    w.offline.add(B.name);
    const N = await w.wipe(A);
    await pull(N);
    const row = async () => (await N.s.findOutputs({ partial: { txid: token, vout: 0 }, noScript: true }))[0];
    const was = await row();
    expect(was.spendable).toBe(false);
    w.advance(8 * DAY);
    await open(N);
    const now = await row();
    expect(now.spendable).toBe(true);
    expect(now.basketId).toBe(was.basketId);
    const v = await w.view(N);
    expect(v.shown).toBe(107_000);
    expect([...v.tokens.keys()].map((k) => k.slice(0, 64))).toEqual([token]);
  }, 60_000);

  for (const day of [8, 20])
    test(`the phone’s payment lands on day ${day}: every device ends as the chain has it`, async () => {
      const { A, B2, C, p } = await replaced();
      w.advance((day - 3.5) * DAY);
      await open(B2, C);
      expect(await all(B2, C)).toEqual([107_000, 107_000]);
      w.offline.delete(A.name);
      await w.sendWaiting(A);
      w.chain.mine();
      await w.prove(A);
      expect(w.chain.has(p)).toBe(true);
      for (let i = 0; i < 5; i++) {
        await open(A, B2, C);
        w.advance(7 * HOUR);
      }
      expect(await all(A, B2, C)).toEqual([truth(), truth(), truth()]);
    }, 60_000);

  test('the phone’s payment is on the network by the time the week is over: nothing is counted again', async () => {
    const { A, B2, C, p } = await replaced();
    w.offline.delete(A.name);
    await w.sendWaiting(A);
    expect(w.chain.has(p)).toBe(true);
    w.offline.add(A.name);
    w.advance(5 * DAY);
    await open(B2, C);
    expect((await big(w.backup)).spendable).toBe(false);
    expect((await big(B2.s)).spendable).toBe(false);
  }, 60_000);

  test('run twice, and by two devices at the same moment: the same end', async () => {
    const { B2, C } = await replaced();
    w.advance(5 * DAY);
    await pull(B2, C);
    const got = await Promise.all([B2, C, B2, C].map((d) => w.releaseStuck(d)));
    expect(got.flatMap((r) => r.released).length).toBeGreaterThanOrEqual(2);
    w.advance(HOUR);
    await Promise.all([w.admit(B2), w.admit(C), w.admit(B2), w.admit(C)]);
    await Promise.all([w.sync(B2), w.sync(C)]);
    await open(B2, C);
    await open(C, B2);
    expect(await all(B2, C)).toEqual([107_000, 107_000]);
    expect((await big(w.backup)).spendable).toBe(true);
    const at = (await big(B2.s)).updated_at;
    await open(B2, C);
    expect((await big(B2.s)).updated_at).toEqual(at);
  }, 60_000);
});

test('a payment’s bytes name only coins this wallet has, and only when they are that payment’s', async () => {
  w = await World.open({ seed: 1 });
  const [MINE, STRANGE, LINKED] = ['aa', 'bb', 'cc'].map((x) => x.repeat(32));
  const t = new Transaction();
  for (const sourceTXID of [MINE, STRANGE, LINKED])
    t.addInput({ sourceTXID, sourceOutputIndex: 1, unlockingScript: Script.fromHex('00'), sequence: 0xffffffff });
  const txid = t.id('hex');
  const store = (rawTx: number[] | undefined) => {
    const rows = [
      { userId: 1, txid: MINE, vout: 1, basketId: 4, spendable: false },
      { userId: 1, txid: MINE, vout: 0, basketId: 4, spendable: false },
      { userId: 1, txid: LINKED, vout: 1, basketId: 4, spendable: false, spentBy: 9 }, // another payment's
    ];
    return {
      findProvenTxReqs: async () => [{ rawTx }],
      findTransactions: async () => [],
      findOutputs: async ({ partial }: { partial: Record<string, unknown> }) =>
        rows.filter((r) => Object.entries(partial).every(([k, v]) => r[k as keyof typeof r] === v)),
      findUsers: async () => [{ identityKey: 'me' }],
    };
  };
  const asked = async (raw: number[] | undefined) => {
    const got: unknown[] = [];
    await recheckInputs(store(raw), 1, txid, async (_s, who, coins) => void got.push(who, ...coins));
    return got;
  };
  expect(await asked(t.toBinary())).toEqual(['me', { txid: MINE, vout: 1 }]);
  t.lockTime = 7; // some other payment's bytes
  expect(await asked(t.toBinary())).toEqual([]);
  expect(await asked([1, 2, 3])).toEqual([]);
  expect(await asked(undefined)).toEqual([]);
});

test('a cancel is known by its payment and coins, not by row numbers a rebuilt store gives to others', async () => {
  const [P, SOURCE, OTHER] = ['aa', 'bb', 'cc'].map((x) => x.repeat(32));
  /** The same wallet; `n` shifts every row's number, and another payment and coin then hold the old numbers. */
  const store = (n: number, status: string) => {
    const transactions = [
      { transactionId: 1 + n, userId: 1, txid: P, isOutgoing: true, status },
      { transactionId: 2 + n, userId: 1, txid: SOURCE, isOutgoing: false, status: 'completed' },
      ...(n ? [{ transactionId: 1, userId: 1, txid: OTHER, isOutgoing: true, status: 'failed' }] : []),
    ];
    const outputs = [
      {
        outputId: 5 + n,
        userId: 1,
        transactionId: 2 + n,
        txid: SOURCE,
        vout: 0,
        spendable: status === 'failed',
        spentBy: status === 'failed' ? undefined : 1 + n,
      },
      ...(n ? [{ outputId: 5, userId: 1, transactionId: 1, txid: OTHER, vout: 3, spendable: true }] : []),
    ];
    const find =
      (rows: Record<string, unknown>[]) =>
      async ({ partial }: { partial: Record<string, unknown> }) =>
        rows.filter((r) => Object.entries(partial).every(([k, v]) => r[k] === v));
    return {
      transactions,
      outputs,
      getSettings: () => ({ storageIdentityKey: 'rebuilt-store' }),
      findTransactions: find(transactions),
      findProvenTxReqs: async () => [],
      findOutputs: find(outputs),
    };
  };
  w = await World.open({ seed: 1 });
  await noteCancelledHere(store(0, 'sending'), P);
  const now = store(10, 'failed');
  const page = await withoutLocalCancels(now, { transactions: now.transactions, outputs: now.outputs } as SyncPage);
  expect(page.transactions!.map((t) => [t.txid, t.status])).toEqual([
    [P, 'sending'],
    [SOURCE, 'completed'],
    [OTHER, 'failed'],
  ]);
  expect(page.outputs!.map((o) => [o.txid, o.spendable, o.spentBy])).toEqual([
    [SOURCE, false, 11],
    [OTHER, true, undefined],
  ]);
});

test('a payment whose coin the index says it spent itself is known: never given up on, however long', async () => {
  w = await World.open({ seed: 3 });
  const { A, B } = w;
  await w.receive('A', 100_000);
  await pull(A, B);
  w.fault('broadcast', '500', 20);
  const { txid: p } = await pay(B, 20_000);
  await pull(B, A);
  w.chain.clearFaults();
  await w.giveUp('B', p);
  await pull(B);
  const real = A.verifier.spent;
  A.verifier.spent = async (o: string) => {
    const r = await real(o);
    return r.state === 'unspent' ? { state: 'spent', by: p } : r;
  };
  for (let i = 0; i < 6; i++) {
    await pull(A);
    expect(await tx(A, p)).toBe('sending');
    w.advance(2 * HOUR);
  }
}, 60_000);
