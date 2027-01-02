import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LockingScript, MerklePath, P2PKH, PrivateKey, Transaction, Utils } from '@bsv/sdk';
import {
  currentTwetchAsk,
  dropTwetchAsks,
  askTwetch,
  BAD_REQUEST_CODE,
  DISABLED_CODE,
  KEY_MISMATCH_CODE,
  NEEDS_CONNECT_CODE,
  NOT_LINKED_CODE,
  TWETCH_LOGIN,
  TWETCH_POST,
  TWETCH_SIGN_REQUEST,
  TWETCH_STATUS,
  handleTwetchCall,
  isTwetchAction,
  sheetText,
  type TwetchAsk,
  type TwetchDeps,
  type TwetchWallet,
} from './twetchCalls';
import { TwetchKeyMismatch, matchingKey, type TwetchLink, type TwetchStore } from './twetchLink';
import { aipMessage, bsmVerifyAddress, dataPushes } from './twetchPost';
import { USER_DENIED_CODE } from '../../services/userDenied';
import { pairedOrigin } from '../../services/originKey';
import { sameSite } from '../../services/siteBlockGate';
import { BUILT_TTL_MS, forgetBuilt, rememberBuilt, validateSignRequest } from './signRequest';

const ORIGIN = 'https://bchatx.com';
const NOW = 1793083013296;
const CHALLENGE = `twetch-login:${'ab'.repeat(32)}:${NOW}`;

const linkFor = (key: PrivateKey, extra: Partial<TwetchLink> = {}): TwetchLink => ({
  publicKey: key.toPublicKey().toString(),
  address: key.toPublicKey().toAddress(),
  userId: '19',
  name: 'dagashi',
  linkedAt: NOW,
  ...extra,
});

/** In-memory store: `wif` is what decrypts, `link` the public record (mismatch when they differ). */
const fakeStore = (wifKey: PrivateKey, link: TwetchLink | undefined) => {
  const state = { link, sites: [] as string[] };
  const store: TwetchStore = {
    link: () => state.link,
    key: async () => matchingKey(wifKey.toWif(), state.link),
    accountWords: async () => undefined,
    save: async () => undefined,
    addLoginSite: async (o) => {
      state.sites.push(o);
      if (state.link) state.link = { ...state.link, loginSites: [...(state.link.loginSites ?? []), o] };
    },
    forget: async () => undefined,
  };
  return { store, state };
};

/** A wallet whose createAction funds the given output from one 10,000-sat coin (mined, fake proof) and returns
 * AtomicBEEF, like the real noSend path. Nothing is broadcast: there is no network here at all. */
const fakeWallet = (opts: { tamper?: boolean } = {}) => {
  const coinKey = PrivateKey.fromRandom();
  const calls = { create: [] as unknown[], abort: [] as string[] };
  const wallet: TwetchWallet = {
    createAction: async (a: never) => {
      calls.create.push(a);
      const args = a as { outputs: { lockingScript: string; satoshis: number }[]; options: Record<string, unknown> };
      const parent = new Transaction();
      parent.addOutput({ lockingScript: new P2PKH().lock(coinKey.toPublicKey().toAddress()), satoshis: 10_000 });
      parent.merklePath = new MerklePath(900000, [[{ offset: 0, hash: parent.id('hex'), txid: true }]]);
      const tx = new Transaction();
      tx.addInput({
        sourceTransaction: parent,
        sourceOutputIndex: 0,
        unlockingScriptTemplate: new P2PKH().unlock(coinKey),
      });
      for (const o of args.outputs)
        tx.addOutput({
          lockingScript: LockingScript.fromHex(opts.tamper ? '006a' : o.lockingScript),
          satoshis: o.satoshis,
        });
      tx.addOutput({ lockingScript: new P2PKH().lock(coinKey.toPublicKey().toAddress()), satoshis: 9_800 });
      await tx.sign();
      return { tx: tx.toAtomicBEEF(), txid: tx.id('hex') };
    },
    abortAction: async ({ reference }) => {
      calls.abort.push(reference);
      return { aborted: true };
    },
  };
  return { wallet, calls };
};

