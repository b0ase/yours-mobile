/**
 * Another device's payment that the network refused, or that hasn't gone yet, as this device hears of it: still going
 * out. Until the network has it, or it can never go, nothing is called final; and its coins are never given back while it
 * may still go. Two-device sim, made-up chain and backup.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { BALANCE_SWITCHES } from '../services/balanceSwitches';
import { unsureCoins } from '../services/balanceCheck';
import { admissionListFor, type AdmitStore } from '../services/inboundSync';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

let w: World;
const MIN = 60_000;
const T = 90_000;
const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
beforeEach(async () => {
  w = await World.open({ seed: 41 });
  for (const s of [300_000, 50_000, 50_000]) await w.receive('A', s);
  await w.settleAndCheck();
});
afterEach(() => {
  BALANCE_SWITCHES.refusedElsewhere = 'compare';
  return w.close();
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const shown = async () => (await w.view(w.A)).shown;
const says = async () => !!(await w.unsureOnceRead('A'));
const look = async (m: number) => {
  await w.sync('A');
  await w.admit(w.A);
  if (m % 60 === 0) await w.autoResync(w.A);
};
/** Both pay with the same coin, A first: the network refuses B's, which A hears of while it is going out. */
const refused = async () => {
  await w.send('A', 20_000);
  let error = '';
  await w.send('B', 370_000).catch((e: unknown) => void (error = String(e)));
  expect(error).not.toBe('');
  await look(0);
  expect(await shown()).toBe(truth() - 350_000);
  expect(await says()).toBe(true);
};
const statusHere = async () =>
  (await w.A.s.findTransactions({ partial: {}, noRawTx: true })).map((t) => t.status).filter((s) => s !== 'completed');
/** Every ten minutes for three hours, then every two hours up to `hours`: never a wrong number called final. Returns when it was first right and final (min). */
const watch = async (hours: number, each: () => Promise<unknown> = async () => undefined) => {
  let right: number | undefined;
  for (let m = 0; m <= hours * 60; m += m < 180 ? 10 : 120) {
    await each();
    await look(m);
    if (!(await says())) {
      expect([m, await shown()]).toEqual([m, truth()]);
      right ??= m;
    }
    w.advance((m < 180 ? 10 : 120) * MIN);
  }
  return right;
};

test(
  'the device that made it says it failed: never final while wrong, and right within two hours',
  async () => {
    await refused();
    expect(await watch(4, () => w.sync('B'))).toBeLessThanOrEqual(120);
    expect(await statusHere()).toContain('failed');
    await w.settleAndCheck();
  },
  T,
);

for (const on of [false, true])
  test(
    `that device never comes back, switch ${on ? 'on: right once the other payment is in a block' : 'on compare: never final, only noted'}`,
    async () => {
      BALANCE_SWITCHES.refusedElsewhere = on ? 'on' : 'compare';
      await refused();
      w.offline.add('extension');
      // The other payment isn't in a block: it could still lose, so nothing is given back, however long it takes.
      expect(await watch(30)).toBeUndefined();
      expect(await statusHere()).toContain('sending');
      w.chain.mine(6);
      await w.prove('A');
      const at = await watch(30);
      const notes = [...(await admissionListFor(w.A.sik).notes(w.identityKey)).keys()];
      expect(notes.some((n) => n.startsWith('would|dead|'))).toBe(!on);
      if (on) {
        expect(at).toBeDefined();
        expect(await shown()).toBe(truth());
        expect(await statusHere()).toContain('failed');
      } else expect(at).toBeUndefined();
    },
    T,
  );

test(
  'that device never comes back, as a release has it (switch on compare): the 7-day clean-up ends it, and it is never final while wrong',
  async () => {
    await refused();
    w.offline.add('extension');
    w.chain.mine(6);
    await w.prove('A');
    let days: number | undefined;
    for (let h = 0; h <= 12 * 24 && days === undefined; h += 6) {
      await look(h * 60);
      await w.releaseStuck('A');
      await w.admit(w.A);
      if (!(await says())) {
        expect([h, await shown()]).toEqual([h, truth()]);
        days = h / 24;
      }
      w.advance(6 * 60 * MIN);
    }
    expect(days).toBeGreaterThan(5);
    expect(days).toBeLessThanOrEqual(8);
    expect(await statusHere()).toContain('failed');
  },
  T,
);

