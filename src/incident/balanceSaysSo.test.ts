/**
 * The balance says when it isn't final, and how much it can't answer for (services/balanceCheck.ts). The two-device
 * sim: the wallet's own services over a made-up chain and backup, no network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { _resetBalanceCheck, askAboutUnsure, coinCheckProgress } from '../services/balanceCheck';
import { admissionListFor, PULL_DONE, PULL_OPEN, type AdmitStore } from '../services/inboundSync';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

let w: World;
const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
beforeEach(async () => {
  w = await World.open({ seed: 11 });
  await w.receive('A', 300_000);
  await w.receive('A', 50_000);
  await w.send('A', 20_000);
  await w.settleAndCheck();
  expect(await w.unsureOnceRead('B')).toBeUndefined();
});
afterEach(() => w.close());
afterAll(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const T = 60_000;
const HOUR = 3_600_000;
const shown = async () => (await w.view(w.B)).shown;
const rows = () => w.B.s.findOutputs({ partial: {} });
const coin = async () => (await rows()).find((o) => o.spendable && o.change && o.satoshis > 2)!;
const store = () => w.B.s as unknown as AdmitStore;

describe('a coin left out with nothing to show that it was spent', () => {
  const cases: [string, (id: { own: number; failed: number }) => Record<string, unknown>][] = [
    ['held back with no reason', () => ({ spendable: false })],
    ['said to be spent by its own payment', ({ own }) => ({ spendable: false, spentBy: own })],
    ['its spender failed', ({ failed }) => ({ spendable: false, spentBy: failed })],
    ['its spender isn’t here', () => ({ spendable: false, spentBy: 9_999 })],
    ['no basket, though it has its path', () => ({ basketId: null })],
    ['free, and no path to its key', () => ({ change: false, derivationPrefix: null, derivationSuffix: null })],
  ];
  for (const [name, update] of cases)
    test(
      `${name}: its amount is said, to the sat, and the number drops by just that`,
      async () => {
        const c = await coin();
        const [t] = await w.B.s.findTransactions({ partial: { transactionId: c.transactionId } });
        const failed = await w.B.s.insertTransaction({
          ...t,
          transactionId: 0,
          status: 'failed',
          txid: 'ab'.repeat(32),
          reference: 'failed one',
          provenTxId: undefined,
        });
        const before = await shown();
        await w.B.s.updateOutput(c.outputId, update({ own: c.transactionId, failed }) as never);
        // The fake store leaves undefined fields alone, so a field is emptied with null.
        expect(await shown()).toBe(before - c.satoshis);
        const u = await w.unsureOnceRead('B');
        expect([u?.sats, u?.total]).toEqual([c.satoshis, 1]);
      },
      T,
    );

  test(
    'the chain says it was spent, both sources the same: written down, no coin changed, and the number is final',
    async () => {
      const c = await coin();
      await w.B.s.updateOutput(c.outputId, { spendable: false, spentBy: 9_999 });
      const op = `${c.txid}.${c.vout}`;
      w.chain.spentBy.set(op, 'cd'.repeat(32));
      const before = await rows();
      expect((await w.unsureOnceRead('B'))?.sats).toBe(c.satoshis);
      w.advance(HOUR);
      await w.admit(w.B);
      w.advance(2 * HOUR);
      await w.admit(w.B);
      expect(await w.unsureOnceRead('B')).toBeUndefined();
      expect(await rows()).toEqual(before);
    },
    T,
  );

  test(
    'one source alone calls it spent: said again an hour later before it is believed; the other disagreeing, never',
    async () => {
      const c = await coin();
      await w.B.s.updateOutput(c.outputId, { spendable: false, spentBy: 9_999 });
      const op = `${c.txid}.${c.vout}`;
      const spent = { state: 'spent' as const, by: 'cd'.repeat(32) };
      const ask = (at: number, second?: 'unspent') =>
        askAboutUnsure(
          store(),
          w.identityKey,
          {
            spent: async () => spent,
            look: async () => new Map([[op, spent]]),
            second: async () => new Map(second ? [[op, { state: second }]] : []),
          },
          { now: at, fresh: true },
        );
      const t0 = Date.now();
      expect(await ask(t0, 'unspent')).toBe(0);
      expect(await ask(t0 + 2 * HOUR, 'unspent')).toBe(0);
      expect(await ask(t0 + 4 * HOUR)).toBe(1);
      // And with the other silent from the start, the first answer alone isn't enough.
      const d = await coin();
      await w.B.s.updateOutput(d.outputId, { spendable: false, spentBy: 9_999 });
      const other = `${d.txid}.${d.vout}`;
      const alone = (now: number) =>
        askAboutUnsure(
          store(),
          w.identityKey,
          { spent: async () => spent, look: async () => new Map([[other, spent]]) },
          { now, fresh: true },
        );
      expect([await alone(t0), await alone(t0 + 0.5 * HOUR), await alone(t0 + 2 * HOUR)]).toEqual([0, 0, 1]);
    },
    T,
  );
});

test(
  'a backup that calls somebody else’s money this wallet’s: it is never counted, only said to be checked',
  async () => {
    const theirs = (await w.backup.findOutputs({ partial: {} })).find((o) => o.satoshis === 20_000 && !o.change)!;
    const [b] = await w.backup.findOutputBaskets({ partial: { name: 'default' } });
    const before = await shown();
    w.advance(HOUR);
    await w.backup.updateOutput(theirs.outputId, {
      basketId: b.basketId,
      change: true,
      type: 'P2PKH',
      providedBy: 'storage',
      purpose: 'change',
      spendable: true,
      updated_at: new Date(Date.now()),
    });
    for (let i = 0; i < 3; i++) {
      await w.sync('B');
      await w.admit(w.B);
      expect(await shown()).toBe(before);
      w.advance(8 * HOUR);
    }
    expect((await w.unsureOnceRead('B'))?.sats).toBe(20_000);
  },
  T,
);

describe('catching up', () => {
  const notes = () => admissionListFor(w.B.sik).notes(w.identityKey);
  test(
    'a pull cut short leaves its mark on the device; the next whole one takes it away',
    async () => {
      await w.send('A', 10_000);
      await w.sync('A');
      await w.interruptedPull('B');
      expect((await notes()).has(PULL_OPEN)).toBe(true);
      expect((await w.unsure('B'))?.catchingUp).toBe(true);
      await w.sync('B');
      await w.admit(w.B);
      expect((await notes()).has(PULL_OPEN)).toBe(false);
      expect(await w.unsureOnceRead('B')).toBeUndefined();
    },
    T,
  );

  test(
    'a backup that can’t be reached changes nothing for a day; then the number waits for it, and says so',
    async () => {
      w.offline.add(w.B.name);
      w.advance(3 * HOUR);
      await w.sync('B');
      const fine = { checkedAt: Date.now(), backup: true, fresh: true };
      expect(await coinCheckProgress(store(), w.identityKey, fine)).toBeUndefined();
      w.advance(26 * HOUR);
      await w.sync('B');
      const later = { ...fine, checkedAt: Date.now() };
      expect(await coinCheckProgress(store(), w.identityKey, later)).toMatchObject({ old: 'backup', total: 0 });
      // With no backup set up there is none to wait for.
      expect(await coinCheckProgress(store(), w.identityKey, { ...later, backup: false })).toBeUndefined();
      expect((await notes()).get(PULL_DONE)).toBeLessThan(Date.now() - 24 * HOUR);
    },
    T,
  );

  test(
    'the coins not checked for a day: said, even with the backup read a moment ago',
    async () => {
      const o = { backup: true, fresh: true, checkedAt: Date.now() - 25 * HOUR };
      expect(await coinCheckProgress(store(), w.identityKey, o)).toMatchObject({ old: 'coins' });
    },
    T,
  );
});

describe('a wallet whose coins take a while to read', () => {
  const MS = 300;
  /** The store, each reading of the outputs taking MS longer; `during` runs while the first one is under way. */
  const slow = (during?: () => Promise<unknown>) => {
    _resetBalanceCheck();
    let d = during;
    return new Proxy(w.B.s, {
      get: (s, k) =>
        k === 'findOutputs'
          ? async (a: never) => {
              const r = await s.findOutputs(a);
              const f = d;
              d = undefined;
              await f?.();
              await new Promise((go) => setTimeout(go, MS));
              return r;
            }
          : (Reflect.get(s, k, s) as unknown),
    }) as unknown as AdmitStore;
  };
  const line = (s: AdmitStore) => coinCheckProgress(s, w.identityKey, { checkedAt: Date.now() });
  const hide = async () => w.B.s.updateOutput((await coin()).outputId, { spendable: false });

  test(
    'a coin changed just after a reading: the number is not shown as final, and its amount is said once read again',
    async () => {
      const s = slow();
      expect(await line(s)).toBeUndefined();
      const c = await coin();
      await hide();
      expect(await line(s)).toBeDefined();
      await new Promise((go) => setTimeout(go, 3 * MS));
      expect((await line(s))?.sats).toBe(c.satoshis);
    },
    T,
  );

  test(
    'a coin changed while it is being read, or while another asking waits for that reading: not final',
    async () => {
      const s = slow(hide);
      const [a, b] = await Promise.all([line(s), line(s)]);
      expect([a !== undefined, b !== undefined]).toEqual([true, true]);
    },
    T,
  );

  test(
    'a page from the backup merged just after a reading: not final until it is read again',
    async () => {
      const s = slow();
      await w.send('A', 30_000);
      await w.sync('A');
      expect(await line(s)).toBeUndefined();
      await w.sync('B');
      expect(await line(s)).toBeDefined();
    },
    T,
  );

  test(
    'with nothing written since, the reading is used again',
    async () => {
      const s = slow();
      await line(s);
      const t0 = performance.now();
      expect(await line(s)).toBeUndefined();
      expect(performance.now() - t0).toBeLessThan(MS);
    },
    T,
  );
});
