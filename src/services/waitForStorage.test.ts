/**
 * waitForStorage (services/localFirst.ts) against the real toolbox WalletStorageManager (wallet-toolbox-client 2.14.5)
 * on a real StorageIdb (fake-indexeddb). Review of #622: the payment check must never free a lock someone else holds,
 * so it only reads the manager's first queue (readerLocks) and never joins it.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { StorageIdb, StorageProvider, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import { waitForStorage } from './localFirst';

let seq = 0;
async function manager() {
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  const db = `wait-${++seq}-${Date.now()}`;
  (s as unknown as { dbName: string }).dbName = db;
  await s.migrate(db, `sik-${db}`);
  await s.makeAvailable();
  const sm = new WalletStorageManager(PrivateKey.fromRandom().toPublicKey().toString(), s);
  await sm.makeAvailable();
  return sm;
}

const queues = (sm: WalletStorageManager) => {
  const m = sm as unknown as { readerLocks: unknown[]; writerLocks: unknown[]; syncLocks: unknown[] };
  return { readerLocks: m.readerLocks, writerLocks: m.writerLocks, syncLocks: m.syncLocks };
};
const snapshot = (sm: WalletStorageManager) => {
  const q = queues(sm);
  return { readerLocks: [...q.readerLocks], writerLocks: [...q.writerLocks], syncLocks: [...q.syncLocks] };
};

/** A writer (as createAction or a copy runs) that holds the locks until `end` is called. */
function holdWriter(sm: WalletStorageManager) {
  let end: () => void = () => undefined;
  const held = new Promise<void>((r) => (end = r));
  let entered: () => void = () => undefined;
  const inside = new Promise<void>((r) => (entered = r));
  const done = sm.runAsWriter(async () => {
    entered();
    await held;
    return 'wrote';
  });
  return { inside, end: () => end(), done };
}

afterEach(() => void jest.useRealTimers());
/** What `p` has answered so far, every step that is ready done and no time passed (the clock is moved by hand). */
const watch = <T>(p: Promise<T>) => {
  const seen: { value?: T } = {};
  void p.then((v) => void (seen.value = v));
  return async (ms = 0) => {
    for (let i = 0; i <= ms; i++) {
      if (i) jest.advanceTimersByTime(1);
      for (let n = 0; n < 10; n++) await Promise.resolve();
    }
    return seen.value;
  };
};

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('waitForStorage on the real WalletStorageManager', () => {
  test('(a) a writer holds the lock: false at the limit, and every queue exactly as it was', async () => {
    const sm = await manager();
    const w = holdWriter(sm);
    await w.inside;
    const before = snapshot(sm);
    expect(before.readerLocks.length).toBe(1);
    expect(before.writerLocks.length).toBe(1);
    jest.useFakeTimers();
    const after = watch(waitForStorage(sm, 60, 5));
    expect(await after(59)).toBeUndefined();
    expect(await after(1)).toBe(false);
    jest.useRealTimers();
    expect(snapshot(sm)).toEqual(before);
    // The same entries, not merely the same lengths.
    queues(sm).readerLocks.forEach((e, i) => expect(e).toBe(before.readerLocks[i]));
    w.end();
    expect(await w.done).toBe('wrote');
    expect(snapshot(sm)).toEqual({ readerLocks: [], writerLocks: [], syncLocks: [] });
  });

  test('(b) the queue is free: true at once, and the queue left empty', async () => {
    const sm = await manager();
    jest.useFakeTimers();
    expect(await watch(waitForStorage(sm, 1_000, 5))()).toBe(true); // no time has passed
    jest.useRealTimers();
    expect(snapshot(sm)).toEqual({ readerLocks: [], writerLocks: [], syncLocks: [] });
  });

  test('(c) a check that timed out leaves nothing behind: when the holder ends, the next in line gets the lock', async () => {
    const sm = await manager();
    const first = holdWriter(sm);
    await first.inside;
    // A second writer queued behind it (a payment that queued itself, say).
    const second = holdWriter(sm);
    await tick();
    expect(queues(sm).readerLocks.length).toBe(2);
    expect(await waitForStorage(sm, 30, 5)).toBe(false);
    expect(queues(sm).readerLocks.length).toBe(2);
    // The first ends: the second, and only it, now holds the lock. Nothing of the timed-out check is there to wake
    // or to release, so the second keeps its lock until it ends.
    first.end();
    await first.done;
    await second.inside;
    expect(queues(sm).readerLocks.length).toBe(1);
    expect(queues(sm).writerLocks.length).toBe(1);
    await tick(20);
    expect(queues(sm).readerLocks.length).toBe(1);
    // A third waiting on the second is not let in early.
    let thirdIn = false;
    const third = sm.runAsReader(async () => {
      thirdIn = true;
    });
    await tick(20);
    expect(thirdIn).toBe(false);
    second.end();
    await second.done;
    await third;
    expect(thirdIn).toBe(true);
    expect(snapshot(sm)).toEqual({ readerLocks: [], writerLocks: [], syncLocks: [] });
  });

  test('a holder that ends within the wait: true, with the queue as the toolbox left it', async () => {
    const sm = await manager();
    const w = holdWriter(sm);
    await w.inside;
    setTimeout(() => w.end(), 20);
    expect(await waitForStorage(sm, 2_000, 5)).toBe(true);
    await w.done;
    expect(snapshot(sm)).toEqual({ readerLocks: [], writerLocks: [], syncLocks: [] });
  });
});
