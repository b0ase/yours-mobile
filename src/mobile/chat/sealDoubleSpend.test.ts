import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LockingScript, P2PKH, PrivateKey, Transaction, UnlockingScript } from '@bsv/sdk';
import {
  CONTESTED_PAYMENT_NOTE,
  RELEASE_MIN_AGE_MS,
  SEAL_ACTION_DESCRIPTION,
  SETTLE_CONTESTED_LOOK_MS,
  SETTLE_CONTESTED_MAX_MS,
  SETTLE_MAX_MS,
  findSealAction,
  nativeSignAndSeal,
  recoverNativeSeals,
  sealTxsDead,
  settleUnsureSeal,
  type ListActionsFn,
  type NativeSealError,
  type PendingSealStore,
  type SealApi,
  type SealChainSpends,
  type SealKeys,
  type SealTxLookup,
} from './nativeSeal';
import { SEAL_HTML, SEAL_KEY, composedFor, preparedFor } from './nativeSeal.fixtures';
import { localStore } from './sealStore';
import { DOUBLE_SPEND_PENDING_MESSAGE } from '../../utils/sendErrors';
import { consoleGate } from '../../testing/captureConsole';

/**
 * A SEAL REFUSED AS A DOUBLE SPEND (owner's iPhone, 7 Dec 2026, 19:05): the desktop spent the phone's change at 19:03,
 * the phone's seal picked the same coin, and the network refused it as a double spend of an unconfirmed coin. That is
 * "may have been paid" by design (ARC keeps a refused double spend and mines it if the other payment drops), and the
 * seal was held for up to a day. The other payment was mined at 19:13. From then on the phone's seal transaction can
 * never be mined, so the seal must say "Nothing was paid" and offer the kept drawing again.
 *
 * Proof: every seal transaction of the record spends a coin that a DIFFERENT, MINED transaction spent (sealTxsDead).
 * Anything short of that (the other payment unconfirmed, a lookup that fails, our own transaction on chain) stays held.
 */
const gate = consoleGate(['error', 'warn', 'info']);

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 250"><path d="M1 1L9 9Z"/></svg>';
const COIN = '11'.repeat(32); // the phone's change, spent by the desktop
const COIN2 = '22'.repeat(32);
const OTHER = '33'.repeat(32); // the desktop's payment that spent COIN
const fakeStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};
type Log = string[];
const count = (log: Log, what: string) => log.filter((l) => l === what || l.startsWith(`${what}:`)).length;
const bitsign = (log: Log): SealApi => {
  let n = 0;
  let prepared = { documentId: 'D', fieldIds: ['f1'] as string[] };
  return async (path, body) => {
    log.push(path === 'prepare' || path === 'compose' || path === 'cancel' ? `${path}:${body.nonce ?? ''}` : path);
    if (path === 'prepare') {
      prepared = body as typeof prepared;
      return { ok: true, status: 200, body: preparedFor(`N${++n}`) };
    }
    if (path === 'compose')
      return {
        ok: true,
        status: 200,
        body: composedFor({ ...prepared, svg: String(body.svg), nonce: String(body.nonce) }),
      };
    return {
      ok: true,
      status: 200,
      body: { signatureId: 'S', txid: String(body.txid ?? ''), docHash: 'H', complete: true, sealed: true },
    };
  };
};
const wallet = (log: Log, errs: unknown[] = []): SealKeys => ({
  createSignature: async () => (log.push('sign'), { signature: [1, 2, 3] }),
  createAction: async () => {
    log.push('pay');
    const e = errs.shift();
    if (e) throw e;
    return { txid: 'ab'.repeat(32), tx: [9, 9] };
  },
});
const seal = (o: Partial<Parameters<typeof nativeSignAndSeal>[0]> & { log: Log; store: PendingSealStore }) =>
  nativeSignAndSeal({
    documentId: 'D',
    documentHtml: SEAL_HTML,
    identityKey: SEAL_KEY,
    fieldIds: ['f1'],
    svg: SVG,
    api: bitsign(o.log),
    keys: wallet(o.log),
    approve: async () => true,
    ...o,
  });

