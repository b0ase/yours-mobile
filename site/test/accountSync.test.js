import { describe, expect, test } from 'bun:test';
import crypto from 'crypto';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import lib from '../lib/accountSync.js';

const {
  makeAccountSync,
  supabaseAccountSyncStore,
  requestMessage,
  PROTOCOL,
  KEY_ID,
  MAX_BUNDLE,
  MAX_PER_KEY,
  WINDOW_MS,
} = lib;
const ORIGIN = 'https://sync.test';
const ENV = { ACCOUNT_SYNC_ENABLED: '1', ACCOUNT_SYNC_ORIGIN: ORIGIN };

/** The migration's rules in memory, counting every touch. */
const memStore = (now) => {
  const rows = new Map();
  const nonces = new Map();
  const s = {
    rows,
    touched: 0,
    use: async (k, n, exp, max) => {
      s.touched++;
      for (const [id, until] of nonces) if (until < now()) nonces.delete(id);
      if (nonces.has(`${k}|${n}`)) return 'replay';
      if ([...nonces.keys()].filter((x) => x.startsWith(k)).length >= max) return 'rate';
      nonces.set(`${k}|${n}`, exp);
      return 'ok';
    },
    get: async (k) => rows.get(k) ?? null,
    put: async (k, expect_, bundle) => {
      const v = rows.get(k)?.version ?? 0;
      if (v !== expect_) return { saved: false, version: v };
      rows.set(k, { version: v + 1, bundle });
      return { saved: true, version: v + 1 };
    },
    remove: async (k) => {
      const r = rows.get(k);
      if (r?.bundle) rows.set(k, { version: r.version + 1, bundle: null });
      return rows.get(k)?.version ?? 0;
    },
  };
  return s;
};

const user = () => {
  const priv = PrivateKey.fromRandom();
  const identityKey = priv.toPublicKey().toString();
  const sign = async (op, payload = {}, t = 0, over = {}) => {
    const text = JSON.stringify(payload);
    const nonce = crypto.randomBytes(16).toString('hex');
    const { signature } = await new ProtoWallet(priv).createSignature({
      data: Utils.toArray(
        requestMessage({
          origin: over.origin ?? ORIGIN,
          op,
          identityKey,
          timestamp: t,
          nonce,
          payloadHash: crypto.createHash('sha256').update(text).digest('hex'),
        }),
        'utf8',
      ),
      protocolID: over.protocol ?? PROTOCOL,
      keyID: KEY_ID,
      counterparty: 'anyone',
    });
    return { op, identityKey, timestamp: t, nonce, payload: text, signature: Utils.toHex(signature) };
  };
  return { identityKey, sign };
};

const setup = (env = ENV) => {
  const clock = { t: 1_900_000_000_000 };
  const store = memStore(() => clock.t);
  return { clock, store, handle: makeAccountSync({ store, env, now: () => clock.t }), u: user() };
};

