/** A job that pays in parts never pays one twice (review, 30 Dec 2026): lost answers, closed pages, two tabs, accounts. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PrivateKey, Script, Utils, type CreateActionArgs } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { buildInscriptionScript } from '@1sat/templates';
import { mintNumberedRun, NumberedRunStopped, type NumberedDeps, type NumberedRunInput } from '../mint/numberedRun';
import * as store from '../mint/unfinishedRun';
import { makePlan, parsePlan, pendingBatches, serializePlan, interruptedBatch } from '../holderDrop/holderDrop';
import { movedOn, sendPlan } from '../holderDrop/sendPlan';
import { AccountChangedError } from '../../services/pageAccount';
import { makeResilientTransport } from '../../utils/resilientChromeTransport';
import { classifySendError } from '../../utils/sendErrors';
import {
  JobBusyError,
  jobEnded,
  jobRunning,
  oneJobAtATime,
  PartUnsureError,
  payPartOnce,
  sendPart,
  settlePart,
} from './payOnce';
import { paidParts } from './paidParts';

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};
const LOST = 'The wallet didn’t answer, so this may or may not have gone through. Check History before you try again.';
/** A wallet whose nth answers are lost (the payment went out) or refused (it didn't). */
const walletThat = (o: { lose?: number[]; refuse?: number[] } = {}) => {
  const out: string[] = [];
  let n = 0;
  const wallet = {
    createAction: async (a: CreateActionArgs) => {
      n++;
      if (o.refuse?.includes(n))
        throw Object.assign(new Error('Insufficient funds'), { code: 'WERR_INSUFFICIENT_FUNDS' });
      out.push(a.description);
      if (o.lose?.includes(n)) throw new Error(LOST);
      return { txid: n.toString(16).padStart(64, '0') };
    },
    createSignature: async () => ({ signature: [1] }),
    getPublicKey: async () => ({ publicKey: new PrivateKey(5).toPublicKey().toString() }),
  };
  return { ctx: { wallet } as unknown as OneSatContext, out };
};

