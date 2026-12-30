/**
 * Another device's completed payment that the network doesn't have (services/unheardPayments.ts): its coin comes back by itself,
 * and only on several clean answers from two sources over a day. The two-device sim, no real network.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { queuedSend } from '../services/repeatGuard';
import { walletOwnership } from '../services/inboundSync';
import { releaseStuckSends } from '../services/stuckSends';
import { _forgetToMark } from '../services/spentByPayments';
import {
  checkUnheard,
  COINS_A_LOOK,
  HEADERS_A_RUN,
  LISTED_MS,
  listNotSent,
  LOOK_EVERY_MS,
  LOOKS,
  UNHEARD_MS,
  type UnheardDeps,
} from '../services/unheardPayments';
import { CONTRACT_PAID, DATA_PAID, TOKEN_PAID } from '../services/paidWords';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

let w: World;
const realFetch = globalThis.fetch;
const [warn, log] = [console.warn, console.log];
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
afterEach(() => w.close());
afterAll(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, { warn, log });
  teardownSim();
});
const HOUR = 3_600_000;
const COIN = 100_000;
const row = async () => (await w.B.s.findOutputs({ partial: {}, noScript: true })).find((o) => o.satoshis === COIN)!;
const shown = async () => (await w.view(w.B)).shown;
const truth = () => [...w.chain.unspent('bsv').values()].reduce((a, b) => a + b, 0);
const both = async () => {
  for (const d of [w.A, w.B]) {
    await w.sync(d);
    await w.admit(d);
  }
};
const status = async (txid: string) => (await w.statusOf('B', txid)).tx;

/** What each source does when asked: 'down' is an error or a rate limit; a word is said whatever the network has. */
type Mood = 'ok' | 'down' | 'unclear' | 'known' | 'unknown' | 'unspent';
let mood: { woc: Mood; arc: Mood; wocSpent: Mood; index: Mood };
let kv: Record<string, unknown>;
let mine: Set<string>;
/** The block a proof names, as the headers have it. */
let block: 'stands' | 'replaced' | 'no answer';
const deps = (): UnheardDeps => {
  const has = (k: 'woc' | 'arc') => async (txid: string) => {
    const m = mood[k];
    if (m === 'down') throw new Error('429');
    if (m !== 'ok') return m as 'known';
    return w.chain.has(txid) ? ('known' as const) : ('unknown' as const);
  };
  const spent = (k: 'wocSpent' | 'index') => async (o: string) => {
    if (mood[k] === 'down') throw new Error('timeout');
    if (mood[k] === 'unclear') return { state: 'unclear' };
    const by = w.chain.spentBy.get(o);
    return by && mood[k] === 'ok' ? { state: 'spent', by } : { state: 'unspent' };
  };
  return {
    identityKey: w.identityKey,
    run: (fn) =>
      (
        w.B.sm as unknown as { runAsStorageProvider: <T>(f: (s: unknown) => Promise<T>) => Promise<T> }
      ).runAsStorageProvider(fn),
    kv: {
      get: async (k) => structuredClone({ [k]: kv[k] }),
      set: async (x) => void Object.assign(kv, structuredClone(x)),
    },
    stopped: () => false,
    has: [has('woc'), has('arc')],
    spent: [spent('wocSpent'), spent('index')],
    coinKnown: async (t) => (w.chain.has(t) ? 'known' : 'unknown'),
    rootStands: async () => {
      if (block === 'no answer') throw new Error('offline');
      return block === 'stands';
    },
    madeHere: (t) => mine.has(t),
    owns: walletOwnership(w.root) as never,
    pause: async () => undefined,
  };
};
const look = (o: Partial<UnheardDeps> = {}) => checkUnheard({ ...deps(), ...o });
/** Looks for `hours`, every half hour as the timer does, or less often where only the days matter. */
const wait = async (hours: number, every = 0.5) => {
  const failed: string[] = [];
  for (let h = 0; h < hours; h += every) {
    failed.push(...(await look()).failed);
    w.advance(every * HOUR);
  }
  return failed;
};
/** A payment from A reached B; the network then dropped it. */
const dropped = async (as: 'unproven' | 'completed' | 'proven' = 'completed') => {
  mood = { woc: 'ok', arc: 'ok', wocSpent: 'ok', index: 'ok' };
  kv = {};
  mine = new Set();
  block = 'stands';
  w = await World.open({ seed: 5 });
  await w.receive('A', COIN);
  await both();
  await both();
  w.advance(HOUR);
  const { txid, tx } = await w.send('A', 20_000);
  await both();
  await both();
  expect(await shown()).toBe(truth());
  if (as === 'proven') {
    w.chain.mine();
    await w.prove('A');
    await both();
    await both();
    expect((await w.B.s.findTransactions({ partial: { txid } }))[0].provenTxId).toBeTruthy();
    w.chain.txs.get(txid)!.block = undefined;
  }
  w.chain.drop(txid);
  const [t] = await w.B.s.findTransactions({ partial: { txid } });
  if (as === 'completed') await w.B.s.updateTransaction(t.transactionId, { status: 'completed' });
  return { txid, tx, id: t.transactionId };
};