const depsFor = (over: Partial<TwetchDeps> & { answer?: boolean } = {}) => {
  const asks: TwetchAsk[] = [];
  const settled: string[] = [];
  const deps: TwetchDeps = {
    store: undefined,
    wallet: undefined,
    bsvUsd: async () => 40,
    proven: true,
    mayRead: async () => 'yes',
    grantKey: ORIGIN,
    ask: async (a) => {
      asks.push(a);
      return over.answer ?? true;
    },
    settle: (_w, txid) => settled.push(txid),
    now: () => NOW,
    enabled: true,
    ...over,
  };
  return { deps, asks, settled };
};

describe('routing and flag', () => {
  test('exact call names', () => {
    expect([TWETCH_STATUS, TWETCH_LOGIN, TWETCH_POST]).toEqual([
      'twetch.status',
      'twetch.loginSign',
      'twetch.buildPost',
    ]);
    expect(isTwetchAction('twetch.status')).toBe(true);
    expect(isTwetchAction('twetch.signAnything')).toBe(false);
  });
  test('off when the flag is off (store builds)', async () => {
    const { deps } = depsFor({ enabled: false });
    const r = await handleTwetchCall(TWETCH_STATUS, {}, ORIGIN, deps);
    expect(r).toEqual({ error: { code: DISABLED_CODE, message: expect.any(String) } });
  });
});

describe('twetch.status', () => {
  test('not linked', async () => {
    const { deps, asks } = depsFor();
    expect(await handleTwetchCall(TWETCH_STATUS, undefined, ORIGIN, deps)).toEqual({ result: { linked: false } });
    expect(asks).toHaveLength(0);
  });
  test('linked: public facts only, no prompt', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { deps, asks } = depsFor({ store });
    const r = (await handleTwetchCall(TWETCH_STATUS, undefined, ORIGIN, deps)) as { result: Record<string, unknown> };
    expect(r.result).toEqual({
      linked: true,
      handle: 'dagashi',
      userId: '19',
      publicKey: key.toPublicKey().toString(),
    });
    expect(JSON.stringify(r)).not.toContain(key.toWif());
    expect(asks).toHaveLength(0);
  });
});

describe('twetch.status is for sites you use, while the wallet is open', () => {
  const linked = () => {
    const key = PrivateKey.fromRandom();
    return fakeStore(key, linkFor(key)).store;
  };
  const status = (over: Partial<TwetchDeps>) =>
    handleTwetchCall(TWETCH_STATUS, undefined, ORIGIN, depsFor({ store: linked(), ...over }).deps);

  test('a site that is not connected learns nothing about the account, linked or not', async () => {
    const answer = { result: { linked: false, needsConnect: true } };
    expect(await status({ mayRead: async () => 'not-connected' })).toEqual(answer);
    expect(
      await status({
        mayRead: async () => 'not-connected',
        store: fakeStore(PrivateKey.fromRandom(), undefined).store,
      }),
    ).toEqual(answer);
    expect(await status({ mayRead: undefined as never })).toEqual(answer);
    expect(await status({ mayRead: () => Promise.reject(new Error('x')) })).toEqual(answer);
  });
  test('locked: refused, connected or not', async () => {
    expect(await status({ mayRead: async () => 'locked' })).toMatchObject({ error: { code: 'LOCKED' } });
  });
});