describe('has it gone out?', () => {
  const pay = (ctx: OneSatContext) => ctx.wallet.createAction({ description: 'five!' });
  test('only proof says no: a lost answer, and an error in words, are “maybe”', async () => {
    expect((await sendPart(walletThat().ctx, pay)).out).toBe('yes');
    expect((await sendPart(walletThat({ refuse: [1] }).ctx, pay)).out).toBe('no');
    expect((await sendPart(walletThat({ lose: [1] }).ctx, pay)).out).toBe('maybe');
    // the libraries hand an error on as words, with no txid
    const words = async (ctx: OneSatContext) =>
      pay(ctx).catch((e: Error) => ({ error: e.message }) as { txid?: string });
    expect((await sendPart(walletThat({ lose: [1] }).ctx, words)).out).toBe('maybe');
    expect((await sendPart(walletThat({ refuse: [1] }).ctx, words)).out).toBe('no');
    // refused because another account is open: certainly not signed
    const switched = { wallet: { createAction: async () => Promise.reject(new AccountChangedError()) } };
    expect((await sendPart(switched as never, pay)).out).toBe('no');
  });
  test('built first, then sent, as the library does: a lost answer to either step is “maybe”; a refused build is “no”', async () => {
    const steps = (build: () => Promise<unknown>, sign: () => Promise<{ txid: string }>) => ({
      wallet: { createAction: build, signAction: sign },
    });
    const both = async (ctx: ReturnType<typeof steps>) => {
      try {
        await (ctx.wallet.createAction as (a: unknown) => Promise<unknown>)({ options: { signAndProcess: false } });
        return await ctx.wallet.signAction();
      } catch (e) {
        return { error: (e as Error).message }; // the library gives thrown errors back as words
      }
    };
    const lost = () => Promise.reject(new Error(LOST));
    const built = () => Promise.resolve({ signableTransaction: { reference: 'r', tx: [] } });
    const sent = () => Promise.resolve({ txid: 'ab'.repeat(32) });
    expect((await sendPart(steps(built, sent), both)).out).toBe('yes');
    expect((await sendPart(steps(built, lost), both)).out).toBe('maybe');
    expect((await sendPart(steps(lost, sent), both)).out).toBe('maybe');
    expect(
      (
        await sendPart(
          steps(() => Promise.reject(new Error('Too big')), sent),
          both,
        )
      ).out,
    ).toBe('no');
  });
  test('a signature on words isn’t a payment, unless it may be one', async () => {
    const signs = async (ctx: OneSatContext) => {
      await ctx.wallet.createSignature({ protocolID: [1, 'test words'], keyID: '1', data: [1] });
      return { error: 'No name yet' };
    };
    expect((await sendPart(walletThat().ctx, signs, { signsText: true })).out).toBe('no');
    expect((await sendPart(walletThat().ctx, signs)).out).toBe('maybe');
  });
  test('a part that may be out is not sent again until the person says so; one that didn’t is', async () => {
    const parts = paidParts('release', 'A', memory());
    const w = walletThat({ refuse: [1], lose: [2] });
    const go = () => payPartOnce(parts, 'k', 'Track 1', w.ctx, pay, (t) => `${t}_0`);
    await expect(go()).rejects.toThrow('Insufficient funds');
    await expect(go()).rejects.toThrow(PartUnsureError);
    await expect(go()).rejects.toThrow('Check History');
    expect(w.out.length).toBe(1);
    const unsure = (await go().catch((e: unknown) => e)) as PartUnsureError;
    expect(await settlePart(parts, unsure, null)).toBe(''); // they looked: it isn't there
    const id = await go();
    expect([await go(), w.out.length]).toEqual([id, 2]);
  });
  test('an old answer never wipes what another tab has noted since', async () => {
    const s = memory();
    const [one, two] = [paidParts('bounty', 'A', s), paidParts('bounty', 'A', s)];
    const w = walletThat({ lose: [1, 2] });
    const go = (p: typeof one) => payPartOnce(p, 'k', 'The transfer', w.ctx, pay, (t) => t).catch((e: unknown) => e);
    const asked = (await go(one)) as PartUnsureError;
    const askedToo = (await go(two)) as PartUnsureError; // the same question, in a second tab
    expect(w.out.length).toBe(1);

    // The second says no and sends again, and that answer is lost too: the first tab's "no" isn't about that one.
    expect(await settlePart(two, askedToo, null)).toBe('');
    const later = (await go(two)) as PartUnsureError;
    expect(await settlePart(one, asked, null)).toContain('dealt with in another tab');
    expect(one.maybe('k')).toBe(later.mark);

    // It is found in History: the first tab's old "no" keeps the id, says so, and nothing is sent again.
    const id = 'cd'.repeat(32);
    expect(await settlePart(two, later, id)).toBe('');
    expect(await settlePart(one, asked, null)).toContain('already sent');
    expect(await go(one)).toBe(id);
    expect(w.out.length).toBe(2);

    // "Do it again anyway" is a separate, deliberate step, for that very payment only.
    expect(one.again('k', 'ef'.repeat(32))).toBe(false);
    expect(one.get('k')).toBe(id);
    expect(one.again('k', id)).toBe(true);
    expect(one.get('k')).toBeUndefined();
  });
  test('no answer is taken while that part is being sent', async () => {
    const parts = paidParts('bounty', 'A', memory());
    const old = new PartUnsureError('The transfer', 'k', '?old');
    let end = (_: { txid: string }) => {};
    const sending = payPartOnce(
      parts,
      'k',
      'The transfer',
      walletThat().ctx,
      () => new Promise<{ txid: string }>((ok) => (end = ok)),
      (t) => t,
    );
    expect(await settlePart(parts, old, null)).toContain('in another tab');
    expect(parts.maybe('k')).toBeDefined();
    end({ txid: 'ab' });
    expect(await sending).toBe('ab');
  });
  test('when it can’t be written down, nothing is sent', async () => {
    const full = {
      ...memory(),
      setItem: () => {
        throw new Error('quota');
      },
    };
    const w = walletThat();
    await expect(payPartOnce(paidParts('x', 'A', full), 'k', 'It', w.ctx, pay, (t) => t)).rejects.toThrow('storage');
    expect(w.out).toEqual([]);
  });
});

