/**
 * A day without the coins being checked against the chain (services/spendingHold.ts): a payment's own coins are checked
 * first, before it is signed. One source answering is enough, at any size of wallet, on the first press.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifySendError } from '../utils/sendErrors';
import {
  AUTO_RESYNC_KEY,
  autoResyncCoins,
  runAutoResyncIfDue,
  type AutoResyncDeps,
  type AutoResyncState,
  type KV,
} from './autoCoinResync';
import { BALANCE_SWITCHES } from './balanceSwitches';
import { installCoinPreflightForWallet, SpentElsewhereError } from './coinPreflight';
import { CHECK_EVERY_MS, checkedLately, checkFirst, HOLD_NO_ANSWER, HOLD_OFFLINE, lastChecked } from './spendingHold';

const ME = 'me';
const txidOf = (n: number) => n.toString(16).padStart(64, '0');
const never = () => new Promise<never>(() => undefined);
type How = 'fine' | 'refuses' | 'hangs' | 'fails';

/**
 * Runs `f` on a clock that moves only when nothing is left to do but wait, straight to the next timer: what is measured
 * is what the code waits for, the same on any machine.
 */
const onItsOwnClock = async <T>(f: () => Promise<T>): Promise<{ got: T; ms: number }> => {
  const real = { setTimeout, clearTimeout, date: Date.now, perf: performance.now };
  const [date, perf] = [Date.now(), performance.now()];
  const waiting = new Map<number, { at: number; run: () => void }>();
  let [now, ids, over] = [0, 0, false];
  const g = globalThis as { setTimeout: unknown; clearTimeout: unknown };
  g.setTimeout = (run: () => void, ms = 0) => (waiting.set(++ids, { at: now + Math.max(0, ms), run }), ids);
  g.clearTimeout = (id: number) => void waiting.delete(id);
  Date.now = () => date + now;
  performance.now = () => perf + now;
  try {
    const got = f().finally(() => void (over = true));
    got.catch(() => undefined);
    for (;;) {
      for (let i = 0; i < 20 && !over; i++) await new Promise((r) => setImmediate(r));
      if (over) return { got: await got, ms: now };
      const next = [...waiting].sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
      if (!next) throw new Error('It waits for something that will never come');
      waiting.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].run();
    }
  } finally {
    Object.assign(g, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
    Date.now = real.date;
    performance.now = real.perf;
  }
};

/** A wallet of `size` coins behind the real check, with what each source does. Times are a twentieth of the real ones. */
const wallet = (
  size: number,
  o: { index?: How; woc?: How; picks?: number; spent?: number[]; okAt?: number; wocTakes?: number } = {},
) => {
  const at = o.okAt ?? Date.now() - CHECK_EVERY_MS;
  const m: Record<string, unknown> = { [AUTO_RESYNC_KEY]: { [ME]: { okAt: at } } };
  const gone = new Set(o.spent ?? []);
  const marked = new Set<number>();
  const w = { planned: 0, aborted: 0, index: 0, woc: 0, marked, kv: m };
  const numberOf = (txid: string) => parseInt(txid, 16);
  const spender = (n: number) => (gone.has(n) ? 'f'.repeat(64) : null);
  const answer = async <T>(how: How | undefined, f: () => T, slow = 0): Promise<T> => {
    if (how === 'hangs') return never();
    if (how === 'refuses' || how === 'fails') throw new Error('no');
    if (slow) await new Promise((r) => setTimeout(r, slow));
    return f();
  };
  let wocAt = 0;
  const storage = {
    createAction: async () => {
      w.planned++;
      const left = Array.from({ length: size }, (_, i) => i + 1).filter((n) => !marked.has(n));
      const take = left.slice(0, o.picks ?? 3);
      if (!take.length) throw Object.assign(new Error('Insufficient funds'), { name: 'WERR_INSUFFICIENT_FUNDS' });
      return {
        reference: `r${w.planned}`,
        inputs: take.map((n) => ({ sourceTxid: txidOf(n), sourceVout: 0, sourceSatoshis: 1_000 })),
      };
    },
    abortAction: async () => (w.aborted++, { aborted: true }),
    isActiveStorageProvider: () => true,
    runAsStorageProvider: async (f: (sp: unknown) => unknown) =>
      f({
        findUsers: async () => [{ userId: 1 }],
        findTransactions: async () => [],
        findOutputs: async ({ partial }: { partial: { txid: string } }) => [{ outputId: numberOf(partial.txid) }],
        updateOutput: async (id: number) => (marked.add(id), 1),
      }),
  };
  const ok = installCoinPreflightForWallet(
    storage,
    {
      txo: {
        getSpends: (ops: string[]) =>
          answer(o.index, () => (w.index++, ops.map((op) => spender(numberOf(op.split('_')[0]))))),
      },
    },
    {
      identityKey: ME,
      kv: { get: async (k) => ({ [k]: m[k] }), set: async (x) => void Object.assign(m, x) },
      lookups: { timeoutMs: 125, aloneMs: 200 },
      // Three requests a second, as the app's limiter lets through (a twentieth of the time: 17 ms apart).
      fetch: (async (_u: string, init: RequestInit) => {
        wocAt = Math.max(wocAt + 17, performance.now());
        const wait = Math.max(wocAt - performance.now(), o.wocTakes ?? 0);
        if (o.woc === 'refuses') return new Response('', { status: 429 });
        const { utxos } = JSON.parse(String(init.body)) as { utxos: { txid: string; vout: number }[] };
        return answer(
          o.woc,
          () => (
            w.woc++,
            Response.json(
              utxos.map((u) => ({
                utxo: u,
                spentIn: spender(numberOf(u.txid)) && { txid: 'f'.repeat(64), status: 'confirmed' },
              })),
            )
          ),
          wait,
        );
      }) as unknown as typeof fetch,
      log: () => undefined,
    },
  );
  expect(ok).toBe(true);
  const pay = async (args: object = { bwxWalletOriginated: false }) => {
    const { got: r, ms } = await onItsOwnClock(() =>
      (storage.createAction as unknown as (a: object) => Promise<{ reference: string }>)(args).then(
        (plan) => plan.reference,
        (e: unknown) => e as Error,
      ),
    );
    return { r, seconds: (ms * 20) / 1000 };
  };
  return Object.assign(w, { pay });
};
const online = (on: boolean) =>
  Object.defineProperty(globalThis.navigator, 'onLine', { value: on, configurable: true });
