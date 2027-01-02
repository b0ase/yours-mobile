import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { truthLines, type BalanceTruth } from './balanceTruth';
import {
  boundCopyRequests,
  BACKUP_READ_TRIES,
  PREVIEW_CALL_MS,
  retryRead,
  boundRemoteCalls,
  clearRestoreView,
  getRestoreView,
  noteRestoreProgress,
  restoreLines,
  rowsIn,
  setRestoreView,
} from './restoreProgress';
import { summarizeActive, switchToLocalVerified, type StoreSummary, type SwitchDeps } from './restoreFromRemote';

const usd = (n: number) => `$${((n * 50) / 100_000_000).toFixed(2)}`;
afterEach(() => clearRestoreView());

const REMOTE_SUMMARY: StoreSummary = { outputs: 4, spendableSats: 190_000, actions: 6 };
const EMPTY: StoreSummary = { outputs: 0, spendableSats: 0, actions: 0 };

/** A restore whose copy is slow: the test watches the card's lines (as the BALANCE_TRUTH answer builds them) meanwhile. */
function slowRestore(copyMs: number) {
  let active: 'remote' | 'local' = 'remote';
  let copied = false;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const deps: SwitchDeps = {
    remoteUrl: 'https://backup.test',
    activeRemoteUrl: () => (active === 'remote' ? 'https://backup.test' : undefined),
    setActiveStorage: async (t) => {
      if (t === 'local') {
        await sleep(copyMs);
        copied = true;
        active = 'local';
      } else active = 'remote';
    },
    summarize: async () => (copied ? REMOTE_SUMMARY : active === 'remote' ? REMOTE_SUMMARY : EMPTY),
    pullRemote: async () => undefined,
    onPreview: (r) =>
      setRestoreView({ phase: 'copying', arrivingSats: r.spendableSats, done: 0, total: r.outputs + r.actions }),
    onChecking: () => {
      const v = getRestoreView();
      if (v) setRestoreView({ ...v, phase: 'checking', done: v.total });
    },
    onFinished: () => clearRestoreView(),
  };
  return { deps, isCopied: () => copied };
}
const cardLines = () => {
  const t: BalanceTruth = { held: [], arrivingSats: 0, syncApplies: false, restore: getRestoreView() };
  return truthLines(t, usd, Date.now());
};

