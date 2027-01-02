/**
 * One wallet on three devices, one of them a phone: the same number on each, to the sat, and equal to the wallet's
 * unspent coins on chain. Same harness as twoDeviceSim.test.ts (made-up chain, made-up money, no network).
 *
 *   SAME_BALANCE_SEEDS=1-200 bun test src/incident/sameBalance.test.ts     (many random orders)
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { installFastFakeIdb, uninstallFastFakeIdb } from '../testing/fastFakeIdb';
import { BALANCE_SWITCHES } from '../services/balanceSwitches';
import { rng } from '../testing/twoDeviceSim/chain';
import { teardownSim, World, type Device } from '../testing/twoDeviceSim/world';

(globalThis as { __PAYMAIL_API__?: string }).__PAYMAIL_API__ ??= 'https://pay.store.test';
const T = 120_000;
const DAY = 24 * 3_600_000;
let w: World;
let current: World | undefined;
const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
beforeAll(async () => {
  await installFastFakeIdb();
  globalThis.fetch = ((u: string, i?: RequestInit) =>
    current ? current.chain.fetch(u, i) : Promise.resolve(new Response('', { status: 404 }))) as typeof fetch;
  if (!process.env.SIM_LOG) {
    console.warn = (...a: unknown[]) => current?.log(...a);
    console.log = (...a: unknown[]) => (current ? current.log(...a) : real.log(...a));
  }
});
afterAll(async () => {
  globalThis.fetch = real.fetch;
  console.warn = real.warn;
  console.log = real.log;
  teardownSim();
  await uninstallFastFakeIdb();
});
afterEach(async () => {
  await current?.close();
  current = undefined;
});
const open = async (seed = 1) => {
  w = current = await World.open({ seed, log: !!process.env.SIM_LOG });
  return w;
};

/**
 * Cases that end with the wrong number until the coins themselves are mended (the next parts of the plan). Each is
 * expected to fail now, so the run says so the day it starts to pass. Until then the wallet has to say it isn't final.
 */
const notYet = test.failing;
/** SAME_BALANCE_EXACT=1: the random orders must also end with every device right, not only saying when it isn't. */
const EXACT = !!process.env.SAME_BALANCE_EXACT;

describe('a payment to the wallet’s own name', () => {
  for (const sats of [1, 5_000])
    for (const first of ['sender', 'receiver'] as const)
      notYet(
        `${sats} sat, the ${first} saves to the backup first: a device set up later counts it too`,
        async () => {
          await open();
          await w.receive('A', 500_000);
          await w.settleAndCheck();
          const p = await w.paySelf('A', 'B', sats);
          if (first === 'sender') await w.sync('A');
          await p.takeIn();
          await w.sync('B');
          await w.sync('A');
          await w.settleAndCheck('the two devices');
          await w.addDevice('old computer');
          await w.settleAndCheck('with a third device');
        },
        T,
      );
});

/** The line under the balance that says it isn't final (utils/coinCheck.ts), as the wallet asks for it. */
const unsure = (d: Device) => w.unsure(d);

notYet(
  'a payment made on a device that never comes back: its change still counts on the others',
  async () => {
    await open();
    await w.addDevice('old computer');
    await w.receive('A', 500_000);
    await w.settleAndCheck();
    w.offline.add('extension');
    await w.send('B', 120_000);
    w.chain.mine();
    w.devices.splice(1, 1); // never opened again: only the chain knows
    await w.settleAndCheck('on the two that are left');
  },
  T,
);

test(
  'a payment signed and never sent, on a device then wiped: the coin it was to use is not held for ever',
  async () => {
    await open();
    await w.addDevice('old computer');
    await w.receive('A', 300_000);
    await w.receive('A', 50_000);
    await w.settleAndCheck();
    await w.storePay('A', 19_000);
    await w.sync('A');
    await w.sync('B');
    await w.wipe('A');
    for (let i = 0; i < 5; i++) await w.settle({ hours: 48, rounds: 2 });
    await w.expectAgree('ten days later');
  },
  T,
);