afterEach(() => {
  BALANCE_SWITCHES.holdAfterADay = true;
  online(true);
});

describe('an honest wallet after a day away: the first press pays', () => {
  for (const size of [10, 500, 5_000])
    for (const picks of [3, size])
      for (const [index, woc] of [
        ['fine', 'fine'],
        ['fine', 'refuses'],
        ['fine', 'hangs'],
        ['fails', 'fine'],
        ['hangs', 'fine'],
      ] as const)
        test(`${size} coins, ${picks === size ? 'all of them' : 'a few'} used; first source ${index}, second ${woc}`, async () => {
          const w = wallet(size, { index, woc, picks });
          const { r, seconds } = await w.pay();
          expect([r, w.aborted]).toEqual(['r1', 0]);
          expect(seconds).toBeLessThan(index === 'fine' ? 5 : 9);
        });
});

test('the first source down and the second slow: it is waited for a little longer, and the payment goes', async () => {
  expect((await wallet(10, { index: 'fails', wocTakes: 200 }).pay()).r).toBe('r1');
});

describe('a wallet that counts coins another device has spent', () => {
  test('they are taken out and others used, however many times that takes', async () => {
    const w = wallet(40, { spent: Array.from({ length: 20 }, (_, i) => i + 1) });
    const { r } = await w.pay();
    expect(r).toBe('r8'); // seven picks with a spent coin in them, all let go
    expect([w.aborted, w.marked.size]).toEqual([7, 20]);
  });
  test('the second source alone says so, in a block: taken out too', async () => {
    const w = wallet(10, { index: 'fails', spent: [1, 2, 3] });
    expect((await w.pay()).r).toBe('r2');
  });
  test('nothing is left: it says the coins were spent elsewhere, and nothing is signed', async () => {
    const { r } = await wallet(3, { spent: [1, 2, 3] }).pay();
    expect(r).toBeInstanceOf(SpentElsewhereError);
  });
});

describe('no source answers', () => {
  test('refused before anything is signed, the coins let go, with the reason; the next press that gets an answer pays', async () => {
    for (const how of ['fails', 'hangs'] as const) {
      const w = wallet(10, { index: how, woc: how });
      const { r, seconds } = await w.pay();
      expect((r as Error).message).toBe(HOLD_NO_ANSWER);
      expect(classifySendError(r)).toMatchObject({ moneyMoved: 'no', message: HOLD_NO_ANSWER });
      expect([w.planned, w.aborted]).toEqual([1, 1]);
      expect(seconds).toBeLessThan(9);
    }
  });
  test('the browser’s word on the connection only picks the words: a check that gets through pays all the same', async () => {
    online(false);
    expect(((await wallet(10, { index: 'fails', woc: 'fails' }).pay()).r as Error).message).toBe(HOLD_OFFLINE);
    expect((await wallet(10).pay()).r).toBe('r1');
  });
});