describe('one job in one tab', () => {
  /** As Chrome has it: one lock for all tabs, and `ifAvailable` never waits. */
  const tabs = () => {
    const held = new Set<string>();
    return {
      request: async (name: string, _o: object, f: (l: unknown) => Promise<unknown>) => {
        if (held.has(name)) return f(null);
        held.add(name);
        try {
          return await f({ name });
        } finally {
          held.delete(name);
        }
      },
    } as unknown as LockManager;
  };
  test('a second one is told so, and may go on once the first has ended', async () => {
    const locks = tabs();
    let end = () => undefined as void;
    const first = oneJobAtATime('a', () => new Promise<void>((ok) => (end = ok)), locks);
    // the other tab has none of this one's memory: only Chrome's lock
    const other = locks.request('bwx.job.a', { ifAvailable: true }, async (l) => l);
    expect(await other).toBeNull();
    await expect(oneJobAtATime('a', async () => 1, locks)).rejects.toThrow(JobBusyError);
    await expect(oneJobAtATime('a', async () => 1, locks)).rejects.toThrow('another tab');
    await expect(oneJobAtATime('a', async () => 1, locks)).rejects.toThrow('If it’s stuck, close the other tab.');
    expect(await oneJobAtATime('b', async () => 2, locks)).toBe(2);
    end();
    await first;
    expect(await oneJobAtATime('a', async () => 3, locks)).toBe(3);
  });
});