test(
  'while a catch-up is only part done, the lower number is not shown as final',
  async () => {
    await open();
    await w.receive('A', 500_000);
    await w.settleAndCheck();
    await w.send('A', 20_000);
    await w.sync('A');
    await w.interruptedPull('B');
    const v = await w.view(w.B);
    const truth = [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
    expect(v.shown === truth || !!(await unsure(w.B))).toBe(true);
  },
  T,
);

test(
  'opened after weeks away: it says it is checking, and offers none of that money until it has',
  async () => {
    await open();
    const c = await w.addDevice('old computer');
    for (let i = 0; i < 4; i++) await w.receive('A', 200_000);
    await w.settleAndCheck();
    w.offline.add(c.name);
    w.advance(20 * DAY);
    for (let i = 0; i < 3; i++) await w.send('A', 190_000);
    await w.sync('A');
    w.chain.mine();
    w.offline.delete(c.name);
    // Just opened: nothing has been pulled or asked yet.
    const says = !!(await unsure(c));
    const sent = c.posted.length;
    const refused = await w.send(c, 300_000).then(
      () => false,
      () => true,
    );
    expect({ says, refused, sent: c.posted.length - sent }).toEqual({ says: true, refused: true, sent: 0 });
  },
  T,
);

/** Every order that once went wrong is kept: a wrong number shown as final, or a line that never went away. */
const ONCE_WRONG = [7, 8, 15, 18, 24, 30, 60, 138, 139, 189, 308, 370, 420, 425];
const seeds = (() => {
  const env = process.env.SAME_BALANCE_SEEDS;
  if (!env) return [1, 2, 3, 4, 5, 6, ...ONCE_WRONG];
  const [a, b] = env.split('-').map(Number);
  return Array.from({ length: (b || a) - a + 1 }, (_, i) => a + i);
})();

/**
 * Devices save and catch up just as one of them has planned a payment, before it is signed. One of the three may be a
 * version that sends its plans and takes others' in. The backup is looked at each time.
 */
const midPay = (d: Device, q: ReturnType<typeof rng>, away: ReadonlySet<string>, old: string | undefined) => {
  const sm = d.sm as unknown as { createAction: (a: unknown) => Promise<unknown>; mid?: boolean };
  if (sm.mid) return;
  const make = sm.createAction.bind(sm);
  sm.mid = true;
  sm.createAction = async (a) => {
    const plan = await make(a);
    for (let n = q.int(0, 3); n > 0; n--) {
      const x = q.int(0, 1) ? d : q.pick(w.devices);
      if (away.has(x.name)) continue;
      w.step(`${x.name} syncs in the middle of it`);
      BALANCE_SWITCHES.plansStayHome = x.name !== old;
      await w.sync(x);
      BALANCE_SWITCHES.plansStayHome = true;
      if (!old) expect(await w.backupFaults()).toEqual([]);
    }
    return plan;
  };
};
const orders: [number, boolean][] = [
  ...seeds.map((s): [number, boolean] => [s, false]),
  ...seeds.filter((s) => process.env.SAME_BALANCE_SEEDS || s <= 8).map((s): [number, boolean] => [s, true]),
];

describe('three devices, any order', () => {
  for (const [seed, mid] of orders)
    test(
      `seed ${seed}${mid ? ', caught mid-payment' : ''}`,
      async () => {
        await open(seed);
        const q = rng(seed * 7_919);
        const old = mid && q.int(0, 2) === 0 ? q.pick(w.devices).name : undefined;
        const r = rng(seed * 104_729);
        const c = await w.addDevice('old computer');
        await w.receive('A', 400_000);
        await w.settleAndCheck('at the start');
        const away = new Set<string>();
        const pick = () => r.pick(w.devices);
        for (let i = 0; i < 12; i++) {
          const d: Device = pick();
          if (mid) for (const x of w.devices) midPay(x, q, away, old);
          const have = (await w.view(d)).shown;
          switch (r.int(1, 13)) {
            case 1:
              await w.receive(d, r.pick([1, 700, 30_000, 120_000]));
              break;
            case 2:
            case 3:
              if (!away.has(d.name) && have > 30_000)
                await w.send(d, r.int(1_000, Math.floor(have / 2))).catch((e: unknown) => w.log('send refused', e));
              break;
            case 4: {
              const to = r.pick(w.devices.filter((x) => x !== d));
              if (!process.env.NO_SELF && !away.has(d.name) && have > 30_000) {
                const p = await w.paySelf(d, to, r.pick([1, 999, 12_345])).catch(() => undefined);
                if (p && r.int(0, 1)) await w.sync(d);
                await p?.takeIn();
              }
              break;
            }
            case 5:
              if (away.delete(d.name)) w.offline.delete(d.name);
              else if (away.size < 2) {
                away.add(d.name);
                w.offline.add(d.name);
              }
              w.step(`${d.name} ${away.has(d.name) ? 'loses' : 'gets back'} the backup`);
              break;
            case 6:
              w.step('weeks pass');
              w.advance(r.int(3, 21) * DAY);
              break;
            case 7:
              w.chain.mine();
              break;
            case 8:
              // Everything it took in has reached the backup: what only it knew would be lost with it (the 12 words check).
              if (!away.size && r.int(0, 2) === 0 && (await w.sync(d)).ok) await w.wipe(d);
              break;
            case 10:
              w.step('the backup answers badly for a while');
              w.fault('backup', r.pick(['500', 'timeout'] as const), r.int(1, 6));
              break;
            case 11:
              if (!away.has(d.name)) await w.interruptedPull(d);
              break;
            case 12:
              if (!away.has(d.name) && have > 60_000)
                await w.storePay(d, r.int(5, 25) * 1_000).catch((e: unknown) => w.log('refused', e));
              break;
            case 13:
              if (!away.has(d.name) && have > 60_000)
                await w.createThenAbort(d, r.int(5, 25) * 1_000).catch((e: unknown) => w.log('refused', e));
              break;
            default:
              w.step(`${d.name} syncs`);
              await w.sync(d);
              await w.admit(d);
          }
        }
        w.offline.clear();
        w.chain.clearFaults();
        w.chain.mine(6); // days go by below, and blocks with them
        for (let round = 0; round < 2; round++)
          for (const d of [...w.devices].sort(() => r.next() - 0.5)) {
            await w.sync(d);
            await w.admit(d);
          }
        void c;
        await w.settle();
        // Not settled yet: each device that is off says so. Within ten days every coin is.
        const silent: string[] = [];
        for (let day = 0; day < 10; day += 2) {
          const now = await w.check();
          if (now.ok) {
            // Right on every device, and a day later none of them says it is still checking.
            await w.settle();
            const still = [];
            for (const d of w.devices) {
              const u = await w.unsureOnceRead(d);
              if (u) still.push(`${d.name}: ${JSON.stringify(u)}`);
            }
            expect((await w.check()).ok ? still : []).toEqual([]);
            break;
          }
          for (const [i, v] of now.views.entries())
            if (v.shown !== now.truth && !(await w.unsure(w.devices[i])))
              silent.push(
                `${w.devices[i].name} shows ${v.shown} as final on day ${day}, the chain holds ${now.truth}: ${[
                  ...w.chain.unspent('bsv'),
                ]
                  .filter(([k]) => !v.bsv.has(k))
                  .map(([k, sats]) => `${k.slice(0, 8)} ${sats} (${v.all.get(k) ?? 'no row'})`)
                  .join('; ')}`,
              );
          await w.settle({ hours: 48, rounds: 2 });
        }
        expect(silent).toEqual([]);
        if (!EXACT) return;
        const got = await w.expectAgree(`seed ${seed}`);
        expect(new Set(got.views.map((v) => v.shown))).toEqual(new Set([got.truth]));
      },
      T,
    );
});
