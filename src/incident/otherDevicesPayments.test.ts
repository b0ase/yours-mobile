/**
 * Two devices of one account, and a payment one of them made (three-device test, 30 Dec 2026):
 *  - the other pays from its change before it is mined: that payment goes out, and is never called "Sent" when it didn't.
 * The two-device sim: the wallet's own services over a stand-in chain and backup. Nothing reaches a real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { HELD_BACK_MESSAGE, queuedMessage, QUEUED_MESSAGE, queuedResult, queuedSend } from '../services/repeatGuard';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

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
const pull = async (d: 'A' | 'B') => {
  await w.sync(d);
  await w.admit(w.dev(d));
};
/** A payment the wallet can only queue: the error it is answered with. */
const queued = async (d: 'A' | 'B', sats: number) => {
  const e = await w.send(d, sats).then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(queuedSend(e)).toBe(true);
  return { e, txid: (e as { sendWithResults: { txid: string }[] }).sendWithResults[0].txid };
};

describe('paying from another device’s change before it is mined', () => {
  /** A pays; B has pulled that, and its change is all B has. */
  const change = async () => {
    w = await World.open({ seed: 2 });
    await w.receive('A', 100_000);
    const first = (await w.send('A', 10_000)).txid;
    await pull('A');
    await pull('B');
    expect(w.chain.has(first)).toBe(true);
    return first;
  };

  test('it goes out at once, with that payment as its parent', async () => {
    await change();
    const p = await w.send('B', 20_000);
    expect(w.chain.has(p.txid)).toBe(true);
    await pull('B');
    await pull('A');
    await w.expectAgree('both see it');
  }, 60_000);

  test('when the network can’t be asked, it is kept back, the person is told it hasn’t gone, and it goes later', async () => {
    await change();
    w.fault('woc', '500', 60);
    const { e, txid } = await queued('B', 20_000);
    expect(w.chain.has(txid)).toBe(false);
    expect(queuedResult(e)?.message).toBe(HELD_BACK_MESSAGE);
    expect(HELD_BACK_MESSAGE).toMatch(/^Not sent yet\./);
    w.chain.clearFaults();
    await w.sendWaiting('B');
    expect(w.chain.has(txid)).toBe(true);
    expect(queuedMessage(txid)).toBe(QUEUED_MESSAGE); // posted since
  }, 60_000);

  test('no wording for a queued payment begins with “Sent”', async () => {
    w = await World.open({ seed: 2 });
    for (const m of [QUEUED_MESSAGE, HELD_BACK_MESSAGE]) {
      expect(m).not.toMatch(/^Sent/);
      expect(m).toMatch(/Don't pay again/);
    }
  });
});