describe('when it applies', () => {
  test('checked within the day, never checked here, or switched off: a site’s payment asks nothing, as before', async () => {
    for (const okAt of [Date.now(), Date.now() - CHECK_EVERY_MS + 60_000]) {
      const w = wallet(10, { okAt });
      expect([(await w.pay()).r, w.index + w.woc]).toEqual(['r1', 0]);
    }
    const fresh = wallet(10);
    fresh.kv[AUTO_RESYNC_KEY] = {};
    expect([(await fresh.pay()).r, fresh.index]).toEqual(['r1', 0]);
    BALANCE_SWITCHES.holdAfterADay = false;
    const off = wallet(10, { index: 'fails', woc: 'fails' });
    expect((await off.pay()).r).toBe('r1');
  });
  test('coins the caller named are never changed for others', async () => {
    const w = wallet(10, { spent: [1] });
    expect((await w.pay({ inputs: [{}] })).r).toBe('r1');
    expect([w.aborted, w.marked.size]).toEqual([0, 0]);
  });
  test('a time from a clock that was far ahead proves nothing; a fault reading it holds nobody', async () => {
    expect(checkedLately(Date.now() + 30 * CHECK_EVERY_MS, Date.now())).toBe(false);
    expect(await checkFirst({ get: async () => Promise.reject(new Error('storage')) }, ME)).toBe(false);
  });
});

describe('the check of the whole wallet', () => {
  const op = (n: number) => `${txidOf(n)}_0`;
  const kv = () => {
    const m: Record<string, unknown> = {};
    const s: KV = { get: async (k) => ({ [k]: m[k] }), set: async (x) => void Object.assign(m, x) };
    return Object.assign(s, { ok: () => (m[AUTO_RESYNC_KEY] as AutoResyncState)?.[ME]?.okAt });
  };
  const deps = (o: Partial<AutoResyncDeps>): AutoResyncDeps => ({
    coins: [op(1)],
    cleared: {},
    ownPendingTxids: new Set(),
    ownPendingInputs: new Set(),
    getSpends: async (b) => b.map(() => null),
    markSpent: async () => 1,
    markUnspent: async () => 1,
    sleep: async () => undefined,
    ...o,
  });
  const down = async () => Promise.reject(new Error('down'));

  test('every coin answered for by one source or the other counts as checked; a silent source alone doesn’t stop it', async () => {
    const run = async (o: Partial<AutoResyncDeps>) => {
      const k = kv();
      await runAutoResyncIfDue(ME, k, async () => deps(o), Date.now());
      return k.ok() !== undefined;
    };
    expect(await run({})).toBe(true);
    expect(await run({ getSpends: down })).toBe(false);
    expect(await run({ getSpends: down, many: async () => new Map([[op(1), 'unspent']]) })).toBe(true);
    expect(await run({ getSpends: down, many: down })).toBe(false);
  });

  test('it counts as checked before the second look at every coin, which takes minutes', async () => {
    const k = kv();
    let after: number | undefined;
    let looked = 0;
    await runAutoResyncIfDue(
      ME,
      k,
      async () =>
        deps({
          coins: Array.from({ length: 100 }, (_, i) => op(i + 1)),
          // The one the first source calls spent is settled before that.
          getSpends: async (b) => b.map((o) => (o === op(70) ? 'f'.repeat(64) : null)),
          woc: async (o) => {
            if (looked++ === 1) after = k.ok();
            return o === op(70) ? { txid: 'f'.repeat(64), confirmed: true } : null;
          },
        }),
      Date.now(),
    );
    expect([after !== undefined, looked]).toEqual([true, 100]);
  });

  test('a second source that fails isn’t asked about every coin: later checks would wait for that', async () => {
    let asked = 0;
    await autoResyncCoins(
      deps({
        coins: Array.from({ length: 100 }, (_, i) => op(i + 1)),
        woc: async () => (asked++, Promise.reject(new Error('woc 500'))),
      }),
    );
    expect(asked).toBeLessThan(25); // five coins, with their retries
  });

  test('a coin only the second source calls spent is looked up, and taken out when that is in a block', async () => {
    const marked: string[] = [];
    const r = await autoResyncCoins(
      deps({
        getSpends: down,
        many: async () => new Map([[op(1), 'spent']]),
        woc: async () => ({ txid: 'f'.repeat(64), confirmed: true }),
        markSpent: async (o) => marked.push(o),
      }),
    );
    expect([r.released, marked, r.unanswered]).toEqual([1, [op(1)], 0]);
  });

  test('a version that kept no such time: when its last check began is taken, so an update holds nobody', async () => {
    const k = kv();
    await k.set({ [AUTO_RESYNC_KEY]: { me: { at: 5, lightAt: 9 } } });
    expect(await lastChecked(k, ME)).toBe(9);
    expect(await lastChecked(k, 'somebody else')).toBeUndefined();
  });
});

test('wiring: the coin check’s look-up has a time limit, and the connection coming back starts a check', () => {
  const src = readFileSync(join(import.meta.dir, '../background.ts'), 'utf8');
  expect(src).toMatch(/async function wocSpendStatus\([\s\S]{0,300}return withDeadline\(/);
  expect(src).toMatch(/addEventListener\?\.\('online', [\s\S]{0,300}maybeAutoCoinResync\(false, true\)/);
});
