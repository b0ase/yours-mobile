import 'fake-indexeddb/auto';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StorageIdb, StorageProvider, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import { createAboutToPay, PUSH_HOLD_MS, PUSH_LOOK_MS } from './aboutToPay';
import {
  BACKOFF_MS,
  PULL_MIN_GAP_MS,
  PULL_STALE_MS,
  PULL_TIMER_MS,
  PUSH_DELAY_MS,
  SLOW_SYNC_MS,
  WAIT_BACKOFF_MS,
  backupBeforeSend,
  createDeviceSync,
  notifyOnWalletChanges,
} from './deviceSync';

/** A fake clock: timers run only when the test advances them. */
const clock = () => {
  let now = 0;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let next = 1;
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = next++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimer: (id: unknown) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    advance: async (ms: number) => {
      now += ms;
      for (const t of timers.filter((t) => t.at <= now)) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
      await new Promise((r) => setTimeout(r, 0));
    },
    pending: () => timers.map((t) => t.at - now),
  };
};

const harness = (over: Partial<Parameters<typeof createDeviceSync>[0]> = {}) => {
  const c = clock();
  const calls: string[] = [];
  const sync = createDeviceSync({
    applies: () => true,
    ensureBackup: async () => true,
    pull: async () => void calls.push('pull'),
    push: async () => void calls.push('push'),
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    ...over,
  });
  return { sync, calls, c };
};

