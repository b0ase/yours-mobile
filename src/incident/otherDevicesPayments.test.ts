/**
 * Two devices of one account, and a payment one of them made (three-device test, 30 Dec 2026):
 *  - the other pays from its change before it is mined: that payment goes out, and is never called "Sent" when it didn't;
 *  - the first gives up on it: the other stops counting it as on its way, but only on a definite answer.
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
const HOUR = 3_600_000;
const pull = async (d: 'A' | 'B') => {
  await w.sync(d);
  await w.admit(w.dev(d));
};
const shown = async (d: 'A' | 'B') => (await w.view(w.dev(d))).shown;
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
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

describe('a payment the other device gave up on', () => {
  /** B's payment never reaches the network; A has its copy as on its way; B gives up on it and says so. */
  const givenUp = async () => {
    w = await World.open({ seed: 3 });
    await w.receive('A', 100_000);
    await pull('A');
    await pull('B');
    w.fault('broadcast', '500', 20);
    const { txid } = await queued('B', 20_000);
    await pull('B');
    await pull('A');
    w.chain.clearFaults();
    expect(await w.statusOf('A', txid)).toEqual({ tx: 'sending', req: 'nosend' });
    await w.giveUp('B', txid);
    await pull('B');
    return txid;
  };
  const failedOnA = async (txid: string) => (await w.statusOf('A', txid)).tx === 'failed';

  test('is given up on here once every source has said “not found” for an hour, and its coins come back', async () => {
    const txid = await givenUp();
    await pull('A');
    expect(await failedOnA(txid)).toBe(false); // one “not found” isn't enough
    w.advance(30 * 60_000);
    await w.admit(w.A);
    expect(await failedOnA(txid)).toBe(false);
    w.advance(HOUR);
    await w.admit(w.A);
    expect(await failedOnA(txid)).toBe(true);
    for (let i = 0; i < 3; i++) {
      w.advance(HOUR);
      await pull('A');
    }
    expect(await shown('A')).toBe(truth());
    expect(await shown('B')).toBe(truth());
  }, 60_000);

  test('no answer proves nothing, however long, and the hour starts again', async () => {
    const txid = await givenUp();
    await pull('A');
    w.fault('woc', '500', 100_000);
    w.fault('oneSat', '500', 100_000);
    w.fault('txo', '500', 100_000);
    for (let h = 0; h < 80; h += 8) {
      w.advance(8 * HOUR);
      await w.admit(w.A);
      expect(await failedOnA(txid)).toBe(false);
    }
    w.chain.clearFaults();
    w.advance(7 * HOUR); // past the longest wait
    await w.admit(w.A);
    expect(await failedOnA(txid)).toBe(false); // the first clean answer since
    w.advance(7 * HOUR); // past the longest wait
    await w.admit(w.A);
    expect(await failedOnA(txid)).toBe(true);
  }, 60_000);

  test('is given up on at once when a block, six deep, holds another payment with one of its coins', async () => {
    const txid = await givenUp();
    // B has its coins back, and pays someone else with them; that is mined.
    const other = await w.send('B', 60_000);
    w.chain.mine(6);
    expect(w.chain.has(other.txid)).toBe(true);
    await pull('A');
    expect(await failedOnA(txid)).toBe(true);
  }, 60_000);

  test('is not given up on when only the second source says its coin is spent', async () => {
    const txid = await givenUp();
    await w.send('B', 60_000);
    w.chain.mine(6);
    w.fault('woc', '500', 100_000); // WhatsOnChain can't be asked: only it says "in a block"
    await pull('A');
    w.advance(8 * HOUR);
    await w.admit(w.A);
    expect(await failedOnA(txid)).toBe(false);
    w.chain.clearFaults();
    w.advance(7 * HOUR); // past the longest wait
    await w.admit(w.A);
    expect(await failedOnA(txid)).toBe(true);
  }, 60_000);

  test('is never given up on while the network has it, whatever the other device says', async () => {
    w = await World.open({ seed: 3 });
    await w.receive('A', 100_000);
    await pull('A');
    await pull('B');
    const { txid } = await w.send('B', 20_000);
    await pull('B');
    await pull('A');
    await w.giveUp('B', txid);
    await pull('B');
    for (let i = 0; i < 4; i++) {
      await pull('A');
      w.advance(2 * HOUR);
      expect(await failedOnA(txid)).toBe(false);
    }
  }, 60_000);
});