describe('a site that is not connected cannot tell who is linked, or whether anyone is', () => {
  const key = PrivateKey.fromRandom();
  const sign = (userId: string) => ({
    method: 'POST',
    path: '/v1/posts',
    userId,
    ts: NOW,
    body: JSON.stringify({ userId: Number(userId), content: 'gm', txHex: 'aa' }),
  });
  const linked = () => fakeStore(key, linkFor(key)).store; // userId 19
  const unlinked = () => fakeStore(key, undefined).store;
  const CASES: [string, () => TwetchStore, string][] = [
    ['linked', linked, '19'],
    ['linked, another id', linked, '20'],
    ['not linked', unlinked, '19'],
  ];
  const answers = async (over: Partial<TwetchDeps>) => {
    const out: string[] = [];
    for (const [, store, userId] of CASES) {
      forgetBuilt();
      const all: unknown[] = [];
      for (const [action, params] of [
        [TWETCH_STATUS, {}],
        [TWETCH_LOGIN, { challenge: CHALLENGE }],
        [TWETCH_LOGIN, { challenge: 'x' }],
        [TWETCH_POST, { text: 'gm' }],
        [TWETCH_SIGN_REQUEST, sign(userId)],
      ] as const) {
        const { deps, asks } = depsFor({ store: store(), wallet: fakeWallet().wallet, ...over });
        all.push(await handleTwetchCall(action, params, ORIGIN, deps), asks.length);
      }
      out.push(JSON.stringify(all));
    }
    return out;
  };

  test('not connected: every call gives the same answer in every case', async () => {
    const a = await answers({ mayRead: async () => 'not-connected' });
    expect(new Set(a).size).toBe(1);
    expect(a[0]).toContain(NEEDS_CONNECT_CODE);
    expect(a[0]).not.toContain('dagashi');
  });
  test('the connect sheet declined: the same', async () => {
    const a = await answers({ mayRead: async () => 'not-connected', connect: async () => false });
    expect(new Set(a).size).toBe(1);
    expect(a[0]).toContain(USER_DENIED_CODE);
  });
  test('locked: the same', async () => {
    const a = await answers({ mayRead: async () => 'locked' });
    expect(new Set(a).size).toBe(1);
    expect(JSON.parse(a[0]).filter((x: unknown) => typeof x === 'object')).toEqual(
      Array(5).fill({ error: { code: 'LOCKED', message: expect.any(String) } }),
    );
  });
  test('connected, but nothing built: signRequest is still the same for a right id, a wrong one and no account', async () => {
    const got = new Set<string>();
    for (const [, store, userId] of CASES) {
      forgetBuilt();
      got.add(
        JSON.stringify(
          await handleTwetchCall(TWETCH_SIGN_REQUEST, sign(userId), ORIGIN, depsFor({ store: store() }).deps),
        ),
      );
    }
    expect(got.size).toBe(1);
  });
  test('first sign-in from a new site: connect, then the Twetch sheet, then the signature; no sheets after that', async () => {
    const { store, state } = fakeStore(key, linkFor(key));
    const order: string[] = [];
    let connected = false;
    const deps = {
      ...depsFor({ store }).deps,
      mayRead: async () => (connected ? ('yes' as const) : ('not-connected' as const)),
      connect: async () => (order.push('connect'), (connected = true)),
      ask: async (a: TwetchAsk) => (order.push(a.kind), true),
    };
    const login = () => handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, deps);
    expect(await login()).toMatchObject({ result: { address: key.toPublicKey().toAddress() } });
    expect(order).toEqual(['connect', 'login']);
    expect(state.sites).toEqual([ORIGIN]);
    expect(await login()).toHaveProperty('result');
    expect(order).toHaveLength(2);
  });
});