/** A signed-shape seal transaction: the given coins in, the seal's OP_RETURN and a change output out. */
const sealTx = (script: string, coins: [string, number][]) => {
  const tx = new Transaction();
  for (const [txid, vout] of coins)
    tx.addInput({
      sourceTXID: txid,
      sourceOutputIndex: vout,
      unlockingScript: new UnlockingScript(),
      sequence: 0xffffffff,
    });
  tx.addOutput({ satoshis: 0, lockingScript: LockingScript.fromHex(script) });
  tx.addOutput({ satoshis: 900, lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()) });
  return { txid: tx.id('hex'), raw: tx.toBinary() };
};

/**
 * The phone's seal, refused as a double spend: createAction throws the background's sentence. Returns the held record's
 * script, and a seal transaction built with it (in the wallet's store as 'failed', as the toolbox leaves it).
 */
const refused = async (documentId: string, now: () => number, coins: [string, number][] = [[COIN, 1]]) => {
  const log: Log = [];
  const store = localStore(fakeStorage());
  const api = bitsign(log);
  const e = (await seal({
    log,
    store,
    documentId,
    api,
    now,
    keys: wallet(log, [new Error(DOUBLE_SPEND_PENDING_MESSAGE)]),
  }).catch((x) => x)) as NativeSealError;
  const rec = store.list()[0];
  const script = rec.lockingScriptHex!;
  return { log, store, api, e, rec, script, tx: sealTx(script, coins) };
};

/** The wallet's storage as the toolbox leaves a refused double spend: one FAILED action with the seal's script. */
const storeWith =
  (actions: { txid: string; status: string; script: string | null }[]): ListActionsFn =>
  async (args) => {
    const failedList = args.labels.length > 1;
    const rows = actions
      .filter((a) => (a.status === 'failed') === failedList)
      .map((a) => ({
        txid: a.txid,
        status: a.status,
        description: SEAL_ACTION_DESCRIPTION,
        outputs: a.script === null ? [{}] : [{ lockingScript: a.script }],
      }));
    const page = rows.slice(args.offset, args.offset + args.limit);
    return { totalActions: rows.length, actions: page };
  };

/** A lookup over the fake storage; `spends` answers SEAL_TX_SPENDS for each txid; no BEEF (never on chain). */
const lookupOf = (
  list: ListActionsFn,
  spends: (txid: string) => Promise<SealChainSpends | null>,
  beef: (txid: string) => Promise<number[] | null> = async () => null,
  now: () => number = Date.now,
): SealTxLookup => ({
  find: (script, since, opts) =>
    findSealAction(list, script, since, 'specOpFailedActions', now(), opts?.failedSeenAt, opts?.failedSet),
  beef,
  chainSpends: spends,
});