describe('the broadcaster keeps its record of the refusal, so it never says "not found"', () => {
  const kept = async (status: string) => {
    await refused();
    w.offline.add('extension');
    const [t] = await w.A.s.findTransactions({ partial: { status: 'sending' }, noRawTx: true });
    w.chain.arcKeeps.set(t.txid!, status);
    return t.txid!;
  };
  /** A look and the clean-up every six hours, for `days`; the day it was first final, when it has to be right. */
  const cleaned = async (days: number) => {
    for (let h = 0; h <= days * 24; h += 6) {
      await look(h * 60);
      await w.releaseStuck('A');
      await w.admit(w.A);
      if (!(await says())) {
        expect([h, await shown()]).toEqual([h, truth()]);
        return h / 24;
      }
      w.advance(6 * 60 * MIN);
    }
    return undefined;
  };
  for (const status of ['DOUBLE_SPEND_ATTEMPTED', 'REJECTED'])
    test(
      `${status}: the 7-day clean-up ends it once the other payment has six blocks on its own, and never before`,
      async () => {
        const txid = await kept(status);
        expect(await cleaned(10)).toBeUndefined();
        expect((await w.statusOf('A', txid)).tx).toBe('sending');
        w.chain.mine(5); // one short: that block could still be undone
        expect(await cleaned(3)).toBeUndefined();
        w.chain.mine();
        await w.prove('A');
        expect(await cleaned(1)).toBeDefined();
        expect((await w.statusOf('A', txid)).tx).toBe('failed');
      },
      T,
    );

  test(
    'switched on: it ends at the first look after that block',
    async () => {
      BALANCE_SWITCHES.refusedElsewhere = 'on';
      const txid = await kept('DOUBLE_SPEND_ATTEMPTED');
      w.chain.mine(6);
      await w.prove('A');
      w.advance(12 * 60 * MIN);
      await look(0);
      await w.admit(w.A); // its other coins: the app goes on 2 s later
      expect([await shown(), await says(), (await w.statusOf('A', txid)).tx]).toEqual([truth(), false, 'failed']);
    },
    T,
  );

  test(
    'a source says the network has it: not given up, whatever the block says',
    async () => {
      const txid = await kept('SEEN_ON_NETWORK');
      w.chain.mine(6);
      await w.prove('A');
      for (let d = 0; d < 10; d++) {
        await w.releaseStuck('A');
        w.advance(24 * 60 * MIN);
      }
      expect((await w.statusOf('A', txid)).tx).toBe('sending');
      // Asked again after a day: once that source no longer says so, it isn't taken for good.
      w.chain.arcKeeps.clear();
      await w.sync('A');
      await w.admit(w.A);
      expect(await says()).toBe(true);
    },
    T,
  );
});

describe('the device that made it says it failed, and another payment with its coin is deep in the chain', () => {
  const failedThere = async (arc?: string) => {
    await refused();
    const [t] = await w.A.s.findTransactions({ partial: { status: 'sending' }, noRawTx: true });
    if (arc) w.chain.arcKeeps.set(t.txid!, arc);
    w.chain.mine(6);
    await w.prove('A');
    await w.sync('B');
    await w.sync('A');
    return t.txid!;
  };
  const never = async (txid: string) =>
    (await admissionListFor(w.A.sik).notes(w.identityKey)).has(`never|${txid.toLowerCase()}`);

  for (const arc of ['SEEN_ON_NETWORK', 'MINED'])
    test(
      `ARC says ${arc}: that wins, and none of its coins are freed`,
      async () => {
        const txid = await failedThere(arc);
        await w.admit(w.A);
        w.advance(MIN);
        await w.admit(w.A);
        expect([(await w.statusOf('A', txid)).tx, await never(txid)]).toEqual(['sending', false]);
        expect(await shown()).toBe(truth() - 350_000);
      },
      T,
    );

  test(
    'its status moves on at the last step: not given up, and nothing says it never goes',
    async () => {
      const txid = await failedThere('DOUBLE_SPEND_ATTEMPTED');
      const [t] = await w.A.s.findTransactions({ partial: { txid }, noRawTx: true });
      const buried = w.A.verifier.buried!;
      w.A.verifier.buried = async (by) => {
        await w.A.s.updateTransaction(t.transactionId, { status: 'unproven' });
        return buried(by);
      };
      await w.admit(w.A);
      expect([(await w.statusOf('A', txid)).tx, await never(txid)]).toEqual(['unproven', false]);
    },
    T,
  );
});