describe('twetch.loginSign', () => {
  test('asks the first time per site, then signs without a sheet', async () => {
    const key = PrivateKey.fromRandom();
    const { store, state } = fakeStore(key, linkFor(key));
    const { deps, asks } = depsFor({ store });
    const r = (await handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, deps)) as {
      result: { signature: string; publicKey: string; address: string };
    };
    expect(asks).toEqual([{ kind: 'login', host: 'bchatx.com', handle: '@dagashi', proven: true }]);
    expect(sheetText(asks[0]).title).toBe('Sign in to Twetch as @dagashi?');
    expect(r.result.publicKey).toBe(key.toPublicKey().toString());
    expect(r.result.address).toBe(key.toPublicKey().toAddress());
    expect(bsmVerifyAddress(Utils.toArray(CHALLENGE, 'utf8'), r.result.signature, r.result.address)).toBe(true);
    expect(state.sites).toEqual([ORIGIN]);
    await handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, deps);
    expect(asks).toHaveLength(1);
    await handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, 'https://other.example', {
      ...deps,
      grantKey: 'https://other.example',
    });
    expect(asks).toHaveLength(2);
  });
  test('declined: no signature, site not remembered', async () => {
    const key = PrivateKey.fromRandom();
    const { store, state } = fakeStore(key, linkFor(key));
    const { deps } = depsFor({ store, answer: false });
    const r = await handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, deps);
    expect(r).toEqual({ error: { code: USER_DENIED_CODE, message: expect.any(String) } });
    expect(state.sites).toEqual([]);
  });
  test('refuses anything that is not a fresh Twetch challenge, before any sheet', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { deps, asks } = depsFor({ store });
    for (const challenge of [
      'please sign',
      'a'.repeat(10_000),
      `twetch-login:${'ab'.repeat(32)}:${NOW - 3_600_000}`,
      'tw\u0007',
    ]) {
      const r = (await handleTwetchCall(TWETCH_LOGIN, { challenge }, ORIGIN, deps)) as { error: { code: string } };
      expect(r.error.code).toBe(BAD_REQUEST_CODE);
    }
    expect(asks).toHaveLength(0);
  });
  test('not linked', async () => {
    const { deps } = depsFor({ store: fakeStore(PrivateKey.fromRandom(), undefined).store });
    const r = (await handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, deps)) as {
      error: { code: string };
    };
    expect(r.error.code).toBe(NOT_LINKED_CODE);
  });
  test('refuses to sign when the stored key is not the Twetch account key', async () => {
    const stored = PrivateKey.fromRandom();
    const twetchAccount = PrivateKey.fromRandom();
    const { store } = fakeStore(stored, linkFor(twetchAccount));
    const { deps, asks } = depsFor({ store });
    const r = (await handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, deps)) as {
      error: { code: string };
    };
    expect(r.error.code).toBe(KEY_MISMATCH_CODE);
    expect(asks).toHaveLength(0);
  });
});

describe('twetch.buildPost', () => {
  test('builds a noSend tx with the signed post, shows text + fee, returns txHex', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { wallet, calls } = fakeWallet();
    const { deps, asks, settled } = depsFor({ store, wallet });
    const r = (await handleTwetchCall(TWETCH_POST, { text: 'gm Twetch', replyTxid: 'c'.repeat(64) }, ORIGIN, deps)) as {
      result: { txHex: string; txid: string };
    };
    const args = calls.create[0] as { options: Record<string, unknown>; outputs: { satoshis: number }[] };
    expect(args.options.noSend).toBe(true);
    expect(args.outputs).toHaveLength(1);
    expect(args.outputs[0].satoshis).toBe(0); // nothing paid to Twetch
    expect(asks).toEqual([
      {
        kind: 'post',
        host: 'bchatx.com',
        handle: '@dagashi',
        proven: true,
        preview: 'gm Twetch',
        notes: ['A reply to cccccc…cccc'],
        reply: true,
        fee: 'under $0.01',
      },
    ]);
    const t = sheetText(asks[0]);
    expect(t.title).toBe('Reply on Twetch as @dagashi?');
    expect(t.body).toContain('Network fee under $0.01');
    expect(t.body).toContain('Nothing is paid to Twetch');
    const tx = Transaction.fromHex(r.result.txHex);
    expect(tx.id('hex')).toBe(r.result.txid);
    // The post verifies against the Twetch key (AIP), with the ts the call stamped.
    const pushes = dataPushes({ text: 'gm Twetch', replyTxid: 'c'.repeat(64) }, NOW);
    const sig = Utils.toUTF8(Utils.toArray(tx.outputs[0].lockingScript.toHex().slice(-176), 'hex'));
    expect(bsmVerifyAddress(aipMessage(pushes), sig, key.toPublicKey().toAddress())).toBe(true);
    // Handed off: never aborted, watched instead.
    expect(calls.abort).toEqual([]);
    expect(settled).toEqual([r.result.txid]);
  });
  test('declined: the unsent action is aborted (it never left the phone)', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { wallet, calls } = fakeWallet();
    const { deps, settled } = depsFor({ store, wallet, answer: false });
    const r = (await handleTwetchCall(TWETCH_POST, { text: 'no' }, ORIGIN, deps)) as { error: { code: string } };
    expect(r.error.code).toBe(USER_DENIED_CODE);
    expect(calls.abort).toHaveLength(1);
    expect(settled).toEqual([]);
  });
  test('refuses a tx the wallet changed, and aborts it', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { wallet, calls } = fakeWallet({ tamper: true });
    const { deps, asks } = depsFor({ store, wallet });
    const r = (await handleTwetchCall(TWETCH_POST, { text: 'x' }, ORIGIN, deps)) as { error: { message: string } };
    expect(r.error.message).toMatch(/changed the post/);
    expect(asks).toHaveLength(0);
    expect(calls.abort).toHaveLength(1);
  });
  test('refuses oversized text and bad replies before building anything', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { wallet, calls } = fakeWallet();
    const { deps } = depsFor({ store, wallet });
    for (const p of [{ text: 'a'.repeat(25_001) }, { text: 'x', replyTxid: 'zz' }, { text: '' }]) {
      const r = (await handleTwetchCall(TWETCH_POST, p, ORIGIN, deps)) as { error: { code: string } };
      expect(r.error.code).toBe(BAD_REQUEST_CODE);
    }
    expect(calls.create).toHaveLength(0);
  });
  test('key mismatch: nothing built', async () => {
    const { store } = fakeStore(PrivateKey.fromRandom(), linkFor(PrivateKey.fromRandom()));
    const { wallet, calls } = fakeWallet();
    const { deps } = depsFor({ store, wallet });
    const r = (await handleTwetchCall(TWETCH_POST, { text: 'x' }, ORIGIN, deps)) as { error: { code: string } };
    expect(r.error.code).toBe(KEY_MISMATCH_CODE);
    expect(calls.create).toHaveLength(0);
  });
  test('locked wallet', async () => {
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { deps } = depsFor({ store });
    const r = (await handleTwetchCall(TWETCH_POST, { text: 'x' }, ORIGIN, deps)) as { error: { code: string } };
    expect(r.error.code).toBe('LOCKED');
  });
});