describe('account sync server', () => {
  test('save, read, save again, delete; numbers only go up', async () => {
    const { clock, handle, u } = setup();
    const go = async (op, p) => handle(await u.sign(op, p, clock.t));
    expect(await go('get')).toEqual([200, { version: 0, bundle: null, deleted: false }]);
    expect(await go('delete')).toEqual([200, { deleted: true, version: 0 }]);
    expect(await go('put', { expect: 0, bundle: 'one' })).toEqual([200, { version: 1 }]);
    expect(await go('get')).toEqual([200, { version: 1, bundle: 'one', deleted: false }]);
    expect(await go('put', { expect: 1, bundle: 'two' })).toEqual([200, { version: 2 }]);
    expect(await go('delete')).toEqual([200, { deleted: true, version: 3 }]);
    expect(await go('get')).toEqual([200, { version: 3, bundle: null, deleted: true }]);
    expect(await go('put', { expect: 0, bundle: 'again' })).toEqual([409, { error: 'conflict', version: 3 }]);
    expect(await go('put', { expect: 3, bundle: 'again' })).toEqual([200, { version: 4 }]);
  });

  test('a save based on an old number changes nothing', async () => {
    const { clock, store, handle, u } = setup();
    await handle(await u.sign('put', { expect: 0, bundle: 'phone' }, clock.t));
    expect(await handle(await u.sign('put', { expect: 0, bundle: 'laptop' }, clock.t))).toEqual([
      409,
      { error: 'conflict', version: 1 },
    ]);
    expect(store.rows.get(u.identityKey).bundle).toBe('phone');
  });

  test('one user can neither read nor write another', async () => {
    const { clock, store, handle, u } = setup();
    await handle(await u.sign('put', { expect: 0, bundle: 'mine' }, clock.t));
    const other = user();
    expect(await handle(await other.sign('get', {}, clock.t))).toEqual([
      200,
      { version: 0, bundle: null, deleted: false },
    ]);
    // Their signature under this key.
    const forged = { ...(await other.sign('get', {}, clock.t)), identityKey: u.identityKey };
    expect(await handle(forged)).toEqual([401, { error: 'bad-signature' }]);
    expect(store.rows.size).toBe(1);
  });

  test('anything changed after signing is refused before the store is touched', async () => {
    const { clock, store, handle, u } = setup();
    const r = await u.sign('put', { expect: 0, bundle: 'x' }, clock.t);
    const changes = [
      { op: 'delete' },
      { op: 'get' },
      { payload: JSON.stringify({ expect: 0, bundle: 'y' }) },
      { timestamp: clock.t + 1 },
      { nonce: '0'.repeat(32) },
    ];
    for (const c of changes) expect(await handle({ ...r, ...c })).toEqual([401, { error: 'bad-signature' }]);
    // Signed for another server, or under another of the wallet's protocols.
    expect((await handle(await u.sign('get', {}, clock.t, { origin: 'https://evil.test' })))[0]).toBe(401);
    expect((await handle(await u.sign('get', {}, clock.t, { protocol: [2, 'bwallet paymail'] })))[0]).toBe(401);
    expect(store.touched).toBe(0);
  });

  test('a request works once, reads included, for as long as its time is accepted', async () => {
    const { clock, handle, u } = setup();
    // Stamped as far ahead as is accepted, so it stays in time the longest.
    const r = await u.sign('get', {}, clock.t + WINDOW_MS);
    expect((await handle(r))[0]).toBe(200);
    expect(await handle(r)).toEqual([401, { error: 'replay' }]);
    clock.t += 2 * WINDOW_MS;
    expect(await handle(r)).toEqual([401, { error: 'replay' }]);
    clock.t += 1;
    expect(await handle(r)).toEqual([401, { error: 'clock' }]);
  });

  test('stale, future and nonsense timestamps', async () => {
    const { clock, handle, u } = setup();
    for (const t of [clock.t - WINDOW_MS - 1, clock.t + WINDOW_MS + 1])
      expect(await handle(await u.sign('get', {}, t))).toEqual([401, { error: 'clock' }]);
    const r = await u.sign('get', {}, clock.t);
    for (const timestamp of [String(clock.t), NaN, null, undefined])
      expect((await handle({ ...r, timestamp }))[0]).toBe(401);
  });

  test('size limits: the copy, and the request before any signature check', async () => {
    const { clock, store, handle, u } = setup();
    const big = 'x'.repeat(MAX_BUNDLE);
    expect((await handle(await u.sign('put', { expect: 0, bundle: `${big}x` }, clock.t)))[0]).toBe(413);
    expect((await handle({ payload: 'x'.repeat(MAX_BUNDLE + 70_000) }))[0]).toBe(413);
    expect(store.rows.size).toBe(0);
    expect((await handle(await u.sign('put', { expect: 0, bundle: big }, clock.t)))[0]).toBe(200);
  });

  test('per-key limit, which lets go as time passes', async () => {
    const { clock, store, handle, u } = setup();
    // The first request is a real one; the rest up to the last allowed go straight into the store as copies of it (its
    // key and expiry), as signing and checking all of them is most of a second's work.
    let used;
    const claim = store.use;
    store.use = (...a) => ((used = a), claim(...a));
    expect((await handle(await u.sign('get', {}, clock.t)))[0]).toBe(200);
    const [key, , until, max] = used;
    expect(max).toBe(MAX_PER_KEY);
    for (let i = 0; i < MAX_PER_KEY - 2; i++) expect(await claim(key, `copy-${i}`, until, max)).toBe('ok');
    expect((await handle(await u.sign('get', {}, clock.t)))[0]).toBe(200);
    expect((await handle(await u.sign('get', {}, clock.t)))[0]).toBe(429);
    expect((await handle(await user().sign('get', {}, clock.t)))[0]).toBe(200);
    clock.t += 3 * WINDOW_MS;
    expect((await handle(await u.sign('get', {}, clock.t)))[0]).toBe(200);
  });

  test('malformed bodies', async () => {
    const { clock, store, handle, u } = setup();
    for (const b of [null, 'x', [], {}, { op: 'list' }]) expect([400, 401]).toContain((await handle(b))[0]);
    for (const p of [
      {},
      { expect: -1, bundle: 'x' },
      { expect: '0', bundle: 'x' },
      { expect: 0 },
      { expect: 0, bundle: '' },
      null,
    ])
      expect((await handle(await u.sign('put', p, clock.t)))[0]).toBe(400);
    expect(store.touched).toBe(0);
  });

  test('off until ACCOUNT_SYNC_ENABLED is exactly 1, or with no database', async () => {
    for (const env of [{}, { ACCOUNT_SYNC_ENABLED: 'true' }]) {
      const { clock, store, handle, u } = setup({ ...env, ACCOUNT_SYNC_ORIGIN: ORIGIN });
      expect((await handle(await u.sign('get', {}, clock.t)))[0]).toBe(503);
      expect(store.touched).toBe(0);
    }
    expect((await makeAccountSync({ store: null, env: ENV })({}))[0]).toBe(503);
    expect(supabaseAccountSyncStore({})).toBeNull();
  });
});