describe('its coin comes back', () => {
  test('after a day of clean answers, by the chain check; the payment stays, as not gone through', async () => {
    const { txid, id } = await dropped();
    const change = async () => (await w.B.s.findOutputs({ partial: { transactionId: id } })).some((o) => o.spendable);
    expect(await change()).toBe(true);
    expect(await wait(23.5)).toEqual([]);
    expect((await row()).spendable).toBe(false);
    expect(await wait(6)).toEqual([txid]);
    // Set failed and its change no longer counted; the coin waits for the chain check.
    expect(await status(txid)).toBe('failed');
    expect(await change()).toBe(false);
    expect((await row()).spendable).toBe(false);
    expect(await shown()).toBe(0);
    const [listed, ...more] = await listNotSent(deps());
    // What it pays, not the coin it came from; and when it was made.
    expect(listed).toMatchObject({ txid, amountSats: 20_000, made: expect.any(Number) });
    expect(listed.to).toEqual([expect.stringMatching(/^1[1-9A-HJ-NP-Za-km-z]{25,}$/)]);
    expect(more).toEqual([]);
    await w.admit(w.B);
    expect(await shown()).toBe(COIN);
    // The other device's rows coming again change nothing.
    await both();
    await both();
    expect(await shown()).toBe(COIN);
  }, 60_000);

  test('its block was replaced and the network dropped it: the same', async () => {
    const { txid } = await dropped('proven');
    block = 'replaced';
    expect(await wait(23.5)).toEqual([]);
    expect(await wait(10)).toEqual([txid]);
    await w.admit(w.B);
    expect(await status(txid)).toBe('failed');
    expect(await shown()).toBe(COIN);
    await both();
    await both();
    expect(await shown()).toBe(COIN);
  }, 60_000);

  test('the chain check has the last word: a coin spent meanwhile stays spent', async () => {
    const { txid, tx } = await dropped();
    await wait(UNHEARD_MS / HOUR, 4);
    await look();
    w.advance(LOOK_EVERY_MS);
    await look();
    expect(await status(txid)).toBe('failed');
    w.chain.accept(tx, { walletBroadcast: true });
    await w.admit(w.B);
    expect((await row()).spendable).toBe(false);
  }, 60_000);

  test('closed just after it was set failed: its coin still reaches the chain check', async () => {
    const { txid, id } = await dropped();
    await wait(20.5);
    // As the closed app left it: written down, set failed, nothing on the chain check's list.
    const key = Object.keys(kv)[0];
    const kept = kv[key] as { pays: Record<string, { failed?: object; next: number }> };
    kept.pays[txid] = { ...kept.pays[txid], next: Date.now(), failed: { at: Date.now(), was: 'completed' } };
    await w.B.s.updateTransaction(id, { status: 'failed' });
    await w.admit(w.B);
    expect((await row()).spendable).toBe(false);
    await look();
    await w.admit(w.B);
    expect((await row()).spendable).toBe(true);
  }, 60_000);
});