describe('a seal refused as a double spend', () => {
  test('the other payment NOT mined → still held: no release, no cancel, the check says why and keeps looking', async () => {
    gate.expectLines(`warn [nativeSeal] pay failed ${DOUBLE_SPEND_PENDING_MESSAGE}`);
    let t = 1_000_000;
    const now = () => t;
    const { log, store, api, e, tx, script } = await refused('DS1', now);
    expect(e.code).toBe('pending_recovery');
    let asked = 0;
    let contestedSaid = 0;
    const waits: number[] = [];
    const r = await settleUnsureSeal({
      api,
      store,
      nonce: e.nonce!,
      now,
      lookup: lookupOf(
        storeWith([{ txid: tx.txid, status: 'failed', script }]),
        async () => (asked++, { rawTx: tx.raw, spenders: { [`${COIN}_1`]: { txid: OTHER, mined: false } } }),
        undefined,
        now,
      ),
      onContested: () => void contestedSaid++,
      sleep: async (ms) => void (waits.push(ms), (t += ms)),
    });
    expect(r.k).toBe('unknown');
    expect(asked).toBeGreaterThan(0);
    expect(contestedSaid).toBe(asked);
    // Looked on past the usual 4 minutes, every 30 s, but bounded.
    const total = waits.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(SETTLE_MAX_MS);
    expect(total).toBeLessThanOrEqual(SETTLE_CONTESTED_MAX_MS);
    expect(waits.at(-1)).toBe(SETTLE_CONTESTED_LOOK_MS);
    expect(count(log, 'cancel') + count(log, 'recover')).toBe(0);
    expect(store.list()).toMatchObject([{ documentId: 'DS1', beefHex: '', txid: tx.txid }]);
    // Reopened: recovery keeps it too.
    const out = await recoverNativeSeals(
      api,
      store,
      'DS1',
      null,
      lookupOf(
        storeWith([{ txid: tx.txid, status: 'failed', script }]),
        async () => ({ rawTx: tx.raw, spenders: { [`${COIN}_1`]: { txid: OTHER, mined: false } } }),
        undefined,
        now,
      ),
      { identityKey: SEAL_KEY, now },
    );
    expect(out.map((x) => x.outcome)).toEqual(['kept']);
    expect(store.list()).toHaveLength(1);
    expect(CONTESTED_PAYMENT_NOTE).not.toMatch(/nothing was paid/i);
  });

  test('the other payment MINED → released: "Nothing was paid", nonce cancelled, the SAME drawing, one new payment', async () => {
    gate.expectLines(`warn [nativeSeal] pay failed ${DOUBLE_SPEND_PENDING_MESSAGE}`);
    let t = 1_000_000;
    const now = () => t;
    const { log, store, api, e, tx, script, rec } = await refused('DS2', now);
    const kept: number[] = [];
    const r = await settleUnsureSeal({
      api,
      store,
      nonce: e.nonce!,
      now,
      lookup: lookupOf(
        storeWith([{ txid: tx.txid, status: 'failed', script }]),
        async () => {
          kept.push(t - rec.savedAt);
          return { rawTx: tx.raw, spenders: { [`${COIN}_1`]: { txid: OTHER, mined: true } } };
        },
        undefined,
        now,
      ),
      sleep: async (ms) => void (t += ms),
    });
    expect(r.k).toBe('not_paid');
    // The same age floor as the one release rule: proven earlier, released only once the record is 3 minutes old.
    expect(kept[0]).toBeLessThan(RELEASE_MIN_AGE_MS);
    expect(t - rec.savedAt).toBeGreaterThanOrEqual(RELEASE_MIN_AGE_MS);
    expect(count(log, 'cancel')).toBe(1);
    expect(count(log, 'recover')).toBe(0);
    expect(store.list()).toEqual([]);
    const d = (r as { drawing: { svg: string } }).drawing;
    expect(d.svg).toBe(SVG);
    // Try again: a new session and one payment that goes out.
    const out = await seal({ log, store, documentId: 'DS2', svg: d.svg, now });
    expect(out.sealed).toBe(true);
    expect(count(log, 'pay')).toBe(2);
    expect(log.filter((l) => l.startsWith('prepare:')).length).toBe(2);
  });

  test('19:05 → 19:13: contested for 8 minutes, then mined → "Nothing was paid" within one look (30 s) of the block', async () => {
    gate.expectLines(`warn [nativeSeal] pay failed ${DOUBLE_SPEND_PENDING_MESSAGE}`);
    let t = 1_000_000;
    const now = () => t;
    const { store, api, e, tx, script, rec } = await refused('DS3', now);
    const MINED_AFTER = 8 * 60_000;
    const r = await settleUnsureSeal({
      api,
      store,
      nonce: e.nonce!,
      now,
      lookup: lookupOf(
        storeWith([{ txid: tx.txid, status: 'failed', script }]),
        async () => ({
          rawTx: tx.raw,
          spenders: { [`${COIN}_1`]: { txid: OTHER, mined: t - rec.savedAt >= MINED_AFTER } },
        }),
        undefined,
        now,
      ),
      sleep: async (ms) => void (t += ms),
    });
    expect(r.k).toBe('not_paid');
    expect(t - rec.savedAt).toBeGreaterThanOrEqual(MINED_AFTER);
    expect(t - rec.savedAt).toBeLessThanOrEqual(MINED_AFTER + SETTLE_CONTESTED_LOOK_MS);
  });

  test('a lookup that fails is never proof → held (no answer, a thrown error, an input left out, an unclean scan)', async () => {
    gate.expectLines(`warn [nativeSeal] pay failed ${DOUBLE_SPEND_PENDING_MESSAGE}`);
    let t = 1_000_000;
    const now = () => t;
    const { log, store, api, tx, script } = await refused('DS4', now, [
      [COIN, 1],
      [COIN2, 0],
    ]);
    const list = storeWith([{ txid: tx.txid, status: 'failed', script }]);
    const mined = { txid: OTHER, mined: true };
    const answers: ((txid: string) => Promise<SealChainSpends | null>)[] = [
      async () => null, // the background couldn't read it (remote store, not mainnet, a fault)
      async () => Promise.reject(new Error('worker gone')),
      async () => ({ rawTx: tx.raw, spenders: { [`${COIN}_1`]: mined } }), // COIN2 unanswered: can't tell
      async () => ({ rawTx: [1, 2, 3], spenders: { [`${COIN}_1`]: mined, [`${COIN2}_0`]: null } }), // not our tx
      async () => ({ rawTx: sealTx(script, [[COIN, 1]]).raw, spenders: { [`${COIN}_1`]: mined } }), // another tx
    ];
    for (const spends of answers) {
      t += RELEASE_MIN_AGE_MS; // old enough: only the proof is missing
      const out = await recoverNativeSeals(api, store, 'DS4', null, lookupOf(list, spends, undefined, now), {
        identityKey: SEAL_KEY,
        now,
      });
      expect(out.map((x) => x.outcome)).toEqual(['kept']);
    }
    // A seal row still being built (no txid) next to it: the scan isn't clean, so no proof.
    const building: ListActionsFn = async (args) => {
      const r = await list(args);
      if (args.labels.length > 1) return r;
      const extra = {
        txid: '',
        status: 'unsigned',
        description: SEAL_ACTION_DESCRIPTION,
        outputs: [{ lockingScript: script }],
      };
      return { totalActions: r.totalActions + 1, actions: args.offset === 0 ? [...r.actions, extra] : r.actions };
    };
    const full = async () => ({ rawTx: tx.raw, spenders: { [`${COIN}_1`]: mined, [`${COIN2}_0`]: null } });
    const out = await recoverNativeSeals(api, store, 'DS4', null, lookupOf(building, full, undefined, now), {
      identityKey: SEAL_KEY,
      now,
    });
    expect(out.map((x) => x.outcome)).toEqual(['kept']);
    expect(count(log, 'cancel')).toBe(0);
    expect(store.list()).toHaveLength(1);
    // And with everything answered, the same record is released.
    const done = await recoverNativeSeals(api, store, 'DS4', null, lookupOf(list, full, undefined, now), {
      identityKey: SEAL_KEY,
      now,
    });
    expect(done.map((x) => x.outcome)).toEqual(['released']);
    expect(count(log, 'cancel')).toBe(1);
  });

  test("the seal's OWN transaction is the spender (it went out) → never released; recorded once its BEEF comes", async () => {
    gate.expectLines(`warn [nativeSeal] pay failed ${DOUBLE_SPEND_PENDING_MESSAGE}`);
    let t = 1_000_000;
    const now = () => t;
    const { log, store, api, e, tx, script } = await refused('DS5', now);
    const list = storeWith([{ txid: tx.txid, status: 'failed', script }]);
    const ourMined = async () => ({ rawTx: tx.raw, spenders: { [`${COIN}_1`]: { txid: tx.txid, mined: true } } });
    t += RELEASE_MIN_AGE_MS;
    const out = await recoverNativeSeals(api, store, 'DS5', null, lookupOf(list, ourMined, undefined, now), {
      identityKey: SEAL_KEY,
      now,
    });
    expect(out.map((x) => x.outcome)).toEqual(['kept']);
    expect(count(log, 'cancel')).toBe(0);
    // The chain's services now have it: found, recorded by /recover with its BEEF, never released or paid again.
    const r = await settleUnsureSeal({
      api,
      store,
      nonce: e.nonce!,
      now,
      lookup: lookupOf(list, ourMined, async () => [7, 7], now),
      sleep: async (ms) => void (t += ms),
    });
    expect(r.k).toBe('recorded');
    expect(count(log, 'recover')).toBe(1);
    expect(count(log, 'cancel')).toBe(0);
    expect(count(log, 'pay')).toBe(1);
    expect(store.list()).toEqual([]);
  });

  test('two seal transactions in the store: BOTH must be proven dead', async () => {
    gate.expectLines(`warn [nativeSeal] pay failed ${DOUBLE_SPEND_PENDING_MESSAGE}`);
    let t = 1_000_000;
    const now = () => t;
    const { log, store, api, tx, script } = await refused('DS6', now);
    const tx2 = sealTx(script, [[COIN2, 3]]);
    const list = storeWith([
      { txid: tx.txid, status: 'failed', script },
      { txid: tx2.txid, status: 'failed', script },
    ]);
    const spends = (second: { txid: string; mined: boolean } | null) => async (txid: string) =>
      txid === tx.txid
        ? { rawTx: tx.raw, spenders: { [`${COIN}_1`]: { txid: OTHER, mined: true } } }
        : { rawTx: tx2.raw, spenders: { [`${COIN2}_3`]: second } };
    t += RELEASE_MIN_AGE_MS;
    for (const second of [null, { txid: OTHER, mined: false }]) {
      const out = await recoverNativeSeals(api, store, 'DS6', null, lookupOf(list, spends(second), undefined, now), {
        identityKey: SEAL_KEY,
        now,
      });
      expect(out.map((x) => x.outcome)).toEqual(['kept']);
    }
    expect(count(log, 'cancel')).toBe(0);
    const out = await recoverNativeSeals(
      api,
      store,
      'DS6',
      null,
      lookupOf(list, spends({ txid: '44'.repeat(32), mined: true }), undefined, now),
      { identityKey: SEAL_KEY, now },
    );
    expect(out.map((x) => x.outcome)).toEqual(['released']);
  });
});