describe('device sync: the owner’s devices stay in step through the backup (2 Nov 2026)', () => {
  test('syncNow pulls the other devices’ changes first, then pushes this one’s', async () => {
    const { sync, calls } = harness();
    expect(await sync.syncNow()).toEqual({ ok: true, pulled: true, pushed: true });
    expect(calls).toEqual(['pull', 'push']);
  });

  test('a change pushes ~20 s later; a burst of changes pushes once', async () => {
    const { sync, calls, c } = harness();
    sync.changed();
    await c.advance(5_000);
    sync.changed();
    sync.changed();
    await c.advance(PUSH_DELAY_MS - 1);
    expect(calls).toEqual([]);
    await c.advance(1);
    expect(calls).toEqual(['push']);
  });

  test('a backup that will not connect backs off: 1, 2, 4 … minutes', async () => {
    let up = false;
    const { sync, calls, c } = harness({ ensureBackup: async () => up });
    const r = await sync.syncNow();
    expect(r.ok).toBe(false);
    expect(c.pending()).toEqual([BACKOFF_MS[0]]);
    await c.advance(BACKOFF_MS[0]);
    expect(c.pending()).toEqual([BACKOFF_MS[1]]);
    up = true;
    await c.advance(BACKOFF_MS[1]);
    // The open's pull failed, so its retry pulls too (review of fix 5: retries used to be pushes only).
    expect(calls).toEqual(['pull', 'push']);
    expect(sync.state().failures).toBe(0);
    expect(sync.state().pendingFull).toBe(false);
  });

  test('not this setup (remote active, or no backup): does nothing', async () => {
    const { sync, calls } = harness({ applies: () => false });
    expect(await sync.syncNow()).toEqual({ ok: true, pulled: false, pushed: false });
    expect(calls).toEqual([]);
  });

  test('never takes storage locks while a site is mid-action; tries again shortly', async () => {
    let busy = true;
    const { sync, calls, c } = harness({ busy: () => busy });
    expect((await sync.syncNow()).ok).toBe(false);
    busy = false;
    await c.advance(PUSH_DELAY_MS);
    expect(calls).toEqual(['pull', 'push']); // a deferred pull is tried again as a pull
  });

  test('review of fix 5: a deferred or failed push stays a push; only a pull that did not happen is retried as one', async () => {
    let fail = true;
    const { sync, calls, c } = harness({
      push: async () => {
        calls.push('push');
        if (fail) throw new Error('backup down');
      },
    });
    expect((await sync.syncNow()).ok).toBe(false); // the pull went through, the push failed
    fail = false;
    await c.advance(BACKOFF_MS[0]);
    expect(calls).toEqual(['pull', 'push', 'push']);
  });

  test('review of 6737dd2c (HIGH): a pull that fails every time never keeps this device off the backup: each run still pushes', async () => {
    const { sync, calls, c } = harness({
      pull: async () => {
        calls.push('pull');
        throw new Error(
          'A page from your backup names a payment this device has no record of, so none of it was taken.',
        );
      },
    });
    expect((await sync.syncNow()).ok).toBe(false);
    sync.changed();
    for (let i = 0; i < 12; i++) await c.advance(30 * 60_000);
    const pulls = calls.filter((x) => x === 'pull').length;
    const pushes = calls.filter((x) => x === 'push').length;
    expect(pulls).toBeGreaterThan(1); // retried as pulls
    expect(pushes).toBe(pulls); // and every run pushed after its failed pull
    expect(calls.slice(0, 2)).toEqual(['pull', 'push']);
    expect(sync.state()).toMatchObject({ pendingFull: true, pendingPush: false });
    expect(sync.state().lastPushOkAt).toBeGreaterThan(0);
  });

  test('review of 6737dd2c: a pushNow waiting for the running run is visible (the coin check steps aside)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: boolean[] = [];
    const { sync } = harness({
      pull: async () => {
        await gate;
        seen.push(sync.pushWaiting());
      },
    });
    const full = sync.syncNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(sync.pushWaiting()).toBe(false);
    const pushing = sync.pushNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(sync.pushWaiting()).toBe(true);
    release();
    await Promise.all([full, pushing]);
    expect(seen).toEqual([true]);
    expect(sync.pushWaiting()).toBe(false);
  });

  test('review of fix 5: pullIfStale pulls when the last good pull is old, paced, never past a back-off', async () => {
    let t = 1_000_000;
    let up = true;
    const { sync, calls, c } = harness({ now: () => t, ensureBackup: async () => up });
    expect(await sync.pullIfStale()).toMatchObject({ ok: true, pulled: true }); // none yet: pulls
    expect(sync.state().lastPullOkAt).toBeGreaterThan(0);
    expect(sync.pullIfStale()).toBeNull(); // just pulled
    expect(sync.pullIfStale(0)).toBeNull(); // asked a moment ago: paced
    t += PULL_MIN_GAP_MS;
    expect(await sync.pullIfStale(0)).toMatchObject({ pulled: true });
    expect(calls).toEqual(['pull', 'push', 'pull', 'push']);
    // A failing backup: the back-off's retry (a pull) is the only one; pullIfStale doesn't add more.
    up = false;
    t += PULL_MIN_GAP_MS;
    expect((await sync.pullIfStale(0))?.ok).toBe(false);
    t += PULL_MIN_GAP_MS;
    expect(sync.pullIfStale(0)).toBeNull();
    up = true;
    await c.advance(BACKOFF_MS[0]);
    expect(calls.slice(-2)).toEqual(['pull', 'push']);
  });

  test('review of fix 5: the open wallet pulls on a timer once the last good pull is an hour old', async () => {
    let t = 0;
    const { sync, calls } = harness({ now: () => t });
    await sync.syncNow();
    t = PULL_STALE_MS - 1;
    expect(sync.pullIfStale()).toBeNull();
    t = PULL_STALE_MS + PULL_TIMER_MS;
    expect(await sync.pullIfStale()).toMatchObject({ pulled: true });
    expect(calls).toEqual(['pull', 'push', 'pull', 'push']);
  });

  test('two requests at once share one run', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    const { sync } = harness({
      pull: async () => {
        calls.push('pull');
        await gate;
      },
      push: async () => void calls.push('push'),
    });
    const a = sync.syncNow();
    const b = sync.syncNow();
    release();
    await Promise.all([a, b]);
    expect(calls).toEqual(['pull', 'push']);
  });

  test('review 20, L6: a pull asked for while a push runs is not swallowed by it: the pull runs once the push is done', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    const { sync } = harness({
      pull: async () => void calls.push('pull'),
      push: async () => {
        calls.push('push');
        await gate;
      },
    });
    const pushing = sync.pushNow();
    await new Promise((r) => setTimeout(r, 0));
    const a = sync.syncNow();
    const b = sync.syncNow(); // a second ask while the first waits: one pull
    release();
    await Promise.all([pushing, a, b]);
    expect(calls).toEqual(['push', 'pull', 'push']);
    expect(await a).toMatchObject({ ok: true, pulled: true });
  });

  test('the rest of a pull that stopped part-way, asked for while that run still pushes: pulled once the run is done', async () => {
    for (const ask of ['syncNow', 'pullMore'] as const) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const calls: string[] = [];
      const { sync } = harness({
        pull: async () => void calls.push('pull'),
        push: async () => {
          calls.push('push');
          await gate;
        },
      });
      const first = sync.syncNow();
      await new Promise((r) => setTimeout(r, 0));
      const rest = sync[ask]();
      release();
      await Promise.all([first, rest]);
      expect(calls).toEqual(ask === 'pullMore' ? ['pull', 'push', 'pull', 'push'] : ['pull', 'push']);
      sync.stop();
      if (ask === 'pullMore') expect(await sync.pullMore()).toMatchObject({ ok: false });
    }
  });

  test('review 20, N4: a pull waiting on a push never runs at the same time as a pushNow that started meanwhile', async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    let active = 0;
    let most = 0;
    let pushes = 0;
    const work = async (what: string, gate?: Promise<void>) => {
      active++;
      most = Math.max(most, active);
      calls.push(what);
      await (gate ?? new Promise((r) => setTimeout(r, 5)));
      active--;
    };
    const calls: string[] = [];
    const { sync } = harness({
      pull: () => work('pull'),
      push: () => work('push', ++pushes === 1 ? gateA : undefined),
    });
    const a = sync.pushNow(); // the debounced push, running
    await new Promise((r) => setTimeout(r, 0));
    const b = sync.pushNow(); // a Store payment's backup-before-send, waiting for it
    const full = sync.syncNow(); // a pull asked for after that: also waits
    releaseA();
    await Promise.all([a, full, b]);
    expect(most).toBe(1);
    expect(calls.filter((c) => c === 'pull').length).toBe(1);
  });

  test('wallet writes report a change, even when they throw', async () => {
    let changes = 0;
    const wallet = {
      createAction: async () => ({ txid: 'a' }),
      internalizeAction: async () => {
        throw new Error('nope');
      },
      listOutputs: async () => ({ outputs: [] }),
    };
    expect(notifyOnWalletChanges(wallet, () => changes++)).toBe(true);
    await wallet.createAction();
    await expect(wallet.internalizeAction()).rejects.toThrow('nope');
    await wallet.listOutputs();
    expect(changes).toBe(2);
  });
});