describe('it does not', () => {
  test('an unconfirmed payment: that stays with the week-old review and the person’s Cancel', async () => {
    const { txid } = await dropped('unproven');
    await stays(txid);
    expect((Object.values(kv)[0] as { pays: object }).pays).toEqual({});
  }, 60_000);

  const stays = async (txid: string, hours = 80) => {
    expect(await wait(hours, 4)).toEqual([]);
    expect(await status(txid)).not.toBe('failed');
    await w.admit(w.B);
    expect((await row()).spendable).toBe(false);
  };
  const bad: Record<string, Partial<typeof mood>> = {
    'both sources down': { woc: 'down', arc: 'down', wocSpent: 'down', index: 'down' },
    'one source down for the payment': { arc: 'down' },
    'the other down for the payment': { woc: 'down' },
    'one source unsure about the payment': { arc: 'unclear' },
    'one source has the payment': { arc: 'known' },
    'one source down for the coin': { index: 'down' },
    'the other down for the coin': { wocSpent: 'down' },
  };
  for (const [why, m] of Object.entries(bad))
    test(`${why}`, async () => {
      const { txid } = await dropped();
      Object.assign(mood, m);
      await stays(txid);
    }, 60_000);

  // The payment is out there. ARC only knows what was sent through it, so its "not found" is taken as given here.
  const wrong: Record<string, Partial<typeof mood>> = {
    'WhatsOnChain is wrong about everything': { woc: 'unknown', wocSpent: 'unspent' },
    'the 1Sat index is wrong': { index: 'unspent' },
    'WhatsOnChain is wrong about the payment and the 1Sat index about its coin': { woc: 'unknown', index: 'unspent' },
  };
  for (const [why, m] of Object.entries(wrong))
    test(`${why}, for days`, async () => {
      const { txid, tx } = await dropped();
      w.chain.accept(tx, { walletBroadcast: true });
      Object.assign(mood, { arc: 'unknown' }, m);
      await stays(txid);
    }, 60_000);

  test('two slow indexes, for less than a day', async () => {
    const { txid, tx } = await dropped();
    w.chain.accept(tx, { walletBroadcast: true }); // it is out there: they are behind
    Object.assign(mood, { woc: 'unknown', arc: 'unknown', wocSpent: 'unspent', index: 'unspent' });
    expect(await wait(23)).toEqual([]);
    Object.assign(mood, { woc: 'ok', arc: 'ok', wocSpent: 'ok', index: 'ok' });
    await stays(txid);
  }, 60_000);

  test('one sighting starts the day again', async () => {
    await dropped();
    expect(await wait(20)).toEqual([]);
    mood.arc = 'known';
    expect(await wait(5)).toEqual([]);
    mood.arc = 'ok';
    expect(await wait(23)).toEqual([]);
    expect((await wait(10)).length).toBe(1);
  }, 60_000);

  test('a day apart but too few looks: an app opened twice', async () => {
    const { txid } = await dropped();
    await look();
    for (let i = 2; i < LOOKS; i++) {
      w.advance(30 * HOUR);
      expect((await look()).failed).toEqual([]);
    }
    w.advance(30 * HOUR);
    expect((await look()).failed).toEqual([txid]);
  }, 60_000);

  test('an outage in the middle neither counts nor undoes the looks before it', async () => {
    await dropped();
    expect(await wait(12)).toEqual([]);
    const looks = () =>
      Object.values((Object.values(kv)[0] as { pays: Record<string, { looks: number }> }).pays)[0].looks;
    const had = looks();
    Object.assign(mood, { woc: 'down', arc: 'down' });
    expect(await wait(30)).toEqual([]);
    expect(looks()).toBe(had);
  }, 60_000);

  test('a payment this device made, or is still sending', async () => {
    const { txid } = await dropped();
    mine.add(txid);
    await stays(txid);
    mine.clear();
    const [q] = await w.B.s.findProvenTxReqs({ partial: { txid } });
    await w.B.s.updateProvenTxReq(q.provenTxReqId, { status: 'unmined' });
    await stays(txid);
  }, 60_000);

  test('one with a proof', async () => {
    const { txid } = await dropped('proven');
    await stays(txid);
    expect((Object.values(kv)[0] as { pays: object }).pays).toEqual({}); // never even looked at
  }, 60_000);

  test('one with a proof whose block can’t be looked up', async () => {
    const { txid } = await dropped('proven');
    block = 'no answer';
    await stays(txid);
  }, 60_000);

  test('one in a replaced block that is proven again within the day', async () => {
    const { txid } = await dropped('proven');
    block = 'replaced';
    expect(await wait(20)).toEqual([]);
    block = 'stands';
    await stays(txid);
  }, 60_000);

  test('one in a replaced block more than a week after it was made', async () => {
    const { txid, id } = await dropped('proven');
    await w.B.s.updateTransaction(id, { created_at: new Date(Date.now() - 8 * 24 * HOUR) });
    block = 'replaced';
    await stays(txid);
  }, 60_000);

  test('one whose change a payment of ours has used', async () => {
    const { txid, id } = await dropped();
    const [t] = await w.B.s.findTransactions({ partial: { txid }, noRawTx: true });
    const ours = await w.B.s.insertTransaction({
      ...t,
      transactionId: 0,
      txid: undefined,
      reference: 'ours',
      status: 'sending',
    });
    const change = (await w.B.s.findOutputs({ partial: { transactionId: id }, noScript: true }))[0];
    await w.B.s.updateOutput(change.outputId, { spendable: false, spentBy: ours });
    await stays(txid);
  }, 60_000);

  test('a coin whose own payment WhatsOnChain doesn’t know: its "not spent" says nothing', async () => {
    await dropped();
    for (let i = 0; i < 12; i++) {
      expect((await look({ coinKnown: async () => 'unknown' })).failed).toEqual([]);
      w.advance(LOOK_EVERY_MS);
    }
  }, 60_000);

  for (const k of ['has', 'spent'] as const)
    test(`with only one source to ask (${k})`, async () => {
      await dropped();
      for (let i = 0; i < 12; i++) {
        expect((await look({ [k]: deps()[k].slice(0, 1) })).failed).toEqual([]);
        w.advance(LOOK_EVERY_MS);
      }
    }, 60_000);
});

