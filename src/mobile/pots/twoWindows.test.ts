/**
 * Two windows of one wallet: each has its own copy of the code and its own view of localStorage, where the other's writes
 * arrive a few milliseconds late, as in a browser that runs them in two processes. IndexedDB is one for both.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { keepGlobals, stubGlobals } from '../../testing/stubGlobals';

keepGlobals('localStorage', 'indexedDB', 'IDBKeyRange', 'navigator');

type Code = Pick<typeof import('./payDue'), 'payDue'> &
  Pick<
    typeof import('./pots'),
    'addSubscription' | 'getPending' | 'getSub' | 'makePot' | 'pauseSub' | 'resumeSub' | 'saveSub'
  > &
  Pick<typeof import('./paidBills'), 'openPaidBills' | 'catchUp'> &
  Pick<typeof import('../agents/agentAccounts'), 'setAgentDailyCap'>;

/** TWO_WINDOWS_RUNS=2000 for a longer look. */
const RUNS = Number(process.env.TWO_WINDOWS_RUNS ?? 40);
setDefaultTimeout(Math.max(60_000, RUNS * 400));
const DAY = 86_400_000;
const NOW = Date.parse('2026-03-10T12:00:00Z');
const at = new AsyncLocalStorage<Window>();
/**
 * A wait of `ms` "milliseconds", each five turns of the event loop: waits still end in the order real ones would, and the
 * work between them (IndexedDB, the other window) still runs in between, but nothing sleeps on the real clock.
 */
const nap = async (ms: number) => {
  for (let i = 0; i < Math.max(1, ms * 5); i++) await new Promise((r) => setImmediate(r));
};
let delay = () => 0;
let all: Window[] = [];
/** What is stored in the end: the last one written, whoever wrote it. */
let disk = new Map<string, string>();
/** Everything has arrived: both see what is stored, also when they wrote at the same moment. */
const settled = async () => {
  await Promise.all(all.map((w) => w.arriving));
  for (const w of all) w.map = new Map(disk);
};
class Window {
  map = new Map<string, string>();
  constructor(readonly code: Code) {}
  store = {
    getItem: (k: string) => this.map.get(k) ?? null,
    setItem: (k: string, v: string) => this.put(k, v),
    removeItem: (k: string) => this.put(k, null),
  };
  private put(k: string, v: string | null) {
    const on = (w: { map: Map<string, string> }) => void (v === null ? w.map.delete(k) : w.map.set(k, v));
    on(this);
    on({ map: disk });
    // In the order they were written, as a browser does.
    for (const w of all) if (w !== this) w.arriving = w.arriving.then(() => nap(delay())).then(() => on(w));
  }
  arriving: Promise<unknown> = Promise.resolve();
  run = <T>(f: (c: Code) => T): T => at.run(this, () => f(this.code));
}
/** One lock for both, as the browser has. */
const locks = () => {
  let held = false;
  return {
    request: async (_: string, __: unknown, cb: (l: unknown) => Promise<unknown>) => {
      if (held) return cb(null);
      held = true;
      return cb({}).finally(() => (held = false));
    },
  };
};

