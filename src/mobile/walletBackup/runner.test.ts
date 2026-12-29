/** When a backup runs, on a pretend clock. */
import { beforeEach, describe, expect, test } from 'bun:test';
import type { BackupProblem } from './protocol';
import { EVERY_MS, LOOK_EVERY_MS, makeRunner, type Runner } from './runner';

let now: number;
let stored: string;
let saved: string;
let state: { on: boolean; triedAt?: number; problem?: BackupProblem | null };
let ran: number[];
let fails: BackupProblem | null;
let during: (() => void) | null;
let r: Runner;

beforeEach(() => {
  now = 1_000_000_000;
  stored = 'a';
  saved = '';
  state = { on: true };
  ran = [];
  fails = null;
  during = null;
  r = makeRunner({
    now: () => now,
    look: async () => ({ mark: stored, unsent: stored !== saved }),
    last: async () => state,
    run: async () => {
      ran.push(now);
      const mark = stored;
      during?.();
      state = { ...state, triedAt: now, problem: fails };
      if (fails) return { on: true };
      saved = mark;
      return { on: true, mark };
    },
  });
});
/** Let time pass, looking as often as the wallet does. */
const pass = async (ms: number) => {
  for (const end = now + ms; now < end; ) {
    now += LOOK_EVERY_MS;
    await r.tick();
  }
};

describe('the runner', () => {
  test('on open, then not again while nothing changes', async () => {
    await r.opened();
    expect(ran.length).toBe(1);
    await pass(60 * 60_000);
    expect(ran.length).toBe(1);
  });

  test('30 seconds after the last change, not before', async () => {
    await r.opened();
    await pass(EVERY_MS);
    const t = now;
    stored = 'b';
    await pass(20_000);
    stored = 'c';
    await pass(30_000);
    expect(ran.length).toBe(1);
    await pass(20_000);
    expect(ran.length).toBe(2);
    expect(ran[1] - t).toBeGreaterThanOrEqual(50_000);
  });

  test('at most every five minutes, however much changes or however often it is opened', async () => {
    await r.opened();
    for (let i = 0; i < 180; i++) {
      stored = `s${Math.floor(i / 7)}`;
      await pass(10_000);
      if (i % 5 === 0) await r.opened();
    }
    expect(ran.length).toBeGreaterThan(3);
    for (let i = 1; i < ran.length; i++) expect(ran[i] - ran[i - 1]).toBeGreaterThanOrEqual(EVERY_MS);
  });

  test('when put away: at once if something changed, not if nothing did', async () => {
    await r.opened();
    await pass(EVERY_MS);
    await r.putAway();
    expect(ran.length).toBe(1);
    stored = 'b';
    await r.putAway();
    expect(ran.length).toBe(2);
  });

  test('when put away the five minutes do not count, but something must have changed', async () => {
    await r.opened();
    now += 20_000;
    await r.putAway();
    expect(ran.length).toBe(1);
    stored = 'b';
    now += 5_000;
    await r.putAway();
    await r.putAway();
    expect(ran.length).toBe(2);
    // One that failed is still not saved: the next time it is put away it goes.
    stored = 'c';
    fails = 'offline';
    await r.putAway();
    fails = null;
    now += 5_000;
    await r.putAway();
    expect(ran.length).toBe(4);
    await r.putAway();
    expect(ran.length).toBe(4);
  });

  test('put away while a look is going on: not forgotten', async () => {
    await r.opened();
    stored = 'b';
    const look = r.tick();
    await Promise.all([look, r.putAway()]);
    expect(ran.length).toBe(2);
  });

  test('a change made while it runs goes in the next one', async () => {
    await r.opened();
    await pass(EVERY_MS);
    stored = 'b';
    during = () => (stored = 'c');
    await pass(40_000);
    during = null;
    expect(ran.length).toBe(2);
    await pass(EVERY_MS + 40_000);
    expect(ran.length).toBe(3);
  });

  test('offline: tries again every five minutes; a damaged copy: only when opened again', async () => {
    fails = 'offline';
    await r.opened();
    await pass(2 * EVERY_MS + 10_000);
    expect(ran.length).toBe(3);
    fails = 'damaged';
    await pass(EVERY_MS);
    expect(ran.length).toBe(4);
    await pass(4 * EVERY_MS);
    expect(ran.length).toBe(4);
    await r.opened();
    expect(ran.length).toBe(5);
  });

  test('off: never', async () => {
    state.on = false;
    await r.opened();
    stored = 'b';
    await pass(EVERY_MS * 2);
    await r.putAway();
    expect(ran).toEqual([]);
  });

  test('a clock that was set back does not stop it', async () => {
    state.triedAt = now + 86_400_000;
    await r.opened();
    expect(ran.length).toBe(1);
  });

  test('the address book can say that something changed', async () => {
    await r.opened();
    await pass(EVERY_MS);
    r.changed();
    await pass(40_000);
    expect(ran.length).toBe(2);
  });
});
