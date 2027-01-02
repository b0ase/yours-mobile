/**
 * A save and a pull just as another device plans a payment (services/plansOnPage.ts): the balance stays exact on every
 * device, whichever of the two is a version before this one, and the backup never holds a row that points at something
 * it lacks. Two-device sim, made-up chain and backup.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { BALANCE_SWITCHES } from '../services/balanceSwitches';
import { teardownSim, World, type Device } from '../testing/twoDeviceSim/world';

let w: World;
const T = 60_000;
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
  BALANCE_SWITCHES.plansStayHome = true;
  return w.close();
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const shown = async (d: Device) => (await w.view(d)).shown;
const sync = async (d: Device, old = false) => {
  BALANCE_SWITCHES.plansStayHome = !old;
  await w.sync(d);
  BALANCE_SWITCHES.plansStayHome = true;
};
/** A pays 20,000, and `mid` runs once that is planned. */
const pay = async (mid: () => Promise<unknown>) => {
  const sm = w.A.sm as unknown as { createAction: (a: unknown) => Promise<unknown> };
  const make = sm.createAction;
  sm.createAction = async (a) => {
    const plan = await make.call(sm, a);
    await mid();
    return plan;
  };
  await w.send('A', 20_000).finally(() => (sm.createAction = make));
};

for (const [name, oldA, oldB] of [
  ['both this version', false, false],
  ['the one that saves is an old version', true, false],
  ['the one that pulls is an old version', false, true],
] as const)
  test(
    `${name}: nothing of the plan shows, and the payment comes whole at the next sync`,
    async () => {
      await pay(async () => {
        await sync(w.A, oldA);
        expect(await w.backupFaults()).toEqual(oldA ? ['a plan: #4'] : []);
        await sync(w.B, oldB);
        // Sent by a version before this one: its coins are held back here, and nothing is called final.
        if (!oldA) expect(await shown(w.B)).toBe(400_000);
        else {
          expect(await shown(w.B)).toBeLessThan(400_000);
          expect(await w.unsureOnceRead('B')).toBeTruthy();
          expect(await w.B.s.findTransactions({ partial: { status: 'unsigned' } })).toEqual([]);
        }
      });
      await sync(w.A, oldA);
      expect(await w.backupFaults()).toEqual([]);
      await sync(w.B, oldB);
      await w.admit(w.B);
      for (const d of w.devices) expect(await shown(d)).toBe(truth());
      await w.settleAndCheck();
    },
    T,
  );

describe('a payment a site has begun on A, still unsigned after two minutes', () => {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  const sats = 320_000; // more than one coin
  const begin = async (meanwhile?: () => Promise<unknown>) => {
    const r = await w.A.wallet.createAction({
      description: 'A two-step payment',
      outputs: [{ lockingScript: w.externalScript(), satoshis: sats, outputDescription: 'payment' }],
      options: { signAndProcess: false, acceptDelayedBroadcast: false },
    });
    await meanwhile?.();
    await w.sync('A');
    expect(await w.backupFaults()).toEqual([]);
    w.advance(3 * MIN);
    await w.sync('A');
    await w.sync('B');
    await w.admit(w.B);
    await held();
    return r.signableTransaction!.reference;
  };
  /** B holds its coins back, says so, and files nothing of it. */
  const held = async () => {
    expect(await shown(w.B)).toBeLessThanOrEqual(50_000);
    expect(await w.unsureOnceRead('B')).toMatchObject({ sats: expect.any(Number) });
    expect(await w.B.s.findTransactions({ partial: { status: 'unsigned' } })).toEqual([]);
    expect((await w.B.s.findOutputs({ partial: {} })).filter((o) => !o.txid)).toEqual([]);
  };
  const exactAndFinal = async () => {
    for (const d of w.devices) {
      expect(await shown(d)).toBe(truth());
      expect(await w.unsureOnceRead(d)).toBeUndefined();
    }
  };
  /** The next sync of each, and B's look at its coins. */
  const round = async () => {
    await w.sync('A');
    await w.sync('B');
    await w.admit(w.B);
  };

  test(
    'something newer saved in between, so the backup’s cursor has passed it: held all the same',
    async () => {
      await begin(async () => {
        await new Promise((r) => setTimeout(r, 30));
        const free = (await w.A.s.findOutputs({ partial: {} })).find((o) => o.spendable && o.txid)!;
        await w.A.s.updateOutput(free.outputId, { outputDescription: 'seen' });
      });
    },
    T,
  );

  test(
    'signed: exact and final at the next sync',
    async () => {
      const reference = await begin();
      await w.A.wallet.signAction({ reference, spends: {}, options: { acceptDelayedBroadcast: false } });
      await round();
      await exactAndFinal();
      await w.settleAndCheck();
    },
    T,
  );

  test(
    'given up by A itself, as an unsigned payment is after some minutes: B has its coins back at the next sync',
    async () => {
      await begin();
      await w.failAbandoned('A');
      await round();
      expect(truth()).toBe(400_000);
      await exactAndFinal();
      await w.settleAndCheck();
    },
    T,
  );

  test(
    'A never comes back: held until the payment is a week old, said all along, and then B has its coins back',
    async () => {
      await begin();
      // Rows are dated by the real clock: the payment's age is how far the sim has moved on, more than a day already.
      const age = () => w.offsetMs / DAY;
      expect(age()).toBeGreaterThan(1);
      while (age() < 10) {
        w.advance(DAY / 4);
        await w.sync('B');
        await w.admit(w.B);
        await w.autoResync(w.B);
        if ((await shown(w.B)) === truth()) break;
        await held();
      }
      expect(age()).toBeGreaterThanOrEqual(7);
      expect(age()).toBeLessThanOrEqual(7.3);
      expect(await w.unsureOnceRead('B')).toBeUndefined();
    },
    T,
  );
});

