/** When the search after a restore runs, when it waits, when it is over, and what it says (services/changeSearch.ts). */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BATTERY_REST_MS,
  changeSearchLine,
  MOST_TRIES,
  searchForChange,
  verdict,
  waitAfter,
  wanted,
  type ChangeSearch,
  type ChangeSearchDeps,
} from './changeSearch';
import { changeSearchStore, wantChangeSearch } from './changeSearchStore';
import { phoneOnBattery } from './onBattery';
import { truthLines } from './balanceTruth';
import { seedChangeKV, seedChangeKey } from './seedChangeWiring';
import type { SeedChangeReport } from './seedChange';

const report = (o: Partial<SeedChangeReport> = {}) =>
  ({
    done: true,
    paused: false,
    addedSats: 0,
    gaveUp: 0,
    failed: 0,
    pendingSats: 0,
    heldSats: 0,
    unread: 0,
    unsaved: false,
    retry: 0,
    ...o,
  }) as SeedChangeReport;
const world = (reports: (SeedChangeReport | Error)[], o: Partial<ChangeSearchDeps> = {}) => {
  const w = { kept: wanted(0) as ChangeSearch | null, runs: 0, added: 0, now: 0 };
  const d: ChangeSearchDeps = {
    store: { load: async () => structuredClone(w.kept), save: async (s) => void (w.kept = structuredClone(s)) },
    here: () => true,
    onDevice: () => true,
    online: () => true,
    run: async () => {
      const r = reports[Math.min(w.runs++, reports.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    },
    added: (n) => void (w.added += n),
    now: () => w.now,
    rest: async () => undefined,
    ...o,
  };
  return Object.assign(w, { open: () => searchForChange(d) });
};

test('an account that was not just brought back: nothing is read or asked', async () => {
  const w = world([report()]);
  w.kept = null;
  expect(await w.open()).toBe('nothing');
  expect(w.runs).toBe(0);
});

test('only on this device’s own records, online, and with the account open', async () => {
  for (const no of ['here', 'onDevice', 'online'] as const) {
    const w = world([report()], { [no]: () => false });
    expect(await w.open()).toBe('later');
    expect([no, w.runs, w.kept!.state]).toEqual([no, 0, 'looking']);
  }
});

test('it goes on until the search says it is finished, and adds up what it found', async () => {
  const w = world([
    report({ done: false, paused: true, addedSats: 5 }),
    report({ done: false, paused: true }),
    report({ addedSats: 7 }),
  ]);
  expect(await w.open()).toBe('done');
  expect([w.runs, w.added, w.kept!.addedSats]).toEqual([3, 12, 12]);
  expect(await w.open()).toBe('nothing');
});

test('"finished" with anything skipped, not added or waiting for a block is not finished', () => {
  expect(verdict(report())).toBe('complete');
  for (const o of [
    { gaveUp: 1 },
    { failed: 1 },
    { pendingSats: 1 },
    { heldSats: 1 },
    { unread: 1 },
    { done: false },
    { error: 'x' },
  ])
    expect(verdict(report(o))).toBe('again');
});

test('locked or switched during a run: its "finished" is not believed', async () => {
  let here = true;
  const w = world([report()], {
    here: () => here,
    run: async () => ((here = false), report()),
  });
  expect(await w.open()).toBe('later');
  expect(w.kept!.state).toBe('looking');
});

test('on a phone’s battery: one run, then a rest until it is charging or half a day has gone', async () => {
  let battery = true;
  const more = report({ done: false, paused: true });
  const w = world([more, more, more, report()], { onBattery: async () => battery });
  expect([await w.open(), w.runs]).toEqual(['later', 1]);
  expect(changeSearchLine(w.kept, 0, String)).toContain('while your phone is charging');
  w.now = BATTERY_REST_MS - 1;
  expect([await w.open(), w.runs]).toEqual(['later', 1]);
  w.now = BATTERY_REST_MS;
  expect([await w.open(), w.runs]).toEqual(['later', 2]);
  battery = false; // plugged in: it goes on at once, to the end
  expect([await w.open(), w.runs, w.kept?.state]).toEqual(['done', 4, 'done']);
});

test('only an Android phone that says it isn’t charging counts as on its battery', async () => {
  const phone = (charging: boolean) => ({ userAgent: 'Linux; Android 15', getBattery: async () => ({ charging }) });
  expect(await phoneOnBattery(phone(false))).toBe(true);
  expect(await phoneOnBattery(phone(true))).toBe(false);
  expect(await phoneOnBattery({ ...phone(false), userAgent: 'Macintosh' })).toBe(false);
  expect(await phoneOnBattery({ userAgent: 'iPhone' })).toBe(false);
  expect(await phoneOnBattery({ userAgent: 'Android', getBattery: () => Promise.reject(new Error('no')) })).toBe(false);
});

test('a damaged scan stops it at once, one that can’t be read now is tried again; stopped, the bulk is let go', async () => {
  let cut = 0;
  const stopped = async () => void cut++;
  const bad = world([report({ done: false, error: 'x', damaged: 'damaged' })], { stopped });
  expect([await bad.open(), cut]).toEqual(['stopped', 1]);
  const later = world([report({ done: false, error: 'x', damaged: 'unreadable' })], { stopped });
  expect([await later.open(), cut]).toEqual(['again', 1]);
  later.kept!.tries = MOST_TRIES - 1;
  later.now = 48 * 3600_000;
  expect([await later.open(), cut]).toEqual(['stopped', 2]);
});

test('each time it can’t finish it waits longer, and at last says so instead of trying for ever', async () => {
  const w = world([new Error('no answer')]);
  let tries = 0;
  while ((await w.open()) !== 'stopped') {
    tries++;
    expect(w.kept!.state).toBe('again');
    w.now += waitAfter(tries) - 1;
    expect(await w.open()).toBe('later');
    w.now += 1;
  }
  expect(w.runs).toBe(MOST_TRIES);
  expect(await w.open()).toBe('nothing');
  expect(waitAfter(1)).toBe(600_000);
  expect(waitAfter(50)).toBe(24 * 3600_000);
  // A clock set back doesn't hold it for years.
  const back = world([report()]);
  back.kept = { ...wanted(0), state: 'again', tries: 1, at: 9e12 };
  expect(await back.open()).toBe('done');
});

describe('what it says', () => {
  const s = (o: Partial<ChangeSearch>): ChangeSearch => ({ ...wanted(0), ...o });
  const line = (o: Partial<ChangeSearch>, hide = false) => changeSearchLine(s(o), 1000, (n) => `${n} sats`, hide);
  test('each state, and no amount while amounts are hidden', () => {
    expect(line({})).toBe('Still looking for older change.');
    expect(line({ addedSats: 9 })).toBe('Still looking for older change. Found so far: 9 sats.');
    expect(line({ state: 'again' })).toMatch(/Couldn’t finish.*tries again by itself/);
    expect(line({ state: 'stopped' })).toMatch(/Settings › Troubleshooting › Recover change/);
    expect(line({ state: 'done', at: 0, addedSats: 9 })).toBe('Found 9 sats of older change.');
    expect(line({ state: 'done', at: 0 })).toBe('');
    expect(changeSearchLine(null, 0, String)).toBe('');
    expect(line({ state: 'again', heldSats: 7 })).toMatch(/7 sats was found and isn’t in your balance yet/);
    for (const state of ['looking', 'again', 'stopped', 'done'] as const)
      expect(line({ state, at: 0, addedSats: 9, heldSats: 9 }, true)).not.toContain('9');
  });
  test('it is one of the balance card’s lines', () => {
    const t = { held: [], arrivingSats: 0, syncApplies: false, changeSearch: s({}) };
    expect(truthLines(t, String, 0).map((l) => l.text)).toEqual(['Still looking for older change.']);
    expect(truthLines({ ...t, changeSearch: null }, String, 0)).toEqual([]);
  });
});

describe('asked for when an account comes back from its words', () => {
  const g = globalThis as { chrome?: unknown };
  const was = g.chrome;
  let local: Record<string, unknown> = {};
  beforeEach(() => {
    local = {};
    g.chrome = {
      storage: {
        local: {
          get: async (k: string) => (k in local ? { [k]: structuredClone(local[k]) } : {}),
          set: async (o: object) => void Object.assign(local, structuredClone(o)),
          remove: async (k: string) => void delete local[k],
        },
      },
    };
  });
  afterAll(() => void (g.chrome = was));
  test('the scan saved on this device is left as it is: the search’s first run begins a new one from it', async () => {
    const me = '02' + 'ab'.repeat(32);
    await seedChangeKV(me).save({ v: 3 } as never);
    const was = structuredClone(local[seedChangeKey(me)]);
    await wantChangeSearch(me, 5);
    expect(local[seedChangeKey(me)]).toEqual(was);
    expect(await changeSearchStore(me).load()).toEqual(wanted(5));
  });
  test('a full store: the count of tries still moves, so it ends', async () => {
    const me = '02' + 'ef'.repeat(32);
    await wantChangeSearch(me, 0);
    const chrome = g.chrome as { storage: { local: { set: unknown } } };
    chrome.storage.local.set = async () => Promise.reject(new Error('full'));
    let now = 0;
    let runs = 0;
    const open = () =>
      searchForChange({
        store: changeSearchStore(me),
        here: () => true,
        onDevice: () => true,
        online: () => true,
        run: async () => (runs++, report({ done: false, paused: true, unsaved: true })),
        added: () => undefined,
        now: () => now,
        rest: async () => undefined,
      });
    for (let i = 0; i < 40; i++) {
      await open();
      now += 25 * 3600_000;
    }
    expect(runs).toBe(MOST_TRIES);
  });
  test('the scan gives way: it is saved only while there is room to spare, and what was saved stays', async () => {
    const me = '02' + '99'.repeat(32);
    await seedChangeKV(me).save({ v: 3, runs: 1 } as never);
    const chrome = g.chrome as { storage: { local: { set: (o: object) => Promise<void> } } };
    const set = chrome.storage.local.set;
    const size = (o: object) => JSON.stringify(o).length;
    const room = size(local) + 10_000;
    chrome.storage.local.set = async (o) => {
      if (size({ ...local, ...o }) > room) throw new Error('full');
      await set(o);
    };
    await expect(seedChangeKV(me).save({ v: 3, runs: 2 } as never)).rejects.toThrow('full');
    expect(await seedChangeKV(me).load()).toEqual({ v: 3, runs: 1 } as never);
    await chrome.storage.local.set({ note: 'x'.repeat(5_000) }); // a payment's note still fits
    expect(size(local)).toBeLessThan(room);
  });
});

test('wiring: after the first address check and on the timer, never moving the records, and stopped with the account', () => {
  const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');
  const bg = src('../background.ts');
  expect(bg).toMatch(/await reviewRestoredUtxos\(a\);\s+addressesChecked = startedUnder;\s+lookForOlderChange\(\);/);
  const fn = bg.slice(
    bg.indexOf('const lookForOlderChange = '),
    bg.indexOf('chrome.alarms.create(ADDRESS_RESYNC_ALARM'),
  );
  expect(fn).toContain('addressesChecked !== gen || storageSwitching()');
  expect(fn).toContain('stop: () => !here()');
  expect(fn).toContain('ctx.storage.isActiveStorageProvider() && !ctx.snapshotLoading()');
  expect(fn).not.toMatch(/moveToDeviceNow|ensureLocal/);
  expect(src('../pages/onboarding/RestoreAccount.tsx')).toMatch(/await wantChangeSearch\(next\.identityKey\)\.catch\(/);
  expect(src('../initWallet.ts')).toMatch(
    /\.find\(\(x\) => x\.pubKeys\?\.identityPubKey === baseWallet\.keyDeriver\.identityKey\)/,
  );
});