describe('pushNow / backupBeforeSend: a Store payment is broadcast only after its rows are backed up (P0, 3 Nov 2026)', () => {
  test('pushNow starts a NEW push after the call: it never joins one that began before the rows were written', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    let n = 0;
    const sync = createDeviceSync({
      applies: () => true,
      ensureBackup: async () => true,
      pull: async () => undefined,
      push: async () => {
        const me = ++n;
        order.push(`push${me} start`);
        if (me === 1) await first;
        order.push(`push${me} end`);
      },
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    const early = sync.syncNow(); // a push already in flight (started before the payment's rows existed)
    await new Promise((r) => setTimeout(r, 0));
    const now = sync.pushNow();
    release();
    expect((await early).ok).toBe(true);
    const r = await now;
    expect(r).toEqual({ ok: true, pulled: false, pushed: true });
    expect(order).toEqual(['push1 start', 'push1 end', 'push2 start', 'push2 end']);
  });

  test('pushNow reports a failed push, and waits briefly for a site mid-action before giving up', async () => {
    const failing = createDeviceSync({
      applies: () => true,
      ensureBackup: async () => true,
      pull: async () => undefined,
      push: async () => {
        throw new Error('wallet.1sat.app 503');
      },
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    expect(await failing.pushNow()).toEqual({ ok: false, error: 'wallet.1sat.app 503' });
    let busy = true;
    const waits: number[] = [];
    const busyOne = createDeviceSync({
      applies: () => true,
      ensureBackup: async () => true,
      pull: async () => undefined,
      push: async () => undefined,
      busy: () => busy,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    const stillBusy = await busyOne.pushNow({ busyWaitMs: [1, 1], sleep: async (ms) => void waits.push(ms) });
    expect(stillBusy.ok).toBe(false);
    expect(waits).toEqual([1, 1]);
    const freed = busyOne.pushNow({ busyWaitMs: [1], sleep: async () => void (busy = false) });
    expect(await freed).toEqual({ ok: true, pulled: false, pushed: true });
  });

  test('backupBeforeSend: ok only when the push went through (or the rows live on the remote store)', async () => {
    const quiet = () => undefined;
    const pushed = async () => ({ ok: true as const, pulled: false, pushed: true });
    const failed = async () => ({ ok: false as const, error: 'offline' });
    const yes = () => true;
    const no = () => false;
    expect(await backupBeforeSend({ deviceActive: yes, backupConfigured: yes, pushNow: pushed, log: quiet })).toEqual({
      ok: true,
      how: 'pushed',
    });
    expect(await backupBeforeSend({ deviceActive: yes, backupConfigured: yes, pushNow: failed, log: quiet })).toEqual({
      ok: false,
      error: 'offline',
    });
    // A push that "succeeds" without pushing (backup gone) is not a backup.
    const notPushed = async () => ({ ok: true as const, pulled: false, pushed: false });
    expect(
      (await backupBeforeSend({ deviceActive: yes, backupConfigured: yes, pushNow: notPushed, log: quiet })).ok,
    ).toBe(false);
    const threw = async (): Promise<never> => {
      throw new Error('boom');
    };
    expect(await backupBeforeSend({ deviceActive: yes, backupConfigured: yes, pushNow: threw, log: quiet })).toEqual({
      ok: false,
      error: 'boom',
    });
    const hangs = () => new Promise<never>(() => undefined);
    expect(
      await backupBeforeSend({ deviceActive: yes, backupConfigured: yes, pushNow: hangs, timeoutMs: 5, log: quiet }),
    ).toEqual({ ok: false, error: 'the backup took too long' });
    expect(await backupBeforeSend({ deviceActive: no, backupConfigured: yes, pushNow: failed, log: quiet })).toEqual({
      ok: true,
      how: 'remote-active',
    });
    expect(await backupBeforeSend({ deviceActive: yes, backupConfigured: no, pushNow: failed, log: quiet })).toEqual({
      ok: true,
      how: 'no-backup',
    });
  });
});

describe('the backup state for the honest copy (review 4 Nov 2026, F11)', () => {
  test('lastPushOkAt is set only by a push that went through', async () => {
    let fail = true;
    const sync = createDeviceSync({
      applies: () => true,
      ensureBackup: async () => true,
      pull: async () => undefined,
      push: async () => {
        if (fail) throw new Error('offline');
      },
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    await sync.pushNow();
    expect(sync.state().lastPushOkAt).toBe(0);
    expect(sync.state().failures).toBe(1);
    fail = false;
    await sync.pushNow();
    expect(sync.state().lastPushOkAt).toBeGreaterThan(0);
    expect(sync.state().failures).toBe(0);
  });
});

describe("device sync: a long run says how long it held the storage (owner's seal, 7 Nov 2026)", () => {
  const timedSync = (pullMs: number, pushMs: number) => {
    let t = 0;
    const lines: string[] = [];
    const { sync } = harness({
      pull: async () => void (t += pullMs),
      push: async () => void (t += pushMs),
      now: () => t,
      log: (...a) => void lines.push(a.map(String).join(' ')),
    });
    return { sync, lines };
  };
  test('a full sync at or over SLOW_SYNC_MS logs its pull and push times', async () => {
    const { sync, lines } = timedSync(SLOW_SYNC_MS, 700);
    await sync.syncNow();
    expect(lines).toEqual([`[deviceSync] full took ${SLOW_SYNC_MS + 700} ms (pull ${SLOW_SYNC_MS} ms, push 700 ms)`]);
  });
  test('a quick one logs nothing', async () => {
    const { sync, lines } = timedSync(100, 100);
    await sync.syncNow();
    expect(lines).toEqual([]);
  });
});

describe('device sync: a pull that let an own payment go first carries on in the same run (7 Nov 2026)', () => {
  test("pull 'yielded' → waits for the payment, pulls again from its checkpoint, then pushes", async () => {
    const calls: string[] = [];
    let pulls = 0;
    let release = () => {};
    let paying = true;
    const idle = () => (paying ? new Promise<void>((r) => (release = r)) : Promise.resolve());
    const { sync } = harness({
      pull: async () => {
        calls.push(`pull${++pulls}`);
        if (pulls > 1) return undefined;
        paying = true; // a payment arrived during the first pull, which ended for it
        return 'yielded';
      },
      push: async () => void calls.push('push'),
      yieldTo: { idle },
    });
    paying = false; // the run starts with no payment
    const done = sync.syncNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(['pull1']); // waiting for the payment, not pulling or pushing
    paying = false;
    release();
    expect(await done).toEqual({ ok: true, pulled: true, pushed: true });
    expect(calls).toEqual(['pull1', 'pull2', 'push']);
  });
});

describe('device sync: after waiting for an own payment, the turn is checked again (review 7 Nov 2026, #4)', () => {
  const waitingRun = (after: { applies?: boolean; busy?: boolean }) => {
    let release = () => {};
    let applies = true;
    let busy = false;
    const calls: string[] = [];
    const { sync } = harness({
      applies: () => applies,
      busy: () => busy,
      pull: async () => void calls.push('pull'),
      push: async () => void calls.push('push'),
      yieldTo: { idle: () => new Promise<void>((r) => (release = r)) },
    });
    const done = sync.syncNow();
    return {
      calls,
      sync,
      finish: async () => {
        applies = after.applies ?? true; // the account switched or the wallet locked during the payment
        busy = after.busy ?? false; // a dApp chain started during the payment
        release();
        return done;
      },
    };
  };
  test('no longer applies (account switch, lock): nothing pulled or pushed', async () => {
    const r = waitingRun({ applies: false });
    expect(await r.finish()).toEqual({ ok: true, pulled: false, pushed: false });
    expect(r.calls).toEqual([]);
  });
  test('a site chain is busy now: deferred, nothing taken, the push stays pending', async () => {
    const r = waitingRun({ busy: true });
    expect(await r.finish()).toEqual({ ok: false, error: 'a site action is in progress; sync deferred' });
    expect(r.calls).toEqual([]);
    expect(r.sync.state().pendingPush).toBe(true);
  });
});

describe('a push that waits for a transaction to move on retries soon (services/pushParents.ts)', () => {
  test('"push waits for" is retried within a minute, however many times it failed, not on the 30-minute back-off', async () => {
    let waits = true;
    const { sync, c } = harness({
      push: async () => {
        if (waits) throw new Error(`push waits for ${'ab'.repeat(32)} (unsigned)`);
      },
    });
    for (let i = 0; i < 8; i++) {
      await sync.syncNow();
      expect(c.pending()).toEqual([WAIT_BACKOFF_MS]);
    }
    expect(WAIT_BACKOFF_MS).toBeLessThanOrEqual(60_000);
    waits = false;
    expect((await sync.syncNow()).ok).toBe(true);
    expect(sync.state().failures).toBe(0);
  });

  test('any other failure still climbs the usual back-off', async () => {
    const { sync, c } = harness({
      push: async () => {
        throw new Error('WERR_INTERNAL: An internal error has occurred.');
      },
    });
    await sync.syncNow();
    expect(c.pending()).toEqual([BACKOFF_MS[0]]);
    await sync.syncNow();
    expect(c.pending()).toEqual([BACKOFF_MS[1]]);
  });
});

describe('the wallet closes under a sync (new wallet, 30 Dec 2026)', () => {
  test('the cause: the toolbox’s push on stores that have closed', async () => {
    const open = async (name: string) => {
      const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
      (s as unknown as { dbName: string }).dbName = name;
      await s.migrate(name, name);
      await s.makeAvailable();
      return s;
    };
    const [device, backup] = [await open('closing-device'), await open('closing-backup')];
    const id = `02${'11'.repeat(32)}`;
    const m = new WalletStorageManager(id, device, []);
    const auth = await m.getAuth();
    await m.destroy(); // initWallet's close, with a push still to come
    await expect(m.syncToWriter(auth, backup)).rejects.toThrow('must call "makeAvailable" before accessing "settings"');
  });

  for (const how of ['the stores go away', 'a normal close, which waits for it'] as const)
    test(`closing while a push is being written (${how}): nothing reported as failed, and the backup ends up with it`, async () => {
      const gone = how === 'the stores go away';
      const open = async (name: string) => {
        const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
        (s as unknown as { dbName: string }).dbName = name;
        await s.migrate(name, name);
        await s.makeAvailable();
        return s;
      };
      const id = `02${'22'.repeat(32)}`;
      const session = async () => {
        const [device, backup] = [await open(`midwrite-device-${gone}`), await open(`midwrite-backup-${gone}`)];
        const m = new WalletStorageManager(id, device, []);
        const auth = await m.getAuth();
        const baskets = async (s: StorageIdb) => {
          const { user } = await s.findOrInsertUser(id);
          return (await s.findOutputBaskets({ partial: { userId: user.userId } })).map((b) => b.name);
        };
        return { device, backup, m, auth, baskets };
      };

      const one = await session();
      await one.device.findOrInsertOutputBasket(one.auth.userId!, 'made just before closing');
      const seen: unknown[] = [];
      let raw: unknown;
      const { sync, c } = harness({
        push: async () => {
          try {
            await one.m.syncToWriter(one.auth, one.backup);
          } catch (e) {
            raw = e;
            throw e;
          }
        },
        log: (...a) => seen.push(a),
      });
      // The wallet closes as the first page is being written to the backup.
      const write = one.backup.processSyncChunk.bind(one.backup);
      let pages = 0;
      let closed: Promise<void> | undefined;
      one.backup.processSyncChunk = async (...a) => {
        const page = write(...a);
        if (++pages === 1) {
          sync.stop();
          // The manager's own close takes the storage queue, which the push holds: it runs once the push has ended.
          if (gone) await Promise.all([one.device.destroy(), one.backup.destroy()]);
          else closed = one.m.destroy();
        }
        return page;
      };
      const r = await sync.pushNow();
      await closed;
      if (gone) {
        expect(r).toEqual({ ok: false, error: 'the wallet has closed' });
        expect(pages).toBe(1);
        expect(raw).toBeInstanceOf(Error); // the store ended it, not a stand-in
      } else {
        expect(r.ok).toBe(true);
        await one.backup.destroy();
      }
      expect(seen).toEqual([]);
      expect(c.pending()).toEqual([]);
      expect(sync.state().failures).toBe(0);

      const two = await session();
      const next = harness({ push: async () => void (await two.m.syncToWriter(two.auth, two.backup)) });
      expect((await next.sync.syncNow()).ok).toBe(true);
      expect(await two.baskets(two.backup)).toContain('made just before closing');
      await two.m.destroy();
      await two.backup.destroy();
    });

  test('its waiting push is dropped, and nothing starts or retries on the closed stores', async () => {
    const { sync, calls, c } = harness();
    sync.changed();
    expect(c.pending()).toHaveLength(1);
    sync.stop();
    expect(c.pending()).toEqual([]);
    sync.changed();
    expect(sync.pullIfStale(0)).toBeNull();
    expect((await sync.syncNow()).ok).toBe(false);
    expect((await sync.pushNow()).ok).toBe(false); // never "sent": a Store payment must not go on it
    await c.advance(BACKOFF_MS[5]);
    expect(calls).toEqual([]);
  });

  for (const at of ['pull', 'push'] as const)
    test(`a run in its ${at} ends quietly: no failure logged, reported or retried`, async () => {
      let closed: () => void = () => undefined;
      const gate = new Promise<void>((r) => (closed = r));
      const seen: unknown[] = [];
      const gone = async () => {
        await gate;
        throw new Error('must call "makeAvailable" before accessing "settings"');
      };
      const { sync, c } = harness({
        [at]: gone,
        log: (...a) => seen.push(a),
        onPull: (r) => at === 'pull' && seen.push(r),
      });
      const run = sync.syncNow();
      await new Promise((r) => setTimeout(r, 0));
      sync.stop();
      closed();
      expect(await run).toEqual({ ok: false, error: 'the wallet has closed' });
      expect(seen).toEqual([]);
      expect(c.pending()).toEqual([]);
    });
});

test('something left off a push that may go later: pushed again then, once; a change meanwhile goes as soon as ever', async () => {
  const left: (number | undefined)[] = [60_000];
  const { sync, calls, c } = harness({ leftFor: () => left.shift() });
  sync.changed();
  await c.advance(PUSH_DELAY_MS);
  expect([calls.length, c.pending()]).toEqual([1, [61_000]]);
  await c.advance(61_000);
  expect([calls.length, c.pending()]).toEqual([2, []]);
  left.push(60_000);
  await sync.pushNow();
  sync.changed();
  expect(c.pending()).toEqual([PUSH_DELAY_MS]);
  expect(readFileSync(join(import.meta.dir, '../initWallet.ts'), 'utf8')).toContain('leftFor: planGoesIn,');
});

describe('somebody is about to pay (services/aboutToPay.ts): no push is begun, for two minutes at most', () => {
  const held = () => {
    const open = { now: true };
    const t = { now: 0 };
    const h = harness({ aboutToPay: () => open.now, now: () => t.now });
    const go = async (ms: number) => {
      t.now += ms;
      await h.c.advance(ms);
    };
    return { ...h, open, go };
  };

  test('a change waits while the page is open, and is saved seconds after it closes', async () => {
    const { sync, calls, open, go } = held();
    sync.changed();
    await go(PUSH_DELAY_MS);
    for (let i = 0; i < 6; i++) await go(PUSH_LOOK_MS);
    expect(calls).toEqual([]);
    expect(sync.state()).toMatchObject({ pendingPush: true, failures: 0, scheduled: true });
    open.now = false;
    await go(PUSH_LOOK_MS);
    expect(calls).toEqual(['push']);
  });

  test('a page left open: it goes after two minutes all the same, and again for the next change', async () => {
    const { sync, calls, go } = held();
    for (const pushes of [1, 2]) {
      sync.changed();
      await go(PUSH_DELAY_MS);
      for (let ms = 0; ms < PUSH_HOLD_MS - PUSH_LOOK_MS; ms += PUSH_LOOK_MS) await go(PUSH_LOOK_MS);
      expect(calls).toHaveLength(pushes - 1);
      await go(PUSH_LOOK_MS);
      expect(calls).toHaveLength(pushes);
    }
  });

  test('a site that opens one request after another: the two minutes count from the first, and don’t start again', async () => {
    const t = { now: 0 };
    const pay = createAboutToPay(() => t.now);
    const { sync, calls, c } = harness({ aboutToPay: () => pay.now(), now: () => t.now });
    let n = 0;
    /** A new request every second, each closed as the next one opens, with nothing open for a moment in between. */
    const go = async (ms: number) => {
      for (let i = 0; i < ms; i += 1_000) {
        pay.set(`request ${n}`, false);
        pay.set(`request ${++n}`, true);
        t.now += 1_000;
        await c.advance(1_000);
      }
    };
    await go(10_000);
    sync.changed();
    await go(PUSH_DELAY_MS); // the push is due here, and held back from here
    await go(PUSH_HOLD_MS - PUSH_LOOK_MS);
    expect(calls).toEqual([]);
    await go(2 * PUSH_LOOK_MS);
    expect(calls).toEqual(['push']);
  });

  test('a payment’s own save before it is sent never waits for it', async () => {
    const { sync, calls } = held();
    expect(await sync.pushNow()).toMatchObject({ ok: true, pushed: true });
    expect(calls).toEqual(['push']);
  });

  test('a full sync still pulls; only its push waits', async () => {
    const { sync, calls, open, go } = held();
    expect(await sync.syncNow()).toEqual({ ok: true, pulled: true, pushed: false });
    expect(calls).toEqual(['pull']);
    open.now = false;
    await go(PUSH_LOOK_MS);
    expect(calls).toEqual(['pull', 'push']);
  });
});

test('a page that never says it closed stops counting after two minutes', () => {
  let t = 1_000;
  const a = createAboutToPay(() => t);
  a.set('one', true);
  a.set('two', true);
  a.set('two', false);
  expect(a.now()).toBe(true);
  t += PUSH_HOLD_MS;
  expect(a.now()).toBe(false);
});

test('a site’s request waiting for an answer counts as well', () => {
  const a = createAboutToPay();
  let asked = true;
  a.alsoWhile(() => asked);
  expect(a.now()).toBe(true);
  asked = false;
  expect(a.now()).toBe(false);
});

test('wiring: the Send pages, the wallet’s own approvals and a site’s requests', () => {
  const src = (f: string) => readFileSync(join(import.meta.dir, '..', f), 'utf8');
  for (const [f, call] of [
    ['mobile/wallet/send/SendCard.tsx', 'useAboutToPay();'],
    ['components/SendBsv21View.tsx', 'useAboutToPay();'],
    ['components/approval/ApprovalCard.tsx', 'useAboutToPay();'],
    ['components/SendConfirmation.tsx', 'useAboutToPay(show);'],
  ])
    expect(src(f)).toContain(call);
  expect(src('background.ts')).toContain('aboutToPay.alsoWhile(() => pendingPrompts().length > 0)');
  expect(src('initWallet.ts')).toContain('aboutToPay: () => aboutToPay.now()');
});