describe('matchingKey', () => {
  test('throws on mismatch or missing', () => {
    const k = PrivateKey.fromRandom();
    expect(matchingKey(k.toWif(), linkFor(k)).toWif()).toBe(k.toWif());
    expect(() => matchingKey(k.toWif(), linkFor(PrivateKey.fromRandom()))).toThrow(TwetchKeyMismatch);
    expect(() => matchingKey(undefined, linkFor(k))).toThrow(TwetchKeyMismatch);
    expect(() => matchingKey('not a wif', linkFor(k))).toThrow(TwetchKeyMismatch);
  });
});

describe('twetch.signRequest', () => {
  const TEXT = 'gm Twetch';
  /** Link, build (and approve) one post from ORIGIN, return what signRequest needs. */
  const built = async (over: { reply?: boolean; enabled?: boolean } = {}) => {
    forgetBuilt();
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { wallet } = fakeWallet();
    const clock = { now: NOW };
    const { deps, asks } = depsFor({ store, wallet, now: () => clock.now, enabled: over.enabled ?? true });
    const r = (await handleTwetchCall(
      TWETCH_POST,
      { text: TEXT, ...(over.reply && { replyTxid: 'c'.repeat(64) }) },
      ORIGIN,
      { ...deps, enabled: true },
    )) as { result: { txHex: string } };
    asks.length = 0;
    const body = (b: Record<string, unknown> = {}) =>
      JSON.stringify({ userId: 19, content: TEXT, txHex: r.result.txHex, ...b });
    const params = (p: Record<string, unknown> = {}) => ({
      method: 'POST',
      path: '/v1/posts',
      userId: '19',
      ts: NOW,
      body: body(),
      ...p,
    });
    const call = (p: unknown, origin = ORIGIN) =>
      handleTwetchCall(TWETCH_SIGN_REQUEST, p, origin, { ...deps, grantKey: origin });
    return { key, deps, asks, clock, body, params, call, txHex: r.result.txHex };
  };
  const code = (r: unknown) => (r as { error?: { code: string } }).error?.code;

  test('signs the exact string the wallet builds, with the Twetch key, no sheet', async () => {
    const t = await built();
    const r = (await t.call(t.params())) as { result: { signature: string } };
    const msg = `POST\n/v1/posts\n19\n${NOW}\n${t.body()}`;
    expect(bsmVerifyAddress(Utils.toArray(msg, 'utf8'), r.result.signature, t.key.toPublicKey().toAddress())).toBe(
      true,
    );
    expect(Object.keys(r.result)).toEqual(['signature']);
    expect(t.asks).toHaveLength(0);
  });

  test('a caller message is never signed: equal is ignored, different is refused', async () => {
    const t = await built();
    const msg = `POST\n/v1/posts\n19\n${NOW}\n${t.body()}`;
    const ok = (await t.call(t.params({ message: msg }))) as { result: { signature: string } };
    expect(bsmVerifyAddress(Utils.toArray(msg, 'utf8'), ok.result.signature, t.key.toPublicKey().toAddress())).toBe(
      true,
    );
    expect(code(await t.call(t.params({ message: 'anything else' })))).toBe(BAD_REQUEST_CODE);
  });

  test("paidSats: only the built tx's exact miner fee (absent is fine)", async () => {
    const t = await built();
    expect('result' in (await t.call(t.params({ body: t.body({ paidSats: 200 }) })))).toBe(true); // 10,000 − 9,800
    for (const v of [199, 201, 200.5, '200', -200, null])
      expect(code(await t.call(t.params({ body: t.body({ paidSats: v }) })))).toBe(BAD_REQUEST_CODE);
    expect('result' in (await t.call(t.params()))).toBe(true);
  });

  test('buildPost returns fee = inputs − outputs', async () => {
    forgetBuilt();
    const key = PrivateKey.fromRandom();
    const { store } = fakeStore(key, linkFor(key));
    const { wallet } = fakeWallet();
    const { deps } = depsFor({ store, wallet });
    const r = (await handleTwetchCall(TWETCH_POST, { text: TEXT }, ORIGIN, deps)) as { result: { fee: number } };
    expect(r.result.fee).toBe(10_000 - 9_800);
  });

  test('replies may carry replyPostId; plain posts may not', async () => {
    const t = await built({ reply: true });
    expect('result' in (await t.call(t.params({ body: t.body({ replyPostId: 42 }) })))).toBe(true);
    const p = await built();
    expect(code(await p.call(p.params({ body: p.body({ replyPostId: 42 }) })))).toBe(BAD_REQUEST_CODE);
  });

  test('each guard refuses with INVALID_PARAMS', async () => {
    const t = await built();
    const bad: Record<string, unknown>[] = [
      { method: 'GET' },
      { method: 'post' },
      { path: '/v1/posts/1' },
      { path: '/v1/payments' },
      { ts: NOW - 5 * 60 * 1000 - 1 },
      { ts: NOW + 5 * 60 * 1000 + 1 },
      { ts: String(NOW) },
      { userId: '20' },
      { userId: 'x19' },
      { body: t.body({ userId: 20 }) },
      { body: t.body({ txHex: t.txHex + '00' }) },
      { body: t.body({ paidSats: 1000 }) },
      { body: t.body({ payParams: { to: 'x' } }) },
      { body: t.body({ content: 'something else' }) },
      { body: 'not json' },
      { body: '[1]' },
      { body: { userId: 19 } },
      { extra: 1 },
    ];
    for (const b of bad)
      expect([JSON.stringify(b).slice(0, 40), code(await t.call(t.params(b)))]).toEqual([
        JSON.stringify(b).slice(0, 40),
        BAD_REQUEST_CODE,
      ]);
    // Numeric userId compares the same as the string form.
    expect('result' in (await t.call(t.params({ userId: 19 })))).toBe(true);
  });

  test("txHex must come from this origin's own buildPost, and expires", async () => {
    const t = await built();
    expect(code(await t.call(t.params(), 'https://evil.example'))).toBe(BAD_REQUEST_CODE);
    t.clock.now = NOW + BUILT_TTL_MS + 1;
    expect(code(await t.call(t.params({ ts: t.clock.now })))).toBe(BAD_REQUEST_CODE);
    forgetBuilt();
    t.clock.now = NOW;
    expect(code(await t.call(t.params()))).toBe(BAD_REQUEST_CODE);
  });

  test('key mismatch, not linked, flag off', async () => {
    const t = await built();
    const other = PrivateKey.fromRandom();
    const { store } = fakeStore(other, linkFor(t.key));
    expect(code(await handleTwetchCall(TWETCH_SIGN_REQUEST, t.params(), ORIGIN, { ...t.deps, store }))).toBe(
      KEY_MISMATCH_CODE,
    );
    const { store: none } = fakeStore(t.key, undefined);
    expect(code(await handleTwetchCall(TWETCH_SIGN_REQUEST, t.params(), ORIGIN, { ...t.deps, store: none }))).toBe(
      BAD_REQUEST_CODE,
    );
    expect(code(await handleTwetchCall(TWETCH_SIGN_REQUEST, t.params(), ORIGIN, { ...t.deps, enabled: false }))).toBe(
      DISABLED_CODE,
    );
    expect(isTwetchAction(TWETCH_SIGN_REQUEST)).toBe(true); // pair/sessions.ts routes every isTwetchAction call here
  });
});