test(
  'the same coin paid with on both devices within the two minutes: the second payment is refused, shows as failed, gives back its other coin and never goes again',
  async () => {
    let refused = '';
    await pay(async () => {
      await w.sync('A');
      await w.sync('B'); // B hears nothing of it
    });
    const mine = await w.A.s.findTransactions({ partial: { status: 'unproven' }, noRawTx: true });
    const usedByA = (await w.A.s.findOutputs({ partial: {} })).filter((o) => o.spentBy === mine[0].transactionId);
    expect(usedByA.length).toBe(1);
    const posts = w.chain.calls.broadcast;
    await w.send('B', 370_000).catch((e: unknown) => void (refused = String(e)));
    const [t] = (await w.B.s.findTransactions({ partial: {}, noRawTx: true })).filter((x) => x.satoshis < -300_000);
    expect(t).toMatchObject({ status: 'failed' });
    expect(refused).not.toBe('');
    const uses = (await w.B.s.findOutputs({ partial: {} })).filter((o) => o.spentBy === t.transactionId);
    expect(uses).toEqual([]);
    const tried = w.chain.calls.broadcast;
    expect(tried).toBe(posts + 1);
    await w.sendWaiting('B');
    expect(await shown(w.B)).toBe(350_000); // all but the coin A paid with, which the chain says is spent
    await w.settle(); // A hears that it was going, and then asks the chain twice before it takes it as failed
    await w.settleAndCheck();
    await w.sendWaiting('B');
    expect(w.chain.calls.broadcast).toBe(tried);
    for (const d of w.devices) expect(await shown(d)).toBe(truth());
  },
  T,
);

describe('what people see today, for the notes', () => {
  test.if(!!process.env.MEASURE)(
    'two old versions',
    async () => {
      await pay(async () => {
        await sync(w.A, true);
        await sync(w.B, true);
      });
      const out: string[] = [];
      let last = '';
      for (let m = 0; m <= 10 * 24 * 60; m += m < 60 ? 5 : 60) {
        if (m % 60 === 0) {
          await sync(w.A, true);
          await sync(w.B, true);
          await w.admit(w.B);
          await w.autoResync(w.B);
        }
        if (m === 10) await w.failAbandoned(w.B);
        const off = (await shown(w.B)) - truth();
        const now = `${off} ${(await w.unsureOnceRead('B')) ? 'says so' : 'as final'}`;
        if (now !== last) out.push(`${m} min: ${(last = now)}`);
        w.advance((m < 60 ? 5 : 60) * 60_000);
      }
      real.log(out.join('\n'));
    },
    T,
  );
});

describe('what goes to the backup', () => {
  /** Every row the backup is sent, by page. */
  const watch = () => {
    const pages: Record<string, string[]>[] = [];
    const b = w.backup as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    const merge = b.processSyncChunk;
    b.processSyncChunk = function (args: never, chunk: never) {
      const c = chunk as Record<string, { outputId?: number; transactionId?: number; updated_at: Date }[] | undefined>;
      const of = (k: string, id: 'outputId' | 'transactionId') =>
        (c[k] ?? []).filter((r) => +new Date(r.updated_at) > 0).map((r) => `${r[id]}@${+new Date(r.updated_at)}`);
      pages.push({ outputs: of('outputs', 'outputId'), transactions: of('transactions', 'transactionId') });
      return merge.call(this, args, chunk);
    };
    return { pages, stop: () => void (b.processSyncChunk = merge) };
  };
  const coinOf = async (s: Device['s'], c: { txid?: string; vout: number }) =>
    (await s.findOutputs({ partial: { txid: c.txid, vout: c.vout } }))[0];

  test(
    'the coins a plan set aside go once it is signed, also when the backup’s cursor has passed them; no row goes twice in a push',
    async () => {
      const before = (await w.A.s.findOutputs({ partial: {} })).filter((o) => o.spendable && o.change);
      const other = before.at(-1)!;
      let sent: ReturnType<typeof watch>;
      await pay(async () => {
        // Something else is written after the plan, and saved: the cursor moves past the plan's coins.
        await new Promise((r) => setTimeout(r, 3));
        const free = (await w.A.s.findOutputs({ partial: { outputId: other.outputId } }))[0];
        await w.A.s.updateOutput(free.outputId, { outputDescription: 'seen' });
        sent = watch();
        await sync(w.A);
        sent.stop();
      });
      for (const k of ['outputs', 'transactions']) {
        const all = sent!.pages.flatMap((p) => p[k]);
        expect(new Set(all).size).toBe(all.length);
      }
      await sync(w.A);
      const used = (await w.A.s.findOutputs({ partial: {} })).filter((o) => o.spentBy != null);
      expect(used.length).toBeGreaterThan(0);
      for (const o of used)
        expect([(await coinOf(w.backup, o)).spendable, !!(await coinOf(w.backup, o)).spentBy]).toEqual([false, true]);
      expect(await w.backupFaults()).toEqual([]);
    },
    T,
  );
});
