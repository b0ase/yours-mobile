/**
 * One coin, two payments on a device: one signed and not sent, the other gone out from another device. The unsent one's
 * change is never counted as well (services/sameCoin.ts). Two-device sim, made-up chain and backup.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { BALANCE_SWITCHES } from '../services/balanceSwitches';
import { heldPayments, type TruthStore } from '../services/balanceTruth';
import { sameCoin, type SameCoinStore } from '../services/sameCoin';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

let w: World;
const T = 60_000;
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
afterEach(() => {
  BALANCE_SWITCHES.oneCoinOnce = true;
  return w.close();
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const now = async () => [(await w.view(w.A)).shown - truth(), !!(await w.unsureOnceRead('A'))];
const user = async () => (await w.A.s.findUsers({ partial: { identityKey: w.identityKey } }))[0].userId;
const look = async () => {
  for (const d of w.devices) {
    await w.sync(d);
    await w.admit(d);
  }
};
const rowsOf = async () =>
  JSON.stringify([await w.A.s.findOutputs({ partial: {} }), await w.A.s.findTransactions({ partial: {} })]);

test(
  'the other has gone out: right and final at once, and until the unsent one is given up',
  async () => {
    await w.storePay('A', 8_000);
    expect(await now()).toEqual([expect.any(Number), false]); // alone, it is counted as ever
    await w.send('B', 71_254);
    await w.sync('B');
    await look();
    const before = await rowsOf();
    expect(await now()).toEqual([0, false]);
    expect(await rowsOf()).toBe(before);
    // Nor is the coin said to be held by the unsent one: the other has it.
    const twice = await sameCoin(w.A.s as unknown as SameCoinStore, await user());
    const held = await heldPayments(w.A.s as unknown as TruthStore, await user(), Date.now() + HOUR, [], twice);
    expect(held.reduce((n, h) => n + h.sats, 0)).toBe(0);
    BALANCE_SWITCHES.oneCoinOnce = false;
    expect((await now())[0] as number).toBeGreaterThan(300_000);
    BALANCE_SWITCHES.oneCoinOnce = true;
    w.chain.mine();
    for (let h = 0; h < 48; h += 4) {
      w.advance(4 * HOUR);
      await look();
      await w.expire(w.A);
      expect((await now())[0]).toBe(0);
    }
    await w.settleAndCheck();
  },
  T,
);

test(
  'neither has reached the network: not final, and the unsent one’s change is not counted',
  async () => {
    await w.storePay('A', 8_000);
    await w.sendDelayed('B', 71_254);
    await w.sync('B');
    await w.sync('A');
    expect((await w.A.s.findTransactions({ partial: { status: 'sending' } })).length).toBe(1);
    const { shown, bsv } = await w.view(w.A);
    expect(await w.unsureOnceRead('A')).toBeTruthy();
    const [unsent] = await w.A.s.findTransactions({ partial: { status: 'nosend' } });
    expect([...bsv.keys()].filter((op) => op.startsWith(unsent.txid!))).toEqual([]);
    expect(shown).toBeLessThanOrEqual(400_000 - 71_254);
  },
  T,
);

test(
  'two unsent payments of one coin: one’s change is counted, the smaller, never both or neither, and it isn’t final',
  async () => {
    await w.storePay('A', 8_000);
    await w.storePay('B', 9_000);
    await w.sync('B');
    await w.sync('A');
    const t = await sameCoin(w.A.s as unknown as SameCoinStore, await user());
    expect(t.payments.size).toBe(1);
    const made = async (d: 'A' | 'B') => {
      const txs = await w[d].s.findTransactions({ partial: { status: 'nosend' } });
      const sums: number[] = [];
      for (const x of txs)
        sums.push(
          (await w[d].s.findOutputs({ partial: { transactionId: x.transactionId, change: true } })).reduce(
            (n, o) => n + o.satoshis,
            0,
          ),
        );
      return sums;
    };
    const sums = await made('A');
    expect(sums.length).toBe(2);
    expect(Math.min(...sums)).toBeGreaterThan(380_000);
    // Each device counts its own.
    for (const d of ['A', 'B'] as const) expect(sums).toContain((await w.view(w[d])).shown);
    // Not final, and nothing is said to be missing from it.
    const says = await w.unsureOnceRead('A');
    expect(says).toBeDefined();
    expect(says?.sats).toBeUndefined();
  },
  T,
);

test(
  'an unsent payment with a coin of its own is left alone, and so is its change',
  async () => {
    await w.receive('A', 50_000);
    await w.settleAndCheck();
    await w.storePay('A', 8_000);
    const t = await sameCoin(w.A.s as unknown as SameCoinStore, await user());
    expect([t.change.size, t.payments.size]).toEqual([0, 0]);
    expect((await w.unsureOnceRead('A'))?.sats).toBeUndefined();
  },
  T,
);