describe('approvals of a pairing are its own', () => {
  const PAIR = pairedOrigin(ORIGIN, 'A'.repeat(22));
  const OTHER_PAIR = pairedOrigin(ORIGIN, 'B'.repeat(22));

  test('sign-in: a site approved in the browser still shows the sheet for a pairing that names it', async () => {
    const key = PrivateKey.fromRandom();
    const { store, state } = fakeStore(key, linkFor(key, { loginSites: [ORIGIN] }));
    const asks: TwetchAsk[] = [];
    const login = (over: Partial<TwetchDeps>, ok: boolean) =>
      handleTwetchCall(TWETCH_LOGIN, { challenge: CHALLENGE }, ORIGIN, {
        store,
        wallet: undefined,
        bsvUsd: async () => 50,
        now: () => NOW,
        enabled: true,
        proven: false,
        mayRead: async () => 'yes',
        grantKey: PAIR,
        ask: async (a) => (asks.push(a), ok),
        ...over,
      });
    expect(await login({ grantKey: PAIR }, false)).toMatchObject({ error: { code: USER_DENIED_CODE } });
    expect(asks).toHaveLength(1);
    // Approved once: that pairing isn't asked again, another one is, and the site itself is unchanged.
    expect(await login({ grantKey: PAIR }, true)).toHaveProperty('result');
    expect(await login({ grantKey: PAIR }, false)).toHaveProperty('result');
    expect(await login({ grantKey: OTHER_PAIR }, false)).toHaveProperty('error');
    expect(await login({ proven: true, grantKey: ORIGIN }, false)).toHaveProperty('result');
    // Disconnecting the pairing removes exactly its own approval.
    expect(state.link?.loginSites?.filter((o) => !sameSite(o, PAIR))).toEqual([ORIGIN]);
  });

  test('a post built for the site is not registered through a pairing that names it', () => {
    forgetBuilt();
    rememberBuilt(ORIGIN, { txHex: 'aa', text: 'hi', reply: false, fee: 1 }, NOW);
    const params = {
      method: 'POST',
      path: '/v1/posts',
      userId: '19',
      ts: NOW,
      body: JSON.stringify({ userId: 19, content: 'hi', txHex: 'aa' }),
    };
    expect(typeof validateSignRequest(params, ORIGIN, '19', NOW)).toBe('object');
    expect(typeof validateSignRequest(params, PAIR, '19', NOW)).toBe('string');
    forgetBuilt();
  });

  test('pair/sessions.ts passes the pairing key', () => {
    const src = readFileSync(new URL('../pair/sessions.ts', import.meta.url), 'utf8');
    const call = src.slice(src.indexOf('await handleTwetchCall('), src.indexOf('await handlePairLoginCall('));
    expect(call).toContain('grantKey: keyOf(l.stored)');
  });
});