describe('sealTxsDead (pure)', () => {
  const SCRIPT = composedFor({ documentId: 'D', fieldIds: ['f1'], svg: SVG, nonce: 'N1' }).lockingScriptHex;
  const a = sealTx(SCRIPT, [[COIN, 0]]);
  const other = sealTx('006a0101', [[COIN2, 0]]); // another document's seal (a blind row)
  const minedBy = { [`${COIN}_0`]: { txid: OTHER, mined: true } };
  const spends = (m: Record<string, SealChainSpends>) => async (txid: string) => m[txid] ?? null;

  test('dead / contested / no', async () => {
    expect(await sealTxsDead(spends({ [a.txid]: { rawTx: a.raw, spenders: minedBy } }), [a.txid], SCRIPT)).toBe('dead');
    const live = { [`${COIN}_0`]: { txid: OTHER, mined: false } };
    expect(await sealTxsDead(spends({ [a.txid]: { rawTx: a.raw, spenders: live } }), [a.txid], SCRIPT)).toBe(
      'contested',
    );
    const unspent = { [`${COIN}_0`]: null };
    expect(await sealTxsDead(spends({ [a.txid]: { rawTx: a.raw, spenders: unspent } }), [a.txid], SCRIPT)).toBe('no');
    expect(await sealTxsDead(spends({}), [a.txid], SCRIPT)).toBe('no');
    expect(await sealTxsDead(spends({}), [], SCRIPT)).toBe('no');
    expect(await sealTxsDead(spends({}), ['not-a-txid'], SCRIPT)).toBe('no');
    const bad = { [`${COIN}_0`]: { txid: 'zz', mined: true } };
    expect(await sealTxsDead(spends({ [a.txid]: { rawTx: a.raw, spenders: bad } }), [a.txid], SCRIPT)).toBe('no');
  });

  test("a blind candidate that isn't this seal is passed over; at least one must be this seal's", async () => {
    const m = {
      [a.txid]: { rawTx: a.raw, spenders: minedBy },
      [other.txid]: { rawTx: other.raw, spenders: {} },
    };
    expect(await sealTxsDead(spends(m), [a.txid, other.txid], SCRIPT)).toBe('dead');
    expect(await sealTxsDead(spends(m), [other.txid], SCRIPT)).toBe('no');
  });
});

