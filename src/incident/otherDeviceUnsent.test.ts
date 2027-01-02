/**
 * A payment signed on one device and not sent, as the other devices see it: the coin it uses is held there, and its
 * change isn't counted. Until it is sent or given up they don't call that final. Two-device sim, made-up chain and backup.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { teardownSim, World, type Device } from '../testing/twoDeviceSim/world';

let w: World;
const T = 90_000;
const HOUR = 3_600_000;
const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
beforeEach(async () => {
  w = await World.open({ seed: 9 });
  await w.receive('A', 400_000);
  await w.settleAndCheck();
});
afterEach(() => w.close());
afterAll(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
/** What an unsent payment of 8,000 or 9,000 can take off. */
const near = (n: number) => truth() - n < 10_000;
const hours = async (n: number, each: (d: Device) => Promise<void>) => {
  for (let h = 0; h < n; h += 3) {
    for (const d of w.devices) await each(d);
    w.advance(3 * HOUR);
    for (const d of w.devices) {
      await w.sync(d);
      await w.admit(d);
      await w.expire(d);
    }
  }
};
const neverFarAndFinal = async (d: Device) => {
  const { shown } = await w.view(d);
  if (!near(shown)) expect(await w.unsureOnceRead(d)).toBeDefined();
};

test(
  'one unsent payment: the other device says what isn’t counted, its own says nothing, and both end right',
  async () => {
    await w.storePay('B', 9_000);
    await w.sync('B');
    await w.sync('A');
    const own = (await w.view(w.B)).shown;
    expect(near(own)).toBe(true);
    expect(await w.unsureOnceRead('B')).toBeUndefined();
    expect((await w.view(w.A)).shown).toBe(0);
    expect((await w.unsureOnceRead('A'))?.sats).toBe(own);
    await hours(60, neverFarAndFinal);
    await w.settleAndCheck();
    expect(await w.unsureOnceRead('A')).toBeUndefined();
  },
  T,
);

test(
  'one on each device, of one coin, and one is given up first: never far too low and final',
  async () => {
    await w.storePay('A', 8_000);
    await w.storePay('B', 9_000);
    await w.sync('B');
    await w.sync('A');
    // Its own is counted, so nothing is said to be missing beside it.
    expect(await w.unsureOnceRead('A')).toBeDefined();
    expect((await w.unsureOnceRead('A'))?.sats).toBeUndefined();
    await hours(60, neverFarAndFinal);
    await w.settleAndCheck();
  },
  T,
);

test(
  'the unsent payment goes out after all: right, and final, on both',
  async () => {
    const { txid } = await w.storePay('B', 9_000);
    await w.sync('B');
    await w.sync('A');
    await w.B.wallet.createAction({
      description: 'Send it',
      options: { sendWith: [txid], acceptDelayedBroadcast: false },
    });
    w.chain.mine();
    await w.settleAndCheck();
    expect(await w.unsureOnceRead('A')).toBeUndefined();
  },
  T,
);