describe('with USB security on', () => {
  const link = () => {
    const key = PrivateKey.fromRandom();
    return fakeStore(key, linkFor(key, { loginSites: [ORIGIN] }));
  };
  const challenge = { challenge: CHALLENGE };

  test('a remembered sign-in still needs the key there; without it nothing is signed', async () => {
    let checks = 0;
    const ok = depsFor({ store: link().store, present: async () => void checks++ });
    expect(await handleTwetchCall(TWETCH_LOGIN, challenge, ORIGIN, ok.deps)).toHaveProperty('result.signature');
    expect([checks, ok.asks.length]).toEqual([1, 0]);
    const gone = depsFor({ store: link().store, present: () => Promise.reject(new Error('no key')) });
    expect(await handleTwetchCall(TWETCH_LOGIN, challenge, ORIGIN, gone.deps)).toEqual({
      error: { code: 'ERROR', message: expect.stringContaining('no key') },
    });
  });
});

describe('the whole post on the sheet, and sheets that are taken down', () => {
  const setUp = (over: Partial<TwetchDeps> = {}) => {
    const key = PrivateKey.fromRandom();
    const { store, state } = fakeStore(key, linkFor(key));
    const { wallet, calls } = fakeWallet();
    return { ...depsFor({ store, wallet, ...over }), calls, state };
  };
  test('a long post is shown whole, with its length and its files', async () => {
    const { deps, asks } = setUp();
    const text = `${'a'.repeat(5000)} the end`;
    await handleTwetchCall(TWETCH_POST, { text, files: [`b://${'cd'.repeat(32)}`] }, ORIGIN, deps);
    expect(asks[0]).toMatchObject({
      preview: text,
      notes: ['5,008 characters. Scroll to read all of it.', 'With 1 file: cdcdcd…cdcd'],
    });
  });
  test('one post at a time for a site, three in all; the next can come once it is answered', async () => {
    const answers: ((ok: boolean) => void)[] = [];
    const ask = () => new Promise<boolean>((r) => void answers.push(r));
    const { deps, calls } = setUp({ ask });
    const from = (site: string) => handleTwetchCall(TWETCH_POST, { text: 'gm' }, site, { ...deps, grantKey: site });
    const waiting = ['https://a.test', 'https://b.test', 'https://c.test'].map(from);
    while (answers.length < 3) await new Promise((r) => setTimeout(r, 5));
    for (const site of ['https://a.test', 'https://d.test'])
      expect(await from(site)).toMatchObject({ error: { code: 'BUSY' } });
    expect(calls.create).toHaveLength(3);
    answers.forEach((r) => r(false));
    await Promise.all(waiting);
    expect(calls.abort).toHaveLength(3);
    const again = from('https://a.test');
    while (answers.length < 4) await new Promise((r) => setTimeout(r, 5));
    answers[3](true);
    expect(await again).toMatchObject({ result: { txid: expect.any(String) } });
  });
  test('a yes given after the site was disconnected or the wallet locked does nothing', async () => {
    for (const after of ['not-connected', 'locked'] as const)
      for (const [action, params] of [
        [TWETCH_POST, { text: 'gm' }],
        [TWETCH_LOGIN, { challenge: CHALLENGE }],
      ] as const) {
        let now: 'yes' | typeof after = 'yes';
        const ask = async () => ((now = after), true);
        const { deps, calls, state } = setUp({ ask, mayRead: async () => now });
        expect(await handleTwetchCall(action, params, ORIGIN, deps)).toMatchObject({
          error: { code: USER_DENIED_CODE },
        });
        expect(calls.abort).toHaveLength(calls.create.length);
        expect(state.sites).toEqual([]);
      }
  });
  test('dropping a pairing takes down its own sheets only; no key takes down all', async () => {
    const ask = { kind: 'login', host: 'a.test', handle: '@a', proven: false } as const;
    const [one, two, three] = [askTwetch(ask, 'k1'), askTwetch(ask, 'k2'), askTwetch(ask, 'k2')];
    dropTwetchAsks('k1');
    expect(await one).toBe(false);
    expect(currentTwetchAsk()).not.toBeNull();
    dropTwetchAsks();
    expect(await Promise.all([two, three])).toEqual([false, false]);
    expect(currentTwetchAsk()).toBeNull();
  });
});