const dir = mkdtempSync(join(tmpdir(), 'two-windows-'));
let codes: Code[] = [];
beforeAll(async () => {
  const here = import.meta.dir;
  const entry = join(dir, 'entry.ts');
  writeFileSync(
    entry,
    ['payDue', 'pots', 'paidBills', '../agents/agentAccounts']
      .map((m) => `export * from '${join(here, m)}';`)
      .join('\n'),
  );
  const built = await Bun.build({ entrypoints: [entry], target: 'bun', define: { 'import.meta.env': '{}' } });
  if (!built.success) throw new AggregateError(built.logs, 'not built');
  const text = await built.outputs[0].text();
  codes = await Promise.all(
    ['a', 'b'].map((n) => {
      writeFileSync(join(dir, `${n}.mjs`), text);
      return import(join(dir, `${n}.mjs`)) as Promise<Code>;
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true }));

type Sent = { bill: number; tx: string };
/** One order, both windows, everything done in them in a random order. Which bills were paid, and by what. */
const world = async (seed: number, o: { list: boolean; lock: boolean; taps: boolean }) => {
  let x = seed * 2654435761;
  const pick = (n: number) => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return (x >>> 8) % n;
  };
  delay = () => pick(4);
  all = codes.map((c) => new Window(c));
  disk = new Map();
  const idb = new IDBFactory();
  stubGlobals({ indexedDB: idb, IDBKeyRange, navigator: o.lock ? { locks: locks() } : {} });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => at.getStore()?.store });
  const [a] = all;
  const id = a.run((c) => {
    c.makePot('1Pot', 'Rent', undefined, NOW);
    const { id } = c.addSubscription(
      {
        potId: '1Pot',
        payee: { name: 'Landlord', address: '1L' },
        amount: { value: 10, currency: 'USD' },
        period: 'day',
        start: NOW - 1000,
        maxCount: null,
      },
      50,
      NOW,
    );
    // No limit: one that is reached would hold a payment until the next day, which is not what this is about.
    c.setAgentDailyCap('1Pot', null);
    return id;
  });
  await settled();
  const sent: Sent[] = [];
  let txs = 0;
  let now = NOW;
  const pay = (w: Window) =>
    w.run((c) => {
      const signed = new Map<string, { from: number; n: number }>();
      return c.payDue(
        {
          bsvUsd: 50,
          bills: o.list ? c.openPaidBills(idb) : null,
          agreed: () => true,
          resolve: async () => (await nap(pick(2)), '1L'),
          sign: async (_p, outs) => {
            const from = c.getSub(id)!.periodIndex;
            await nap(pick(3));
            const tx = `tx${++txs}`;
            signed.set(tx, { from, n: outs.length });
            return { rawTx: tx, txid: tx };
          },
          broadcast: async (tx) => {
            await nap(pick(2));
            // For which bills: from the list, since localStorage can change under a payment that is being signed.
            const [row] = o.list ? (await c.openPaidBills(idb).signed(id)).filter((r) => r.p?.txid === tx) : [];
            const p = (row?.p && { from: row.p.periodIndex, n: row.p.count }) ??
              signed.get(tx) ?? { from: c.getPending(id)!.periodIndex, n: c.getPending(id)!.count };
            if (!sent.some((s) => s.tx === tx)) for (let i = 0; i < p.n; i++) sent.push({ bill: p.from + i, tx });
            if (!pick(6)) throw new Error('no answer');
          },
          txKnown: async (tx) => sent.some((s) => s.tx === tx),
          spendingPaused: async () => false,
        },
        now,
      );
    });
  for (let day = 0; day < 4; day++) {
    await Promise.all(
      all.map(async (w) => {
        await nap(pick(8));
        await pay(w);
        if (o.taps && !pick(2)) {
          await nap(pick(3));
          w.run((c) => (c.pauseSub(id, now), c.resumeSub(id, now)));
        }
      }),
    );
    now += DAY;
  }
  await settled();
  // An old copy can bring back a note that a bill is being paid. With more than one due that holds up the question, for
  // the two minutes such a note is good (pots.ts CLAIM_TTL_MS).
  now += 3 * 60_000 - DAY;
  // The old copy that was written last can be the one from between Pause and Resume.
  a.run((c) => c.resumeSub(id, now));
  await settled();
  for (let i = 0; i < 2; i++)
    for (const w of all) {
      await pay(w);
      await settled();
    }
  const end = a.run((c) => ({ s: c.getSub(id)!, waiting: c.getPending(id) }));
  const twice = sent.filter((s, i) => sent.findIndex((t) => t.bill === s.bill) !== i);
  return { twice, bills: new Set(sent.map((s) => s.bill)).size, end, sent };
};
const many = async (o: Parameters<typeof world>[1], enough = false) => {
  const bad = { unpaid: 0, twice: 0, wrongCount: 0, waiting: 0, first: undefined as unknown };
  for (let seed = 1; seed <= (enough ? 1000 : RUNS) && !(enough && bad.twice); seed++) {
    const r = await world(seed, o);
    if (r.twice.length) bad.twice++;
    // Four days, four bills. Resume starts at the next date, so with it some are skipped, but none is left over.
    const unpaid = r.end.s.periodIndex !== 4 || (!o.taps && r.bills !== 4);
    if (unpaid) bad.unpaid++;
    if (r.end.s.paidCount !== r.bills) bad.wrongCount++;
    if (r.end.waiting) bad.waiting++;
    if (unpaid || r.twice.length || r.end.s.paidCount !== r.bills || r.end.waiting) bad.first ??= { seed, ...r };
  }
  return bad;
};
const none = { unpaid: 0, twice: 0, wrongCount: 0, waiting: 0, first: undefined };

for (const lock of [true, false])
  for (const taps of [false, true])
    describe(`${lock ? 'with' : 'without'} Web Locks${taps ? ', and Pause and Resume tapped meanwhile' : ''}`, () => {
      test('no bill is paid twice, and what was paid is what is counted', async () => {
        expect(await many({ list: true, lock, taps })).toEqual(none);
      });
      // So the test above can't pass by not looking: the same without the shared list.
      if (!taps)
        test('without the shared list bills are paid twice here', async () => {
          expect((await many({ list: false, lock, taps }, true)).twice).toBeGreaterThan(0);
        });
    });
