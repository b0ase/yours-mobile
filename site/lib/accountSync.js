// Account syncing (docs/ACCOUNT-SYNC.md): keeps, per main identity key, the latest sealed copy of the user's accounts.
// The server only ever has ciphertext: the wallet seals it with a key derived from the main account's private key.
//
//   POST /api/account-sync { op, identityKey, timestamp, nonce, payload, signature }
//     get    payload {}                 → { version, bundle | null, deleted }
//     put    payload { expect, bundle } → { version } | 409 { error: 'conflict', version }
//     delete payload {}                 → { deleted: true, version }
//
// Every request, reads included, is signed by the identity key (BRC-43 [2,'bwallet account sync'], keyID 'request 1',
// counterparty 'anyone') over the method, THIS server's origin and path, the op, the key, a timestamp, a one-time
// nonce and the SHA-256 of `payload`. Never log a request or a response: only an error name.
//
// Env (Vercel only): ACCOUNT_SYNC_ENABLED=1 (anything else: 503), ACCOUNT_SYNC_ORIGIN (default
// https://pay.bwallet.space, the origin wallets sign for), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
'use strict';
const crypto = require('crypto');
const { ProtoWallet, Utils } = require('@bsv/sdk');

const PROTOCOL = [2, 'bwallet account sync'];
const KEY_ID = 'request 1';
const PATH = '/api/account-sync';
const DEFAULT_ORIGIN = 'https://pay.bwallet.space';
const WINDOW_MS = 5 * 60_000;
/** A used nonce is remembered until its timestamp can't be accepted any more (up to a window ahead, then a window). */
const NONCE_KEEP_MS = 2 * WINDOW_MS + 60_000;
/** Signed requests one key may make while its nonces are remembered (11 minutes). */
const MAX_PER_KEY = 60;
const MAX_BUNDLE = 262_144;
const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;
const SIG_RE = /^[0-9a-f]{16,200}$/;
const OPS = ['get', 'put', 'delete'];

const originOf = (env) => String(env.ACCOUNT_SYNC_ORIGIN || DEFAULT_ORIGIN).replace(/\/$/, '');

/** The exact text the wallet signs (src/mobile/accountSync/protocol.ts requestMessage). */
const requestMessage = ({ origin, op, identityKey, timestamp, nonce, payloadHash }) =>
  ['bwallet-account-sync', 'v1', 'POST', origin, PATH, op, identityKey, String(timestamp), nonce, payloadHash].join(
    '|',
  );

/** Null when the request is well-formed, in time and signed by its key for this server; otherwise the error. */
async function verifyRequest(b, origin, now) {
  if (!OPS.includes(b.op)) return 'bad-request';
  if (typeof b.identityKey !== 'string' || !PUBKEY_RE.test(b.identityKey)) return 'bad-key';
  if (typeof b.nonce !== 'string' || !NONCE_RE.test(b.nonce)) return 'bad-nonce';
  if (typeof b.payload !== 'string' || typeof b.signature !== 'string' || !SIG_RE.test(b.signature))
    return 'bad-request';
  if (!Number.isSafeInteger(b.timestamp) || Math.abs(now - b.timestamp) > WINDOW_MS) return 'clock';
  const message = requestMessage({
    origin,
    op: b.op,
    identityKey: b.identityKey,
    timestamp: b.timestamp,
    nonce: b.nonce,
    payloadHash: crypto.createHash('sha256').update(b.payload, 'utf8').digest('hex'),
  });
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(message, 'utf8'),
      signature: Utils.toArray(b.signature, 'hex'),
      protocolID: PROTOCOL,
      keyID: KEY_ID,
      counterparty: b.identityKey,
    });
    return valid ? null : 'bad-signature';
  } catch {
    return 'bad-signature';
  }
}