test('the week-old review already gave up on an unconfirmed copy, never on one held as completed', async () => {
  for (const [as, n] of [
    ['unproven', 1],
    ['completed', 0],
  ] as const) {
    await dropped(as);
    const r = await releaseStuckSends({ ...w.unsentDeps(w.B), now: () => Date.now() + 8 * 24 * HOUR });
    expect(r.released.length).toBe(n);
  }
}, 60_000);

describe('the network has it later', () => {
  test('it counts again, with its coin spent and its change back', async () => {
    const { txid, tx } = await dropped();
    await wait(32, 4);
    await w.admit(w.B);
    expect(await shown()).toBe(COIN);
    w.chain.accept(tx, { walletBroadcast: true });
    w.advance(HOUR);
    expect((await look()).back).toEqual([txid]);
    expect(await status(txid)).toBe('completed');
    expect((await row()).spendable).toBe(false);
    await w.admit(w.B);
    expect(await shown()).toBe(truth());
    expect(await listNotSent(deps())).toEqual([]);
  }, 60_000);

  test('its coin is in a payment of ours by then: it goes back when that one fails', async () => {
    const { txid, tx, id } = await dropped();
    await wait(32, 4);
    await w.admit(w.B);
    w.fault('broadcast', '500', 20);
    const ours = await w.send('B', 30_000).then(
      (r) => r.txid,
      (e) => {
        if (!queuedSend(e)) throw e;
        return (e as { sendWithResults: { txid: string }[] }).sendWithResults[0].txid;
      },
    );
    w.chain.clearFaults();
    w.chain.accept(tx, { walletBroadcast: true });
    w.advance(HOUR);
    expect((await look()).back).toEqual([txid]);
    expect((await row()).spentBy).not.toBe(id); // left to ours
    await w.giveUp('B', ours);
    expect(await row()).toMatchObject({ spendable: false, spentBy: id });
    _forgetToMark();
  }, 60_000);
});