describe('findSealAction names every candidate (the release must see them all)', () => {
  const S = '006a0102aabb';
  const T1 = '01'.repeat(32);
  const T2 = '02'.repeat(32);
  test('all hits and blind rows, the first hit as before, and whether the scan was clean', async () => {
    const list: ListActionsFn = async (args) => {
      const failedList = args.labels.length > 1;
      const actions = failedList
        ? [{ txid: T2, status: 'failed', description: SEAL_ACTION_DESCRIPTION, outputs: [{ lockingScript: S }] }]
        : [
            { txid: T1, status: 'unproven', description: SEAL_ACTION_DESCRIPTION, outputs: [{ lockingScript: S }] },
            { txid: '03'.repeat(32), status: 'unproven', description: SEAL_ACTION_DESCRIPTION, outputs: [{}] },
          ];
      return { totalActions: actions.length, actions };
    };
    expect(await findSealAction(list, S, 0, 'failed')).toEqual({
      found: true,
      txid: T1,
      all: [T1, T2, '03'.repeat(32)],
      clean: true,
    });
    const withBuilding: ListActionsFn = async (args) => {
      const r = await list(args);
      return args.labels.length > 1
        ? r
        : {
            totalActions: 3,
            actions: [...r.actions, { txid: '', status: 'unsigned', outputs: [{ lockingScript: S }] }],
          };
    };
    expect(await findSealAction(withBuilding, S, 0, 'failed')).toMatchObject({ found: true, txid: T1, clean: false });
    // A page that fails after the hit: still found, never clean.
    let calls = 0;
    const flaky: ListActionsFn = async (args) => {
      if (calls++ > 0) throw new Error('db closed');
      return list(args);
    };
    expect(await findSealAction(flaky, S, 0, 'failed')).toMatchObject({ found: true, txid: T1, clean: false });
  });
});

describe('the page', () => {
  const page = readFileSync(new URL('./NativeSealPage.tsx', import.meta.url), 'utf8');
  test('wires the evidence from the background and says when a double spend is contested', () => {
    expect(page).toMatch(/chainSpends: async \(txid\) =>/);
    expect(page).toMatch(/action: 'SEAL_TX_SPENDS'/);
    expect(page).toMatch(/onContested:/);
    expect(page).toMatch(/phase\.contested \? CONTESTED_PAYMENT_NOTE : CHECKING_PAYMENT_NOTE/);
  });
  test('the background answers SEAL_TX_SPENDS only to the wallet itself (in the extension-only list)', () => {
    const bg = readFileSync(new URL('../../background.ts', import.meta.url), 'utf8');
    const list = bg.slice(
      bg.indexOf('const noAuthRequired'),
      bg.indexOf('if (noAuthRequired.includes(message.action))'),
    );
    expect(list).toContain("'SEAL_TX_SPENDS'");
    expect(bg).toMatch(/case 'SEAL_TX_SPENDS':/);
  });
});