describe('numbered copies', () => {
  const lock = new Script().writeBin([1]);
  const deps: NumberedDeps = {
    inscribe: {
      execute: (async (
        ctx: OneSatContext,
        i: { base64Content: string; contentType: string; map: { edition?: string } },
      ) => {
        const body = Uint8Array.from(Utils.toArray(i.base64Content, 'base64'));
        try {
          return await ctx.wallet.createAction({
            description: `copy ${i.map.edition}`,
            outputs: [
              {
                lockingScript: buildInscriptionScript(
                  Script.fromHex('76a914' + '11'.repeat(20) + '88ac'),
                  body,
                  i.contentType,
                ).toHex(),
                satoshis: 1,
                outputDescription: 'copy one',
              },
            ],
          });
        } catch (e) {
          return { error: (e as Error).message }; // as @1sat/actions does
        }
      }) as never,
    },
    sign: (ctx) => ctx,
    aip: async (_c, s) => s,
    signer: async () => '1signer',
  };
  void lock;
  const cover = { base64Content: 'AAAA', contentType: 'image/jpeg' };
  const input = (editions = 300): NumberedRunInput => ({
    base64Content: 'BBBB',
    contentType: 'image/png',
    title: 'Sun',
    description: '',
    map: { app: 'bWallet' },
    copyCover: cover,
    editions,
    feeSats: 0,
  });
  const began = (id = 'r1', account = 'A'): store.UnfinishedRun => ({
    id,
    account,
    masterId: '',
    from: 1,
    editions: 300,
    title: 'Sun',
    app: 'bWallet',
    copyCover: cover,
  });
  const keep = (run: store.UnfinishedRun, s: ReturnType<typeof memory>) => (place: Partial<store.UnfinishedRun>) =>
    store.saveRun({ ...run, sending: undefined, ...place }, s);

  test('a batch whose answer was lost is never minted again by carrying on', async () => {
    const s = memory();
    const w = walletThat({ lose: [3] }); // master, 1 to 100, then 101 to 200 went out but its answer didn't come
    const e = await mintNumberedRun(w.ctx, { ...input(), save: keep(began(), s) }, deps).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NumberedRunStopped);
    expect((e as NumberedRunStopped).unsure).toEqual([101, 200]);
    expect((e as Error).message).toContain('Copies 101 to 200 may have gone out');
    const [run] = store.loadRuns('A', s);
    expect([run.from, run.sending]).toEqual([101, [101, 200]]);
    // found in History: on from 201. Not there: 101 again.
    expect(store.settled(run, { out: true })?.from).toBe(201);
    expect(store.settled(run, { out: false })).toMatchObject({ from: 101 });
    expect(store.settled(run, { out: false })?.sending).toBeUndefined();
  });

  test('a master whose answer was lost doesn’t start again either; one that was refused leaves nothing', async () => {
    const s = memory();
    const e = await mintNumberedRun(walletThat({ lose: [1] }).ctx, { ...input(), save: keep(began(), s) }, deps).catch(
      (x: unknown) => x,
    );
    expect((e as NumberedRunStopped).unsure).toBe('master');
    const [run] = store.loadRuns('A', s);
    expect(run.sending).toBe('master');
    expect(store.settled(run, { out: true, txid: 'ab'.repeat(32) })).toMatchObject({
      masterId: `${'ab'.repeat(32)}_0`,
    });
    expect(store.settled(run, { out: false })).toBeNull();

    const t = memory();
    await expect(
      mintNumberedRun(walletThat({ refuse: [1] }).ctx, { ...input(), save: keep(began(), t) }, deps),
    ).rejects.toThrow('Insufficient funds');
    expect(store.loadRuns('A', t)).toEqual([]);
  });

  test('each attempt has its own name, so an answer about an earlier one is out of date', () => {
    const run = { ...began(), masterId: `${'ab'.repeat(32)}_0` };
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const s = memory();
    Object.defineProperty(globalThis, 'localStorage', { value: s, configurable: true, writable: true });
    try {
      const place = { masterId: run.masterId, from: 1, sending: [1, 100] as [number, number] };
      store.keepPlace(run)(place);
      const [first] = store.loadRuns('A');
      store.keepPlace(run)(place);
      const [second] = store.loadRuns('A');
      expect(first.attempt).toBeTruthy();
      expect(second.attempt).not.toBe(first.attempt);
      expect(store.settled(second, { out: false })?.attempt).toBeUndefined();
    } finally {
      // As it was: a value left read-only broke every later test file in the same run.
      if (before) Object.defineProperty(globalThis, 'localStorage', before);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test('stopped by a switch: says what is minted, and carries on without the file or a second master', async () => {
    const s = memory();
    const w = walletThat();
    const real = w.ctx.wallet.createAction;
    let asked = 0;
    w.ctx.wallet.createAction = ((a: CreateActionArgs) =>
      ++asked > 2 ? Promise.reject(Object.assign(new AccountChangedError(), { notSent: true })) : real(a)) as never;
    const e = await mintNumberedRun(w.ctx, { ...input(), save: keep(began(), s) }, deps).catch((x: unknown) => x);
    expect((e as Error).message).toMatch(/Copies 1 to 100 are minted|Minted 100 of 300/);
    const [run] = store.loadRuns('A', s);
    expect([run.from, run.sending]).toEqual([101, undefined]);
    const later = walletThat();
    const done = await mintNumberedRun(later.ctx, store.resumeInput(run), deps);
    expect(done.masterId).toBe(run.masterId);
    expect(later.out).toEqual(['copy 101/300', 'copy 201/300']);
  });

  test('a page that closes at any moment leaves its place', async () => {
    const s = memory();
    const seen: string[] = [];
    const w = walletThat();
    const real = w.ctx.wallet.createAction;
    // What the device would hold if the page closed just as each part was being sent.
    w.ctx.wallet.createAction = ((a: CreateActionArgs) => {
      const [r] = store.loadRuns('A', s);
      seen.push(`${r?.from} ${JSON.stringify(r?.sending)}`);
      return real(a);
    }) as never;
    await mintNumberedRun(w.ctx, { ...input(), save: keep(began(), s) }, deps);
    expect(seen).toEqual(['1 "master"', '1 [1,100]', '101 [101,200]', '201 [201,300]']);
    // done: nothing is offered
    expect(store.loadRuns('A', s)).toEqual([]);
  });

  test('the same run isn’t begun again while it is part-way, and the form shows what is unfinished', () => {
    const half = { ...began(), title: 'Night Bus', editions: 250, masterId: 'ab'.repeat(32) + '_0', from: 101 };
    expect(store.sameUnfinished([half], ' night bus ', 250)).toBe(half);
    expect(store.sameUnfinished([half], 'Night Bus', 100)).toBeUndefined();
    expect(store.sameUnfinished([half], 'Night Bus 2', 250)).toBeUndefined();
    const sheet = readFileSync(new URL('../mint/MintButton.tsx', import.meta.url), 'utf8');
    // The mint tiles open at the form, not at the first step.
    expect(sheet).toMatch(/step === 'media' && \(\s*<div[^>]*>\s*<UnfinishedRuns/);
    // On the first step they scroll by themselves, so the choices under them stay in sight.
    expect(sheet).toMatch(
      /step === 'choose' && \(\s*<div className="max-h-\[\d+%\] flex-none overflow-y-auto[^>]*>\s*<UnfinishedRuns/,
    );
    // Refused before anything is kept or sent.
    expect(sheet).toContain('beginRun(kept, () => mintNumberedRun(apiContext, input))');
    expect(sheet.indexOf('began = kept')).toBeLessThan(sheet.indexOf('beginRun(kept'));
  });

  /** Chrome's locks, for all the tabs of a browser: `ifAvailable` never waits, the rest take their turn. */
  const chromeLocks = () => {
    const held = new Set<string>();
    const waiting = new Map<string, (() => void)[]>();
    return {
      request: async (name: string, o: { ifAvailable?: boolean }, f: (l: unknown) => Promise<unknown>) => {
        if (held.has(name)) {
          if (o.ifAvailable) return f(null);
          await new Promise<void>((r) => waiting.set(name, [...(waiting.get(name) ?? []), r]));
        }
        held.add(name);
        try {
          return await f({ name });
        } finally {
          held.delete(name);
          for (const r of waiting.get(name)?.splice(0) ?? []) r();
        }
      },
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
    } as unknown as LockManager;
  };

  test('two tabs that start the same new run in the same instant: one runs, the other pays nothing', async () => {
    const locks = chromeLocks();
    const s = memory();
    const w = walletThat();
    const go = (id: string, title: string) => {
      const run = { ...began(id), title };
      return store
        .beginRun(run, () => mintNumberedRun(w.ctx, { ...input(), save: keep(run, s) }, deps), s, locks)
        .catch((e: unknown) => e);
    };
    const [a, b] = await Promise.all([go('r1', 'Sun'), go('r2', ' sun ')]);
    expect([a, b].filter((r) => r instanceof JobBusyError)).toHaveLength(1);
    expect(w.out).toHaveLength(4); // one master and three batches
    // Another title is another run.
    const moon = { ...began('r3'), title: 'Moon' };
    expect(await store.beginRun(moon, async () => 'ran', s, locks)).toBe('ran');
  });

  test('a tab that knows nothing of this one is stopped by the browser’s lock alone', async () => {
    const locks = chromeLocks();
    let end = () => undefined as void;
    const other = locks.request('bwx.job.numbered.new.A.300.sun', { ifAvailable: true }, () => {
      return new Promise<void>((r) => (end = r));
    });
    let ran = 0;
    const go = () => store.beginRun(began('new'), async () => ran++, memory(), locks);
    await expect(go()).rejects.toThrow(JobBusyError);
    expect(ran).toBe(0);
    end();
    await other;
    await go();
    expect(ran).toBe(1);
  });

  test('one that is part-way is refused before anything is sent, and the lock is free again after', async () => {
    const s = memory();
    const locks = chromeLocks();
    store.saveRun({ ...began('old'), masterId: `${'ab'.repeat(32)}_0`, from: 101 }, s);
    let ran = 0;
    const go = () => store.beginRun(began('new'), async () => ran++, s, locks);
    await expect(go()).rejects.toThrow('already part-way');
    expect(ran).toBe(0);
    store.clearRun({ id: 'old', account: 'A' }, s);
    await go();
    expect(ran).toBe(1);
  });

  test('a card can tell that its run is still going, and when it has ended', async () => {
    const locks = chromeLocks();
    const name = store.runLock(began());
    expect(await jobRunning(name, locks)).toBe(false);
    let end = () => undefined as void;
    const run = locks.request(`bwx.job.${name}`, { ifAvailable: true }, () => new Promise<void>((r) => (end = r)));
    expect(await jobRunning(name, locks)).toBe(true);
    let ended = false;
    const told = jobEnded(name, new AbortController().signal, locks).then(() => (ended = true));
    await new Promise((r) => setTimeout(r, 5));
    expect(ended).toBe(false);
    end();
    await Promise.all([run, told]);
    expect(await jobRunning(name, locks)).toBe(false);
    // The answers are never drawn before that is known, nor while it runs.
    const card = readFileSync(new URL('../mint/UnfinishedRunCard.tsx', import.meta.url), 'utf8');
    expect(card.indexOf('if (!busy && going !== false)')).toBeGreaterThan(0);
    expect(card).toContain('Still minting… If it’s stuck, close the other tab.');
    expect(card.indexOf('if (!busy && going !== false)')).toBeLessThan(card.indexOf('if (run.sending) {'));
  });

  test('a run stays with the account that began it, and an account can have several', () => {
    const s = memory();
    const master = `${'ab'.repeat(32)}_0`;
    store.saveRun({ ...began('r1'), masterId: master, from: 101 }, s);
    store.saveRun({ ...began('r2'), masterId: master, from: 201 }, s);
    store.saveRun({ ...began('r1'), masterId: master, from: 201 }, s);
    expect(store.loadRuns('A', s).map((r) => [r.id, r.from])).toEqual([
      ['r1', 201],
      ['r2', 201],
    ]);
    expect(store.loadRuns('B', s)).toEqual([]);
    // copied under another account's name by whatever means: still not that account's
    s.setItem('bwx.numberedRuns.B', s.getItem('bwx.numberedRuns.A')!);
    expect(store.loadRuns('B', s)).toEqual([]);
    store.clearRun({ id: 'r1', account: 'A' }, s);
    expect(store.loadRuns('A', s).map((r) => r.id)).toEqual(['r2']);
    const page = readFileSync(new URL('../mint/MintButton.tsx', import.meta.url), 'utf8');
    // read once, at the start of the mint
    expect(page.match(/accountName\(accountWatch\.pageAccount\(\)\)/g)?.length).toBe(1);
    const card = readFileSync(new URL('../mint/UnfinishedRunCard.tsx', import.meta.url), 'utf8');
    expect(card).toMatch(/pageAccount\(\)\) !== run\.account/);
    expect(typeof store.keepPlace(began())).toBe('function');
  });
});

describe('airdrops', () => {
  const plan = () =>
    makePlan({
      id: 'd1',
      createdAt: 1,
      snapshotTokenId: `${'cd'.repeat(32)}_0`,
      asset: { kind: 'bsv' },
      mode: 'fixed',
      recipients: [11, 12, 13, 14, 15, 16].map((i) => ({
        address: new PrivateKey(i).toAddress(),
        holding: 1n,
        amount: 1000n,
      })),
      batchSize: 2,
    });
  const device = () => {
    let raw = '';
    return {
      save: (p: Parameters<typeof serializePlan>[0]) => ((raw = serializePlan(p)), true),
      plan: () => parsePlan(raw)!,
    };
  };
  const send = async (ctx: OneSatContext) =>
    ctx.wallet
      .createAction({ description: 'batch' })
      .catch((e: Error) => ({ error: e.message }) as { txid?: string; error?: string });

  test('a batch whose answer was lost is not among the ones to send; it is asked about', async () => {
    const d = device();
    const w = walletThat({ lose: [2] });
    const told = await sendPlan(plan(), { ctx: w.ctx, save: d.save, send });
    expect(told).toContain('Check History');
    expect([pendingBatches(d.plan()), interruptedBatch(d.plan())]).toEqual([[2], 1]);
    await sendPlan(d.plan(), { ctx: w.ctx, save: d.save, send });
    expect(w.out.length).toBe(3); // three batches, three payments
  });
  test('a batch that certainly didn’t go out waits with the rest', async () => {
    const d = device();
    const told = await sendPlan(plan(), { ctx: walletThat({ refuse: [2] }).ctx, save: d.save, send });
    expect(told).toContain('Batch 2 was not sent');
    expect(pendingBatches(d.plan())).toEqual([1, 2]);
  });
  test('when a batch can’t be kept as started, it isn’t sent', async () => {
    const w = walletThat();
    expect(await sendPlan(plan(), { ctx: w.ctx, save: () => false, send })).toContain('Nothing was sent');
    expect(w.out).toEqual([]);
  });
  test('another tab has sent some since: this one looks again first', async () => {
    const d = device();
    const shown = plan();
    d.save(shown);
    expect(movedOn(d.plan(), shown)).toBe(false);
    await sendPlan(shown, { ctx: walletThat().ctx, save: d.save, send });
    expect(movedOn(d.plan(), shown)).toBe(true);
    expect(movedOn(null, shown)).toBe(true);
    expect(movedOn(d.plan(), null)).toBe(false); // finished: a new one may begin
    const sheet = readFileSync(new URL('../holderDrop/HolderDropSheet.tsx', import.meta.url), 'utf8');
    expect(sheet).toMatch(/oneJobAtATime\(`airdrop\.\$\{account\}`/);
    expect(sheet).toMatch(/movedOn\(kept, shown\)/);
  });
});

test('a lost answer is said in plain words, and still read as “may have gone out”', async () => {
  const rt = { id: 'x', sendMessage: (_m: unknown, cb: (r: unknown) => void) => cb(undefined) };
  const t = makeResilientTransport(() => rt);
  await expect(t('createAction', {})).rejects.toThrow(LOST);
  await expect(t('getHeight', {})).rejects.toThrow('The wallet didn’t answer. Try again in a moment.');
  expect(classifySendError(LOST, 'send').moneyMoved).toBe('unknown');
});

test('releases, posts, bounties and single mints use the same rule', () => {
  const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  for (const f of [
    'media/releases/AddReleasePage.tsx',
    'feed/FeedPage.tsx',
    'tabs/RoomSheets.tsx',
    'mint/MintButton.tsx',
  ]) {
    expect(src(f)).toMatch(/payPartOnce\(/);
    expect(src(f)).toMatch(/oneJobAtATime\(/);
    expect(src(f)).toMatch(/<UnsurePart\s/);
    // the person's answer goes through settlePart, under the payment's lock
    expect(src(f)).toMatch(/settlePart\(/);
    expect(src(f)).not.toMatch(/(paid|parts|paidParts\(.*\))\.(forget|add)\(/);
  }
});
