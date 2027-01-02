/**
 * A coin still linked to a payment that failed: unsent payments of one coin were made on three devices, each given up,
 * and the coin went from one to the next, the last of them failed by another device's word (random order 671). Nothing
 * looked at it again. Two-device sim, made-up chain and backup.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { BALANCE_SWITCHES } from '../services/balanceSwitches';
import { admissionListFor } from '../services/inboundSync';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

let w: World;
const T = 60_000;
const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
beforeEach(async () => {
  w = await World.open({ seed: 12 });
  for (const s of [300_000, 50_000]) await w.receive('A', s);
  await w.settleAndCheck();
}, T);
afterEach(() => {
  BALANCE_SWITCHES.failedSpender = 'on';
  return w.close();
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const coin = async () => (await w.B.s.findOutputs({ partial: { satoshis: 300_000 } }))[0];
/** B's big coin, linked to a payment of its own that failed. */
const left = async () => {
  const c = await coin();
  const { txid } = await w.storePay('B', 290_000);
  const [t] = await w.B.s.findTransactions({ partial: { txid }, noRawTx: true });
  await w.giveUp('B', txid);
  await w.B.s.updateOutput(c.outputId, { spendable: false, spentBy: t.transactionId });
  return { op: `${c.txid}.${c.vout}`, c };
};
const weeks = async () => {
  for (let i = 0; i < 4; i++) {
    w.advance(5 * 24 * 3_600_000);
    await w.sync('B');
    await w.admit(w.B);
  }
};

test(
  'compare: never looked at again, as before, and noted; the balance says so',
  async () => {
    BALANCE_SWITCHES.failedSpender = 'compare';
    const { op, c } = await left();
    await weeks();
    expect((await coin()).spendable).toBe(false);
    expect((await w.unsureOnceRead('B'))?.sats).toBe(c.satoshis);
    expect((await admissionListFor(w.B.sik).notes(w.identityKey)).has(`would|left|${op}`)).toBe(true);
  },
  T,
);

test(
  'on: the chain is asked, and it is back',
  async () => {
    expect(BALANCE_SWITCHES.failedSpender).toBe('on');
    await left();
    await weeks();
    expect((await w.view(w.B)).shown).toBe(truth());
    expect((await w.unsureOnceRead('B'))?.sats).toBeUndefined();
  },
  T,
);

test(
  'on: spent on the chain: it stays as it is',
  async () => {
    const { op } = await left();
    w.chain.spentBy.set(op, 'ab'.repeat(32));
    await weeks();
    expect((await coin()).spendable).toBe(false);
  },
  T,
);

test(
  'on: another payment of this device’s, still under way, uses it, whatever its row says: it stays as it is',
  async () => {
    const { op, c } = await left();
    const by = (await coin()).spentBy;
    await w.B.s.updateOutput(c.outputId, { spendable: true, spentBy: undefined });
    const p = await w.storePay('B', 280_000);
    expect(p.inputs).toContain(op);
    await w.B.s.updateOutput(c.outputId, { spendable: false, spentBy: by });
    w.advance(7 * 3_600_000);
    await w.admit(w.B);
    expect((await coin()).spendable).toBe(false);
  },
  T,
);

test(
  'on: the chain can’t be reached: it stays as it is, and is back once it can',
  async () => {
    await left();
    for (const from of ['woc', 'oneSat', 'arc', 'txo'] as const) w.chain.fault(from, 'timeout', 50);
    w.advance(7 * 3_600_000);
    await w.admit(w.B);
    expect((await coin()).spendable).toBe(false);
    w.chain.clearFaults();
    await weeks();
    expect((await coin()).spendable).toBe(true);
  },
  T,
);

test(
  'on: a coin the chain calls spent is asked about no more for it: ten days of checks, as with it off',
  async () => {
    const { op } = await left();
    w.chain.spentBy.set(op, 'ab'.repeat(32));
    const days = async () => {
      const before = w.chain.calls.woc + w.chain.calls.txo;
      for (let h = 0; h < 10 * 24; h += 6) {
        await w.sync('B');
        await w.admit(w.B);
        await w.autoResync(w.B);
        w.advance(6 * 3_600_000);
      }
      return w.chain.calls.woc + w.chain.calls.txo - before;
    };
    BALANCE_SWITCHES.failedSpender = 'off';
    const off = await days();
    BALANCE_SWITCHES.failedSpender = 'on';
    expect(await days()).toBeLessThan(off + 20);
    expect((await coin()).spendable).toBe(false);
    await w.sync('B');
    await w.autoResync(w.B);
    expect(await w.unsureOnceRead('B')).toBeUndefined();
  },
  // Nothing in it is timed: a slow machine only takes longer.
  3 * T,
);