test(
  'a payment another device had queued for hours has gone out: final at the next look',
  async () => {
    const { txid } = await w.sendDelayed('B', 320_000);
    await w.sync('B');
    for (let h = 0; h < 8; h++) {
      await look(h * 60);
      w.advance(60 * MIN);
    }
    expect(await says()).toBe(true);
    expect(await w.sendWaiting('B')).toContain(txid);
    await w.sync('B');
    await look(0);
    expect((await w.statusOf('A', txid)).tx).toBe('unproven');
    expect([await shown(), await says()]).toEqual([truth(), false]);
  },
  T,
);

test(
  'a payment another device has queued and sends two days later: its coins are never given back, and it is final once the network has it',
  async () => {
    BALANCE_SWITCHES.refusedElsewhere = 'on';
    const { txid, inputs } = await w.sendDelayed('B', 320_000);
    await w.sync('B');
    await look(0);
    const held = async () => {
      const rows = await w.A.s.findOutputs({ partial: {} });
      return rows.filter((o) => inputs.includes(`${o.txid}.${o.vout}`) && o.spendable).length;
    };
    for (let h = 0; h < 48; h += h < 4 ? 1 : 4) {
      await look(h * 60);
      expect([h, await held(), await says()]).toEqual([h, 0, true]);
      w.advance((h < 4 ? 1 : 4) * 60 * MIN);
    }
    expect((await w.statusOf('A', txid)).tx).toBe('sending');
    expect(await w.sendWaiting('B')).toContain(txid);
    await look(0);
    expect(await held()).toBe(0);
    await w.settleAndCheck();
    expect(await says()).toBe(false);
  },
  T,
);

test(
  'an ordinary payment by the other device, heard of while it goes out: final at the first look',
  async () => {
    const { txid } = await w.send('B', 320_000);
    await look(0);
    expect([await shown(), await says()]).toEqual([truth(), false]);
    // All this device ever heard of it is that it was going out; the network has it.
    expect((await w.statusOf('A', txid)).tx).toBe('sending');
  },
  T,
);

test(
  'a copy now calls a payment failed that had gone out: not final until the network has been asked',
  async () => {
    const { txid } = await w.send('B', 320_000);
    await w.sync('A');
    const [t] = await w.A.s.findTransactions({ partial: { txid }, noRawTx: true });
    await w.A.s.updateTransaction(t.transactionId, { status: 'unproven' });
    const unheard = async () =>
      (await unsureCoins(w.A.s as unknown as AdmitStore, w.identityKey)).unsure.filter(
        (c) => c.why === 'payment-unheard',
      ).length;
    expect(await unheard()).toBe(0);
    await admissionListFor(w.A.sik).add(w.identityKey, [{ kind: 'tx', txid, claim: 'failed' }], Date.now());
    expect(await unheard()).toBeGreaterThan(0);
    await w.admit(w.A);
    expect([await shown(), await says()]).toEqual([truth(), false]);
  },
  T,
);

test(
  'no answer from the network says nothing: not final, and nothing given back',
  async () => {
    BALANCE_SWITCHES.refusedElsewhere = 'on';
    await refused();
    w.chain.mine(6);
    w.offline.add('extension');
    for (let i = 0; i < 6; i++) {
      for (const s of ['woc', 'arc', 'oneSat', 'txo'] as const) w.fault(s, '500', 500);
      await look(1);
      expect(await statusHere()).toContain('sending');
      expect(await says()).toBe(true);
      w.advance(30 * MIN);
    }
  },
  T,
);