/**
 * makeAccountSync({ store, env, now }) → handle(body) → [status, json].
 * store: use(key, nonce, expiresAtMs, max) → 'ok' | 'replay' | 'rate'; get(key) → { version, bundle } | null;
 *        put(key, expect, bundle) → { saved, version }; remove(key) → version (0 when there was never a copy).
 */
function makeAccountSync({ store, env = process.env, now = () => Date.now() }) {
  const origin = originOf(env);
  return async function handle(body) {
    if (env.ACCOUNT_SYNC_ENABLED !== '1' || !store) return [503, { error: 'not-available' }];
    const b = body && typeof body === 'object' ? body : {};
    // Size first: nothing is hashed or checked for an oversize body.
    if (typeof b.payload === 'string' && b.payload.length > MAX_BUNDLE + 65_536) return [413, { error: 'too-big' }];
    const t = now();
    const bad = await verifyRequest(b, origin, t);
    if (bad === 'bad-request') return [400, { error: bad }];
    if (bad) return [401, { error: bad }];
    let p;
    try {
      p = JSON.parse(b.payload);
    } catch {
      p = null;
    }
    if (!p || typeof p !== 'object') return [400, { error: 'bad-request' }];
    if (b.op === 'put') {
      if (!Number.isSafeInteger(p.expect) || p.expect < 0) return [400, { error: 'bad-request' }];
      if (typeof p.bundle !== 'string' || !p.bundle) return [400, { error: 'bad-request' }];
      if (Buffer.byteLength(p.bundle, 'utf8') > MAX_BUNDLE) return [413, { error: 'too-big' }];
    }
    const used = await store.use(b.identityKey, b.nonce, t + NONCE_KEEP_MS, MAX_PER_KEY);
    if (used === 'rate') return [429, { error: 'rate-limited' }];
    if (used !== 'ok') return [401, { error: 'replay' }];

    if (b.op === 'get') {
      const row = await store.get(b.identityKey);
      return [
        200,
        row
          ? { version: row.version, bundle: row.bundle, deleted: row.bundle === null }
          : { version: 0, bundle: null, deleted: false },
      ];
    }
    if (b.op === 'put') {
      const r = await store.put(b.identityKey, p.expect, p.bundle);
      return r.saved ? [200, { version: r.version }] : [409, { error: 'conflict', version: r.version }];
    }
    return [200, { deleted: true, version: await store.remove(b.identityKey) }];
  };
}

/** Supabase (PostgREST) store: migrations/20261224_account_sync.sql. Errors carry a status only, never the row. */
function supabaseAccountSyncStore(env = process.env, f = fetch) {
  const url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const req = async (path, init = {}) => {
    const r = await f(`${url}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`supabase ${r.status}`);
    return r.json();
  };
  const rpc = (name, args) => req(`rpc/${name}`, { method: 'POST', body: JSON.stringify(args) });
  return {
    use: (k, nonce, expiresAt, max) =>
      rpc('bwallet_account_sync_use', {
        p_key: k,
        p_nonce: nonce,
        p_expires: new Date(expiresAt).toISOString(),
        p_max: max,
      }),
    get: async (k) => {
      const row = (
        await req(`bwallet_account_sync?identity_key=eq.${encodeURIComponent(k)}&select=version,bundle&limit=1`)
      )?.[0];
      return row ? { version: Number(row.version), bundle: row.bundle ?? null } : null;
    },
    put: async (k, expect, bundle) => {
      const row = (await rpc('bwallet_account_sync_put', { p_key: k, p_expect: expect, p_bundle: bundle }))?.[0];
      if (!row) throw new Error('supabase no answer');
      return { saved: row.saved === true, version: Number(row.version) };
    },
    remove: async (k) => Number(await rpc('bwallet_account_sync_delete', { p_key: k })),
  };
}

module.exports = {
  makeAccountSync,
  supabaseAccountSyncStore,
  requestMessage,
  PROTOCOL,
  KEY_ID,
  MAX_BUNDLE,
  MAX_PER_KEY,
  WINDOW_MS,
};