describe('the database store', () => {
  const key = `02${'ab'.repeat(32)}`;
  const make = (answer) => {
    const calls = [];
    const f = async (url, init = {}) => {
      calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
    };
    return {
      calls,
      s: supabaseAccountSyncStore({ SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k' }, f),
    };
  };

  test("calls the migration's functions with their argument names", async () => {
    const put = make({ body: [{ saved: true, version: 4 }] });
    expect(await put.s.put(key, 3, 'c')).toEqual({ saved: true, version: 4 });
    expect(put.calls[0]).toEqual({
      url: 'https://db.test/rest/v1/rpc/bwallet_account_sync_put',
      body: { p_key: key, p_expect: 3, p_bundle: 'c' },
    });
    const use = make({ body: 'ok' });
    expect(await use.s.use(key, 'n', 0, 60)).toBe('ok');
    expect(use.calls[0].body).toEqual({ p_key: key, p_nonce: 'n', p_expires: '1970-01-01T00:00:00.000Z', p_max: 60 });
    const del = make({ body: 7 });
    expect(await del.s.remove(key)).toBe(7);
    expect(del.calls[0].body).toEqual({ p_key: key });
    expect(await make({ body: [] }).s.get(key)).toBeNull();
    expect(await make({ body: [{ version: 2, bundle: null }] }).s.get(key)).toEqual({ version: 2, bundle: null });
  });

  test("an error carries the status only, never the database's text (it can quote the row)", async () => {
    const bad = make({ status: 400, body: { details: 'Failing row contains (secret-row)' } });
    const e = await bad.s.put(key, 0, 'secret-row').catch((x) => x);
    expect(String(e)).toBe('Error: supabase 400');
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain('Failing');
  });
});
