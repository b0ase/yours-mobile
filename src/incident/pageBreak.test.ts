/**
 * A backup is read in pages, so a payment can come on one page and its change on the next. Before the payment is in a
 * block only its own row has its bytes here: its change must be read from those, not set aside as unreadable. The change
 * of a payment saved before it was signed comes with no script of its own, as a merge never adds one. Made-up wallets,
 * chain and backup.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { CHECK_LIMIT } from '../services/pullIntegrity';
import { rng } from '../testing/twoDeviceSim/chain';
import { _setFullPassClock, FULL_PASS_SLICE_MS } from '../services/fullPass';
import { teardownSim, World, type Device } from '../testing/twoDeviceSim/world';

let w: World;
const T = 120_000;
const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
/** What a page takes of its pull's turn (services/fullPass.ts). Not the real clock: a busy machine would cut a pull short. */
let pageMs = 0;
let clock = 0;
beforeAll(() => {
  _setFullPassClock(() => (clock += pageMs));
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
afterEach(() => {
  pageMs = 0;
  return w.close();
});
afterAll(() => {
  _setFullPassClock();
  globalThis.fetch = real.fetch;
  Object.assign(console, { warn: real.warn, log: real.log });
  teardownSim();
});
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
/** The backup answers in pages of `rows` from here on; `pages`: how many held any. */
const inPages = (rows: number) => {
  const b = w.backup as unknown as { getSyncChunk: (a: object) => Promise<Record<string, unknown>> };
  const proto = Object.getPrototypeOf(b) as typeof b;
  const count = { pages: 0 };
  b.getSyncChunk = async function (a) {
    const page = await proto.getSyncChunk.call(this, { ...a, maxItems: rows });
    if (Object.values(page).some((v) => Array.isArray(v) && v.length)) count.pages++;
    return page;
  };
  return count;
};
const exact = async (d: Device) => [(await w.view(d)).shown - truth(), !!(await w.unsureOnceRead(d))];
const look = async (d: Device) => {
  await w.sync(d);
  await w.admit(d);
  await w.autoResync(d);
};
const begin = async (d: Device, sats: number) =>
  (
    await d.wallet.createAction({
      description: 'A two-step payment',
      outputs: [{ lockingScript: w.externalScript(), satoshis: sats, outputDescription: 'payment' }],
      options: { signAndProcess: false, acceptDelayedBroadcast: false },
    })
  ).signableTransaction!.reference;
const sign = (d: Device, reference: string) =>
  d.wallet.signAction({ reference, spends: {}, options: { acceptDelayedBroadcast: false } });
/** Payments not in a block yet, each with change, and saved once before they were signed. */
const unmined = async (seed: number, payments: number) => {
  w = await World.open({ seed });
  for (const s of [90_000, 80_000, 70_000, 60_000]) await w.receive('A', s);
  await w.settleAndCheck();
  for (let i = 0; i < payments; i++) {
    const reference = await begin(w.A, 5_000 + i);
    w.advance(3 * 60_000);
    await w.sync('A');
    await sign(w.A, reference);
    await w.sync('A');
  }
};

test(
  'a new device, wherever the page breaks fall: every coin, at the first look',
  async () => {
    await unmined(7, 2);
    const wrong: unknown[] = [];
    for (let rows = 1; rows <= 24; rows++) {
      const count = inPages(rows);
      const d = await w.addDevice(`pages of ${rows}`);
      await look(d);
      expect(count.pages).toBeGreaterThan(1);
      const got = await exact(d);
      if (got[0] !== 0 || got[1]) wrong.push([rows, ...got]);
    }
    expect(wrong).toEqual([]);
  },
  T,
);

test(
  'a restore of more than one page of 64 rows, and the other device catching up with it: every coin',
  async () => {
    await unmined(11, 9);
    const count = inPages(64);
    for (const d of [await w.wipe('B'), await w.addDevice('new')]) {
      count.pages = 0;
      await look(d);
      expect(count.pages).toBeGreaterThan(1);
      expect([d.name, ...(await exact(d))]).toEqual([d.name, 0, false]);
    }
  },
  T,
);

test(
  'a pull whose turn ends at every page: still being checked until the last of them, then every coin',
  async () => {
    await unmined(7, 2);
    inPages(5);
    pageMs = FULL_PASS_SLICE_MS;
    const d = await w.addDevice('slow');
    let turns = 1;
    // Only as often as the app would: when the last one asked for it.
    for (await look(d); d.more; turns++) {
      expect(turns).toBeLessThan(20);
      expect((await exact(d))[1]).toBe(true);
      await look(d);
    }
    expect(turns).toBeGreaterThan(3);
    expect(await exact(d)).toEqual([0, false]);
  },
  T,
);

test(
  'more new payments than one pull looks at: it says so, and the next pulls see to the rest',
  async () => {
    w = await World.open({ seed: 5 });
    for (let i = 0; i < CHECK_LIMIT + 10; i++) await w.receive('A', 20_000 + i);
    await w.settleAndCheck();
    for (let i = 0; i < CHECK_LIMIT + 5; i++) await w.send(w.A, 1_000 + i);
    await w.sync('A');
    w.advance(3 * 60_000);
    await look(w.B);
    expect([(await exact(w.B))[1], w.B.more]).toEqual([true, true]);
    await look(w.B);
    expect([await exact(w.B), w.B.more]).toEqual([[0, false], false]);
  },
  T,
);

/** B catches up as the version before did: it didn't look in a payment's own row for its bytes. Returns what it set aside. */
const setAside = async () => {
  await unmined(7, 2);
  inPages(5);
  const store = w.B.s as unknown as { findTransactions: (a: { partial: object }) => Promise<{ rawTx?: number[] }[]> };
  const find = store.findTransactions;
  store.findTransactions = async function (a) {
    const rows = await find.call(this, a);
    return Object.keys(a.partial).sort().join() === 'txid,userId'
      ? rows.map((r) => ({ ...r, rawTx: undefined }))
      : rows;
  };
  await look(w.B);
  store.findTransactions = find;
  return aside();
};
const aside = async () =>
  (await w.B.s.findOutputs({ partial: {} })).filter((o) => o.derivationSuffix && o.basketId == null && o.satoshis > 1);

test(
  'change an earlier version set aside comes back by itself',
  async () => {
    expect((await setAside()).length).toBeGreaterThan(0);
    expect((await exact(w.B))[0]).toBeLessThan(0);
    w.advance(7 * 3_600_000);
    await w.admit(w.B);
    expect(await aside()).toEqual([]);
    await w.autoResync(w.B);
    expect(await exact(w.B)).toEqual([0, false]);
    await w.settleAndCheck();
  },
  T,
);

test(
  'set aside for a reason: another amount, a key that isn’t its own, or let go by the person: left as it is; one spent since is not counted',
  async () => {
    const rows = await setAside();
    expect(rows.length).toBeGreaterThan(3);
    const [amount, key, dropped, spent] = rows;
    await w.B.s.updateOutput(amount.outputId, { satoshis: amount.satoshis + 1 });
    await w.B.s.updateOutput(key.outputId, { derivationSuffix: 'AAAA' });
    await w.B.s.updateOutput(dropped.outputId, { change: true });
    w.chain.spentBy.set(`${spent.txid}.${spent.vout}`, 'ab'.repeat(32));
    w.advance(7 * 3_600_000);
    await w.admit(w.B);
    expect((await aside()).map((o) => o.outputId)).toEqual([amount, key, dropped].map((o) => o.outputId));
    const [now] = await w.B.s.findOutputs({ partial: { outputId: spent.outputId } });
    expect([now.change, now.spendable]).toEqual([true, false]);
  },
  T,
);

/** Payments of one step and of two, syncs between them, in pages. */
const SEEDS = (process.env.PAGE_SEEDS ?? '500-505').split('-').map(Number);
for (let seed = SEEDS[0]; seed <= SEEDS[1]; seed++)
  test(
    `any order, in pages (${seed})`,
    async () => {
      w = await World.open({ seed });
      const r = rng(seed * 31);
      for (const s of [90_000, 80_000, 70_000, 60_000]) await w.receive('A', s);
      await w.settleAndCheck();
      inPages(r.pick([1, 3, 7, 12, 20, 64]));
      const open: [Device, string][] = [];
      for (let i = 0; i < 14; i++) {
        const d = r.pick(w.devices);
        const what = r.int(1, 9);
        if (what >= 8)
          await begin(d, r.int(1_000, 60_000)).then(
            (ref) => open.push([d, ref]),
            () => undefined,
          );
        else if (what === 7) for (const [x, ref] of open.splice(0, 1)) await sign(x, ref).catch(() => undefined);
        else if (what <= 2) await w.send(d, r.int(1_000, 20_000)).catch(() => undefined);
        else if (what === 3) await w.receive(d, r.int(1_000, 30_000));
        else if (what === 4) w.advance(r.pick([1, 3]) * 60_000);
        else {
          await w.sync(d);
          if (r.int(0, 1)) await w.admit(d);
        }
      }
      for (const [x, ref] of open) await sign(x, ref).catch(() => undefined);
      w.advance(20 * 60_000);
      for (const d of w.devices) await w.failAbandoned(d);
      await w.settle();
      await w.settleAndCheck();
      for (const d of w.devices) expect(await exact(d)).toEqual([0, false]);
    },
    T,
  );