test('listed for 30 days, then only looked for', async () => {
  const { txid } = await dropped();
  await wait(32, 4);
  const [{ at }] = await listNotSent(deps());
  const on = (ms: number) => listNotSent({ ...deps(), now: () => at + ms });
  expect(LISTED_MS).toBe(30 * 24 * HOUR);
  expect((await on(LISTED_MS - 1)).length).toBe(1);
  expect(await on(LISTED_MS)).toEqual([]);
  expect(Object.keys((Object.values(kv)[0] as { pays: object }).pays)).toEqual([txid]);
}, 60_000);

describe('how much it asks and reads at a time', () => {
  /** `n` more completed payments, each holding a coin, all like the one there is. */
  const more = async (n: number, id: number, proof: (i: number) => number | undefined = () => undefined) => {
    const [t] = await w.B.s.findTransactions({ partial: { transactionId: id }, noRawTx: true });
    const coin = await row();
    for (let i = 0; i < n; i++) {
      const by = await w.B.s.insertTransaction({
        ...t,
        transactionId: 0,
        txid: (i + 1).toString(16).padStart(64, '0'),
        reference: `more ${i}`,
        provenTxId: proof(i),
      });
      await w.B.s.insertOutput({ ...coin, outputId: 0, vout: 1000 + i, spendable: false, spentBy: by });
    }
  };

  test('a payment with many coins: a few a look, others the next time', async () => {
    const { id } = await dropped();
    const coin = await row();
    for (let i = 0; i < 40; i++)
      await w.B.s.insertOutput({ ...coin, outputId: 0, vout: 1000 + i, spendable: false, spentBy: id });
    const looks: string[][] = [];
    for (let i = 0; i < 2; i++) {
      const seen: string[] = [];
      await look({ spent: [async (o) => (seen.push(o), { state: 'unspent' }), async () => ({ state: 'unspent' })] });
      looks.push(seen);
      w.advance(LOOK_EVERY_MS);
    }
    expect(looks.map((x) => x.length)).toEqual([COINS_A_LOOK, COINS_A_LOOK]);
    expect(new Set(looks.flat()).size).toBe(2 * COINS_A_LOOK);
  }, 60_000);

  test('the first few coins all spent by another payment: on to the next few, so the rest come back', async () => {
    const { id, txid } = await dropped();
    const coin = await row();
    for (let i = 0; i < 12; i++)
      await w.B.s.insertOutput({ ...coin, outputId: 0, vout: 1000 + i, spendable: false, spentBy: id });
    const other = new Set([`${coin.txid}.${coin.vout}`, ...[0, 1, 2, 3, 4, 5].map((i) => `${coin.txid}.${1000 + i}`)]);
    const said = async (o: string) => (other.has(o) ? { state: 'spent', by: 'f'.repeat(64) } : { state: 'unspent' });
    const failed: string[] = [];
    for (let h = 0; h < 48; h += 1) {
      failed.push(...(await look({ spent: [said, said] })).failed);
      w.advance(HOUR);
    }
    expect(failed).toEqual([txid]);
  }, 60_000);

  test('every coin spent by another payment: never given up on, and not asked about every half hour', async () => {
    await dropped();
    let asked = 0;
    const said = async () => (asked++, { state: 'spent', by: 'f'.repeat(64) });
    const failed: string[] = [];
    for (let h = 0; h < 48; h += 1) {
      failed.push(...(await look({ spent: [said, said] })).failed);
      w.advance(HOUR);
    }
    expect(failed).toEqual([]);
    expect(asked).toBeLessThanOrEqual(2 * 12);
  }, 60_000);

  test('what it paid, in plain words: a token, or yourself', async () => {
    const { Script, Transaction } = await import('@bsv/sdk');
    const paying = async (script: string, sats: number) => {
      const { id } = await dropped();
      const tx = new Transaction();
      tx.addOutput({ satoshis: sats, lockingScript: Script.fromHex(script) });
      const run = deps().run;
      // The payment's bytes as this device would read them.
      const d = {
        run: ((fn: (s: unknown) => Promise<unknown>) =>
          run((s) =>
            fn(
              new Proxy(s as object, {
                get: (o, k) => {
                  const v = Reflect.get(o, k, o) as unknown;
                  if (k === 'getProvenOrRawTx') return async () => ({ rawTx: tx.toBinary() });
                  return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(o) : v;
                },
              }),
            ),
          )) as UnheardDeps['run'],
      };
      for (let h = 0; h < 32; h += 4) {
        await look(d);
        w.advance(4 * HOUR);
      }
      expect(id).toBeGreaterThan(0);
      return (await listNotSent(deps()))[0];
    };
    expect((await paying('0063036f726451036162630068', 1)).to).toEqual([TOKEN_PAID]);
    w.close();
    expect((await paying('006a0568656c6c6f', 0)).to).toEqual([DATA_PAID]);
    w.close();
    expect((await paying('5151935287', 500)).to).toEqual([CONTRACT_PAID]);
  }, 90_000);

  test('block headers: so many a run, one a block in it, and every payment gets its turn', async () => {
    const { id } = await dropped('proven');
    const [t] = await w.B.s.findTransactions({ partial: { transactionId: id }, noRawTx: true });
    const [p] = await w.B.s.findProvenTxs({ partial: { provenTxId: t.provenTxId } });
    const proofs: number[] = [];
    for (let i = 0; i < 50; i++)
      proofs.push(
        await w.B.s.insertProvenTx({
          ...p,
          provenTxId: 0,
          txid: (i + 1).toString(16).padStart(64, '0'),
          height: 500 + i,
        }),
      );
    await more(60, id, (i) => proofs[i % 50]);
    const asked: number[] = [];
    const rootStands = async (_: string, height: number) => (asked.push(height), true);
    for (let i = 0; i < 4; i++) {
      const before = asked.length;
      await look({ rootStands });
      const now = asked.slice(before);
      expect(now.length).toBeLessThanOrEqual(HEADERS_A_RUN);
      expect(new Set(now).size).toBe(now.length);
      w.advance(HOUR / 2);
    }
    expect(new Set(asked).size).toBe(51);
  }, 60_000);

  test('completed payments are listed in one read, and looked into in short turns', async () => {
    const { id } = await dropped();
    await more(450, id);
    const d = deps();
    let lists = 0;
    let into = 0;
    let rows = 0;
    const run: UnheardDeps['run'] = (fn) =>
      d.run(async (s) => {
        const store = s as { findTransactions: (a: { partial: object }) => Promise<unknown[]> };
        let n = 0;
        let coins = 0;
        const counted = new Proxy(store, {
          get: (o, k) => {
            const v = Reflect.get(o, k, o) as unknown;
            if (typeof v !== 'function') return v;
            if (k === 'findOutputs') coins++;
            return k === 'findTransactions'
              ? async (a: { partial: object }) => {
                  const r = await store.findTransactions(a);
                  n += r.length;
                  if ((a.partial as { status?: string }).status === 'completed') lists++;
                  return r;
                }
              : (v as (...x: unknown[]) => unknown).bind(o);
          },
        });
        const r = await fn(counted);
        into = Math.max(into, coins);
        rows += n;
        return r;
      });
    await look({ run });
    expect(rows).toBeGreaterThan(450);
    expect(lists).toBe(1); // a later page walks past every row before it: pages only add up
    expect(into).toBeLessThanOrEqual(25); // payments looked into in one turn
    expect(Object.keys((Object.values(kv)[0] as { pays: object }).pays).length).toBe(451);
  }, 60_000);
});