describe('restore: the backup total shows while the wallet copies itself', () => {
  test('the card shows the backup total within seconds, while the (slow) copy is still running', async () => {
    const { deps, isCopied } = slowRestore(400);
    const t0 = Date.now();
    const done = switchToLocalVerified(deps);
    await new Promise((r) => setTimeout(r, 50));
    expect(isCopied()).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const lines = cardLines();
    expect(lines.find((l) => l.kind === 'arriving')?.text).toBe('Arriving: $0.10');
    expect(lines.find((l) => l.kind === 'progress')?.text).toBe('Loading your wallet: 0 of 10');
    const r = await done;
    expect(r.ok).toBe(true);
  });

  test('it is display only: no part of the restore result or the wallet summaries carries it as spendable', async () => {
    const { deps } = slowRestore(50);
    let sawWhileCopying: StoreSummary | undefined;
    const base = deps.setActiveStorage;
    deps.setActiveStorage = async (t) => {
      // The wallet's own read during the copy: the device holds nothing spendable yet.
      sawWhileCopying = await deps.summarize();
      await base(t);
    };
    deps.summarize = async () => EMPTY;
    const preview = getRestoreView;
    const p = switchToLocalVerified({
      ...deps,
      summarizeBackup: async () => REMOTE_SUMMARY,
      summarize: async () => EMPTY,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(preview()?.arrivingSats).toBe(190_000);
    expect(sawWhileCopying?.spendableSats ?? 0).toBe(0);
    await p;
  });

  test('balance reads complete during the copy, and the card then switches to the real balance', async () => {
    // The copy holds until the test lets it go, so reads made meanwhile are inside the copy whatever the machine's
    // load (a 200 ms wall-clock window here failed under the full suite). `done` is always awaited: a run left going
    // would be joined by the next test's switch (runningSwitches) and hand it this run's result.
    const { deps, isCopied } = slowRestore(0);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let copying!: () => void;
    const inCopy = new Promise<void>((r) => (copying = r));
    const copy = deps.setActiveStorage;
    deps.setActiveStorage = async (t) => {
      if (t === 'local') {
        copying();
        await held;
      }
      await copy(t);
    };
    const done = switchToLocalVerified(deps);
    try {
      await inCopy;
      for (let i = 0; i < 5; i++) await deps.summarize();
      expect(isCopied()).toBe(false);
      expect(cardLines().some((l) => l.kind === 'arriving')).toBe(true);
    } finally {
      release();
      await done;
    }
    expect(getRestoreView()).toBeNull();
    expect(cardLines().some((l) => l.kind === 'arriving' || l.kind === 'progress')).toBe(false);
  });

  test('a failed restore also takes the line away', async () => {
    const { deps } = slowRestore(10);
    deps.setActiveStorage = async (t) => {
      if (t === 'local') throw new Error('boom');
    };
    const r = await switchToLocalVerified(deps);
    expect(r.ok).toBe(false);
    expect(getRestoreView()).toBeNull();
  });

  test('the checking phase says so', () => {
    setRestoreView({ phase: 'checking', arrivingSats: 100_000, done: 10, total: 10 });
    expect(restoreLines(getRestoreView(), usd).map((l) => l.text)).toEqual([
      'Arriving: $0.05',
      'Loading your wallet: checking your coins',
    ]);
  });

  test('hidden balance leaves the amount out; progress stays', () => {
    setRestoreView({ phase: 'copying', arrivingSats: 100_000, done: 2, total: 9 });
    expect(restoreLines(getRestoreView(), usd, { hideAmounts: true }).map((l) => l.kind)).toEqual(['progress']);
  });

  test('progress never passes the total and never goes back', () => {
    setRestoreView({ phase: 'copying', arrivingSats: 1, done: 0, total: 10 });
    noteRestoreProgress(4);
    noteRestoreProgress(2);
    expect(getRestoreView()?.done).toBe(4);
    noteRestoreProgress(99);
    expect(getRestoreView()?.done).toBe(10);
    clearRestoreView();
    noteRestoreProgress(5);
    expect(getRestoreView()).toBeNull();
  });
});

describe('restore: the copy asks for short pieces', () => {
  test('pages are capped, each request has a deadline, and the method is put back', async () => {
    const seen: number[] = [];
    let hang = false;
    const store = {
      getSyncChunk: async (a: Record<string, unknown>) => {
        seen.push(Number(a.maxItems));
        if (hang) await new Promise(() => undefined);
        return { outputs: [1, 2], transactions: [1] };
      },
    };
    const orig = store.getSyncChunk;
    let rows = 0;
    const undo = boundCopyRequests(store, { maxItems: 100, callMs: 30, onRows: (n) => (rows += n), tries: 1 });
    await store.getSyncChunk({ maxItems: 1000 });
    expect(seen).toEqual([100]);
    expect(rows).toBe(3);
    hang = true;
    await expect(store.getSyncChunk({})).rejects.toThrow(/did not answer/);
    undo();
    expect(store.getSyncChunk).toBe(orig);
    expect(rowsIn(null)).toBe(0);
  });

  test("the backup's first read uses small pages and a deadline", async () => {
    const limits: number[] = [];
    const wallet = {
      listOutputs: async (a: { basket: string; limit: number; offset: number }) => {
        if (a.basket !== 'default') return { totalOutputs: 0, outputs: [] };
        limits.push(a.limit);
        const n = Math.min(a.limit, 7 - a.offset);
        return { totalOutputs: 7, outputs: Array.from({ length: n }, () => ({ satoshis: 10, spendable: true })) };
      },
      listActions: async () => ({ totalActions: 3 }),
    };
    expect(await summarizeActive(wallet, { pageSize: 3, callMs: 50 })).toMatchObject({
      outputs: 7,
      spendableSats: 70,
      actions: 3,
    });
    expect(limits).toEqual([3, 3, 3]);
    const hung = { listOutputs: () => new Promise<never>(() => undefined), listActions: wallet.listActions };
    await expect(summarizeActive(hung, { callMs: 20 })).rejects.toThrow(/did not answer/);
  });
});

describe('a move never waits on a stalled backup for ever (RB, 6 Dec 2026)', () => {
  test('each backup call the switch or pull makes gets a deadline; the store is put back after', async () => {
    class Client {
      endpointUrl = 'https://wallet.1sat.app';
      processSyncChunk() {
        return new Promise(() => undefined); // a backup that never answers
      }
      async setActive() {
        return 1;
      }
    }
    const c = new Client();
    const undo = boundRemoteCalls(c, { callMs: 20 });
    const t0 = Date.now();
    await expect((c as unknown as { processSyncChunk: () => Promise<unknown> }).processSyncChunk()).rejects.toThrow(
      /the backup \(processSyncChunk\) did not answer/,
    );
    expect(Date.now() - t0).toBeLessThan(1_000);
    // A call that answers is passed through.
    expect(await c.setActive()).toBe(1);
    undo();
    expect(Object.prototype.hasOwnProperty.call(c, 'processSyncChunk')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(c, 'setActive')).toBe(false);
  });
});

describe("one slow answer from 1Sat's backup no longer fails the move (F-485 to F-536)", () => {
  test('a read is tried again after a failure, up to its tries; the last failure is thrown as it came', async () => {
    let n = 0;
    expect(
      await retryRead(
        async () => {
          if (++n < 2) throw new Error('network: slow');
          return 'ok';
        },
        { waitsMs: [0] },
      ),
    ).toBe('ok');
    expect(n).toBe(2);
    let m = 0;
    await expect(
      retryRead(
        async () => {
          m++;
          throw new Error(`network: try ${m}`);
        },
        { tries: 3, waitsMs: [0] },
      ),
    ).rejects.toThrow('network: try 3');
    expect(m).toBe(3);
    expect(BACKUP_READ_TRIES).toBe(3);
    expect(PREVIEW_CALL_MS).toBeGreaterThanOrEqual(15_000);
  });

  test('a copy page that misses its deadline once is asked for again, and counted once', async () => {
    let calls = 0;
    const store = {
      getSyncChunk: async () => {
        if (++calls === 1) await new Promise(() => undefined);
        return { outputs: [1, 2], transactions: [] };
      },
    };
    let rows = 0;
    const undo = boundCopyRequests(store, { callMs: 30, tries: 2, waitsMs: [0], onRows: (r) => (rows += r) });
    expect(await store.getSyncChunk()).toEqual({ outputs: [1, 2], transactions: [] });
    expect(calls).toBe(2);
    expect(rows).toBe(2);
    undo();
  });

  test("the move's outer deadline leaves a copy page's own retries alone; other calls still get it", async () => {
    let calls = 0;
    const store = {
      getSyncChunk: async () => {
        if (++calls === 1) await new Promise(() => undefined);
        return { outputs: [1], transactions: [] };
      },
      processSyncChunk: () => new Promise<never>(() => undefined),
    };
    const undoCopy = boundCopyRequests(store, { callMs: 40, tries: 2, waitsMs: [0] });
    const undoAll = boundRemoteCalls(store, { callMs: 25 });
    // 40 ms for the missed try, then the answer: past the outer 25 ms, so only passes if the outer one stays off.
    expect(await store.getSyncChunk()).toEqual({ outputs: [1], transactions: [] });
    await expect(store.processSyncChunk()).rejects.toThrow(/the backup \(processSyncChunk\) did not answer/);
    undoAll();
    undoCopy();
  });

  test("the backup's first read retries a slow page instead of failing the move", async () => {
    let n = 0;
    const wallet = {
      listOutputs: async (a: { basket: string }) => {
        if (a.basket !== 'default') return { totalOutputs: 0, outputs: [] };
        if (++n === 1) throw new Error('network: the wallet listing did not answer in 15 s');
        return { totalOutputs: 1, outputs: [{ satoshis: 5, spendable: true }] };
      },
      listActions: async () => ({ totalActions: 1 }),
    };
    expect(await summarizeActive(wallet, { callMs: 50, tries: 3, waitsMs: [0] })).toMatchObject({
      outputs: 1,
      spendableSats: 5,
      actions: 1,
    });
    expect(n).toBe(2);
  });

  test('the background asks for the retries on the first read', () => {
    const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
    expect(bg).toMatch(/callMs: PREVIEW_CALL_MS,\s*pageSize: PREVIEW_PAGE,\s*tries: BACKUP_READ_TRIES,/);
  });
});
