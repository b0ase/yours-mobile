// "Continue with X": the X front door to a passkey bWalletX (docs/CONTINUE-WITH-X.md).
//
// The bWalletX identity key is the account. X is only a LINKED proof, witnessed by this server: never an X-only
// account, never a magic link (docs IDENTITY-KEY-ROOT-DESIGN-20261123, §2 and §4).
//
//   GET  /x?client=&return=[&nonce=][&pair=]  start: check the client + return URL, seal the flow into an HttpOnly
//                                             cookie on auth.bwalletx.com, send the browser to X (OAuth 2.0 + PKCE)
//   GET  /x/callback?code&state               X sends the browser back: state must match the cookie's flow, the code
//                                             is exchanged server-side, users/me read, the token dropped (revoked).
//                                             The cookie now carries the WITNESSED X account; the browser goes on
//                                             to the web wallet (web.bwalletx.com/m/settings?bwxx=1)
//   GET  /x/pending                           the web wallet (same site, credentials: 'include') reads what to sign
//   POST /x/link                              the wallet's signed link statement; returns a signed attestation and
//                                             the site's return URL with it in the fragment
//   POST /x/verify                            anyone: is this attestation ours, and is the link still current?
//   GET  /.well-known/bwalletx-attest.json    the attestation public key
//
// Nothing here stores X tokens. The link row keeps identity key, X id, @username, the signed statement and times.
// On chain anchoring (salted hash only, never the X id in clear) is a follow-up: see the doc.
//
// Env (Vercel, the `bwallet` project that serves auth.bwalletx.com; never in git):
//   BWALLETX_X_FRONT_DOOR=1     the switch. Off (unset) → /x answers "not switched on yet".
//   X_OAUTH_CLIENT_ID, X_OAUTH_CLIENT_SECRET   the "bWalletX" X app (OAuth 2.0, confidential web app),
//                               callback https://auth.bwalletx.com/x/callback
//   AUTH_ATTEST_PRIVATE_KEY_WIF the attestation signing key (secp256k1 WIF)
//   SOCIAL_SEAL_KEY             already set for /api/social; a separate key is derived from it for these cookies
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   tables in site/migrations-proposed/20261202_x_links.sql
'use strict';
const crypto = require('crypto');
const { ProtoWallet, PrivateKey, PublicKey, Signature, Utils } = require('@bsv/sdk');
const { CLIENTS } = require('./authClients');

const X_LINK_PROTOCOL = [2, 'bwalletx x link'];
const X_LINK_KEY_ID = '1';
const FLOW_TTL_MS = 10 * 60_000;
const SIG_WINDOW_MS = 5 * 60_000;
const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;
const X_ID_RE = /^[0-9]{1,20}$/;
const X_USERNAME_RE = /^[A-Za-z0-9_]{1,15}$/;
const FLOW_RE = /^[A-Za-z0-9_-]{22}$/;
const NONCE_RE = /^[A-Za-z0-9._~-]{8,128}$/;
const RETURN_MAX = 1024;
const PAIR_MAX = 1200;
const COOKIE = 'bwx_x';
const DEFAULT_ISSUER = 'https://auth.bwalletx.com';
/** Where the browser goes after X: the web wallet unlocks (or makes) the passkey wallet and signs the link. */
const WALLET_LANDING = 'https://web.bwalletx.com/m/settings?bwxx=1';
/** Web wallet origins allowed to read /x/pending and post /x/link with the cookie (same site as auth.bwalletx.com). */
const WALLET_ORIGINS = ['https://web.bwalletx.com', 'https://beta.bwalletx.com', 'https://desktop.bwalletx.com'];
const LIMITS = {
  /** Links from identity keys never seen before (≈ new wallets), per IP per hour. */
  newWalletsPerIpHour: 5,
  /** Key changes per X account per day (its first link, and every move to another key). */
  keyChangesPerXDay: 3,
  /** Flows started per IP per hour (in memory, per instance). */
  startsPerIpHour: 30,
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const randId = () => b64url(crypto.randomBytes(16)); // 22 chars

// ─── pure parts ─────────────────────────────────────────────

/** PKCE S256 pair for X: verifier 43 chars, challenge = BASE64URL(SHA256(verifier)). */
function pkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  return { verifier, challenge: b64url(sha256(verifier)) };
}

/** The origins a client may return to: `origins` if it lists them, else the origins of its OAuth redirect URIs. */
function clientOrigins(client) {
  if (!client) return [];
  const list = Array.isArray(client.origins)
    ? client.origins
    : (client.redirectUris || []).map((u) => new URL(u).origin);
  return [...new Set(list)];
}

const isLocalHost = (h) => h === 'localhost' || h === '127.0.0.1';

/**
 * `ret` if it may be a return for `clientId`, else null. https (http only on localhost for local-dev), no userinfo,
 * no explicit port except on localhost, and its origin EXACTLY one the client registered. Any fragment is dropped
 * (ours goes there).
 */
function validReturn(ret, clientId, clients = CLIENTS) {
  if (typeof ret !== 'string' || !ret || ret.length > RETURN_MAX) return null;
  const client = Object.hasOwn(clients, String(clientId)) ? clients[clientId] : null;
  if (!client) return null;
  let u;
  try {
    u = new URL(ret);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const local = isLocalHost(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null;
  if (u.port && !local) return null;
  if (!clientOrigins(client).includes(u.origin)) return null;
  u.hash = '';
  return u.toString();
}

/**
 * The site's own connector pairing parameters (what it would put after web.bwalletx.com/m/settings?bwxpair=1&), so
 * the web wallet can pair with the site straight after the link. Only a size and origin check here: the wallet
 * parses and checks the whole link again (src/pair/protocol.ts parsePairUrl). `o` must be the return's origin.
 */
function validPair(pair, returnUrl) {
  if (pair == null || pair === '') return '';
  if (typeof pair !== 'string' || pair.length > PAIR_MAX) return null;
  const q = new URLSearchParams(pair.replace(/^[?&]/, ''));
  q.delete('bwxpair');
  try {
    if (new URL(q.get('o') || '').origin !== new URL(returnUrl).origin) return null;
  } catch {
    return null;
  }
  return q.toString();
}

/**
 * The exact text the wallet signs (BRC-100 createSignature, protocol [2, 'bwalletx x link'], key id '1', counterparty
 * 'anyone'). `flow` is this server's one-time id for the X login it witnessed, so a signature can't be replayed into
 * another login. `replaces` is the identity key the X account moves away from, or 'none'.
 * Kept in lockstep with src/mobile/auth/xLink.ts xLinkStatement.
 */
function xLinkStatement({ identityKey, xId, xUsername, timestamp, flow, replaces }) {
  return [
    'bWalletX X link v1',
    `My key ${identityKey} is linked to X user ${xId} (@${xUsername}) at ${new Date(Number(timestamp)).toISOString()}.`,
    `Flow: ${flow}`,
    `Replaces: ${replaces || 'none'}`,
  ].join('\n');
}

/** Verify the wallet's signature over xLinkStatement. Returns an error string or null. */
async function verifyXLinkSignature({ identityKey, signature, ...fields }, now = Date.now()) {
  if (!PUBKEY_RE.test(String(identityKey || ''))) return 'Invalid identity key';
  const ts = Number(fields.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > SIG_WINDOW_MS) return 'Signature expired; check your clock';
  if (!/^[0-9a-f]{16,200}$/i.test(String(signature || ''))) return 'Missing signature';
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(xLinkStatement({ identityKey, ...fields, timestamp: ts }), 'utf8'),
      signature: Utils.toArray(String(signature), 'hex'),
      protocolID: X_LINK_PROTOCOL,
      keyID: X_LINK_KEY_ID,
      counterparty: identityKey,
    });
    return valid ? null : 'Bad signature';
  } catch {
    return 'Bad signature';
  }
}

// ─── attestations ───────────────────────────────────────────

/** The attestation key from env, or null. Never a default: no key, no attestations. */
function loadAttestKey(env = process.env) {
  const wif = String(env.AUTH_ATTEST_PRIVATE_KEY_WIF || '').trim();
  if (!wif) return null;
  const priv = PrivateKey.fromWif(wif);
  return { priv, publicKey: priv.toPublicKey().toString() };
}

/**
 * The exact text the attestation signature covers (UTF-8, ECDSA secp256k1 over SHA-256, DER hex).
 * Field order is fixed; every field is a plain string.
 */
function attestationText(a) {
  return [
    'bwalletx attestation v1',
    `type=${a.type}`,
    `identityKey=${a.identityKey}`,
    `x.id=${a.x.id}`,
    `x.username=${a.x.username}`,
    `aud=${a.aud}`,
    `nonce=${a.nonce}`,
    `issuedAt=${a.issuedAt}`,
    `signedBy=${a.signedBy}`,
  ].join('\n');
}

function signAttestation(key, { identityKey, x, aud, nonce = '', issuedAt }) {
  const a = {
    v: 1,
    type: 'x-link',
    identityKey,
    x: { id: String(x.id), username: String(x.username) },
    aud: String(aud),
    nonce: String(nonce || ''),
    issuedAt,
    signedBy: key.publicKey,
  };
  a.sig = Utils.toHex(key.priv.sign(Utils.toArray(attestationText(a), 'utf8')).toDER());
  return a;
}

/**
 * Check an attestation's shape and signature. `keys` = the public keys we accept (the well-known file).
 * Returns an error string or null. Says nothing about freshness or nonce: the caller checks those.
 */
function verifyAttestation(a, keys) {
  if (!a || typeof a !== 'object') return 'not an attestation';
  if (a.v !== 1 || a.type !== 'x-link') return 'unknown version or type';
  if (!PUBKEY_RE.test(String(a.identityKey))) return 'bad identityKey';
  if (!a.x || !X_ID_RE.test(String(a.x.id)) || !X_USERNAME_RE.test(String(a.x.username))) return 'bad x';
  if (typeof a.aud !== 'string' || typeof a.nonce !== 'string' || typeof a.issuedAt !== 'string') return 'bad fields';
  if (!Number.isFinite(Date.parse(a.issuedAt))) return 'bad issuedAt';
  if (!keys.includes(String(a.signedBy))) return 'not signed by a bWalletX attestation key';
  if (!/^30[0-9a-f]{10,150}$/i.test(String(a.sig || ''))) return 'bad sig';
  try {
    const ok = PublicKey.fromString(a.signedBy).verify(
      Utils.toArray(attestationText(a), 'utf8'),
      Signature.fromDER(Utils.toArray(a.sig, 'hex')),
    );
    return ok ? null : 'bad signature';
  } catch {
    return 'bad signature';
  }
}

/** Attestation ↔ fragment value: base64url(JSON). */
const encodeAttestation = (a) => b64url(JSON.stringify(a));
function decodeAttestation(s) {
  if (s && typeof s === 'object') return s;
  try {
    return JSON.parse(Buffer.from(String(s || ''), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** `ret` with `params` as its fragment (never a query string: fragments don't reach servers or Referer). */
function withFragment(ret, params) {
  const u = new URL(ret);
  u.hash = new URLSearchParams(params).toString();
  return u.toString();
}

// ─── sealed cookie ──────────────────────────────────────────

/** A key for these cookies only, derived from SOCIAL_SEAL_KEY (so a social ticket never opens as a flow). */
function flowKey(env) {
  const k = String(env.SOCIAL_SEAL_KEY || '');
  if (!/^[0-9a-f]{64}$/i.test(k)) return null;
  return crypto.createHmac('sha256', Buffer.from(k, 'hex')).update('bwalletx x front door v1').digest();
}
function seal(obj, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}
function unseal(raw, key) {
  try {
    const b = Buffer.from(String(raw || ''), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    return null;
  }
}
const readCookie = (header, name) =>
  new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]{1,4000})`).exec(String(header || ''))?.[1] ?? null;
const setCookie = (value, maxAgeS) => `${COOKIE}=${value}; Path=/x; Max-Age=${maxAgeS}; HttpOnly; Secure; SameSite=Lax`;

// ─── stores ─────────────────────────────────────────────────

/**
 * In-memory store (tests, local dev). Same contract as supabaseXStore.
 *   getLink(xId)                 → current link row or null
 *   keyKnown(identityKey)        → true if this key has ever linked (any X account)
 *   putLink(row, prevKey)        → true when written: insert when prevKey is null, else only while the row still
 *                                  points at prevKey (a concurrent relink loses)
 *   addEvent(ev)                 → true; false when ev.flow was already used (one link per witnessed X login)
 *   countNewWallets(ipHash, since)  events from never-seen keys on that IP since `since`
 *   countKeyChanges(xId, since)     events that pointed that X account at a different key since `since`
 */
function memoryXStore() {
  const links = new Map();
  const events = [];
  return {
    links,
    events,
    getLink: async (xId) => (links.has(xId) ? { ...links.get(xId) } : null),
    keyKnown: async (k) => events.some((e) => e.identity_key === k),
    putLink: async (row, prevKey) => {
      const cur = links.get(row.x_id);
      if (prevKey == null ? !!cur : !cur || cur.identity_key !== prevKey) return false;
      links.set(row.x_id, { ...row });
      return true;
    },
    addEvent: async (ev) => {
      if (events.some((e) => e.flow === ev.flow)) return false;
      events.push({ ...ev });
      return true;
    },
    countNewWallets: async (ipHash, since) =>
      events.filter((e) => e.new_key && e.ip_hash === ipHash && Date.parse(e.created_at) >= since).length,
    countKeyChanges: async (xId, since) =>
      events.filter((e) => e.changed && e.x_id === xId && Date.parse(e.created_at) >= since).length,
  };
}

/** PostgREST on the Hetzner Supabase. Tables: site/migrations-proposed/20261202_x_links.sql (not run yet). */
function supabaseXStore(env = process.env, f = fetch) {
  const url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const q = encodeURIComponent;
  const req = async (path, init = {}) => {
    const r = await f(`${url}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
        ...(init.headers || {}),
      },
    });
    if (r.status === 409) return { conflict: true };
    if (!r.ok) throw new Error(`supabase ${r.status}`);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  };
  const L = 'bwallet_x_links';
  const E = 'bwallet_x_link_events';
  return {
    getLink: async (xId) => (await req(`${L}?x_id=eq.${q(xId)}&limit=1`))?.[0] ?? null,
    keyKnown: async (k) => ((await req(`${E}?identity_key=eq.${q(k)}&select=flow&limit=1`)) || []).length > 0,
    putLink: async (row, prevKey) => {
      if (prevKey == null) {
        const r = await req(L, { method: 'POST', body: JSON.stringify(row) });
        return !r?.conflict;
      }
      const r = await req(`${L}?x_id=eq.${q(row.x_id)}&identity_key=eq.${q(prevKey)}`, {
        method: 'PATCH',
        body: JSON.stringify(row),
      });
      return Array.isArray(r) && r.length === 1;
    },
    addEvent: async (ev) => !(await req(E, { method: 'POST', body: JSON.stringify(ev) }))?.conflict,
    countNewWallets: async (ipHash, since) =>
      (
        (await req(
          `${E}?ip_hash=eq.${q(ipHash)}&new_key=is.true&created_at=gte.${q(new Date(since).toISOString())}&select=flow&limit=100`,
        )) || []
      ).length,
    countKeyChanges: async (xId, since) =>
      (
        (await req(
          `${E}?x_id=eq.${q(xId)}&changed=is.true&created_at=gte.${q(new Date(since).toISOString())}&select=flow&limit=100`,
        )) || []
      ).length,
  };
}

// ─── X API ──────────────────────────────────────────────────

/** Code → token → users/me → revoke. Returns { id, username }. The token never leaves this function. */
async function xAccountFromCode({ code, verifier, redirectUri, env, f }) {
  const basic = 'Basic ' + Buffer.from(`${env.X_OAUTH_CLIENT_ID}:${env.X_OAUTH_CLIENT_SECRET}`).toString('base64');
  const tok = await f('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basic },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(8000),
  }).then((r) => r.json());
  if (!tok || typeof tok.access_token !== 'string') throw new Error('X token exchange failed');
  try {
    const me = await f('https://api.x.com/2/users/me', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
      signal: AbortSignal.timeout(8000),
    }).then((r) => r.json());
    const id = String(me?.data?.id ?? '');
    const username = String(me?.data?.username ?? '');
    if (!X_ID_RE.test(id) || !X_USERNAME_RE.test(username)) throw new Error('Could not read the X account');
    return { id, username };
  } finally {
    // Best effort: we only needed the token for one read.
    await f('https://api.x.com/2/oauth2/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basic },
      body: new URLSearchParams({ token: tok.access_token, token_type_hint: 'access_token' }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  }
}

// ─── handlers ───────────────────────────────────────────────

const enabled = (env) => env.BWALLETX_X_FRONT_DOOR === '1';

/**
 * makeXFront({ store, env, clients, now, fetch, errorPage }) → handlers returning
 *   { status, json?, html?, headers?, redirect? }   (the same shape as lib/auth.js)
 */
function makeXFront({
  store,
  env = process.env,
  clients = CLIENTS,
  now = () => Date.now(),
  fetch: f = fetch,
  errorPage = (m) => `<!doctype html><title>Continue with X</title><p>${String(m).replace(/[<>&"']/g, '')}</p>`,
  attestKey = loadAttestKey(env),
} = {}) {
  const issuer = String(env.BWALLETX_AUTH_ISSUER || DEFAULT_ISSUER).replace(/\/$/, '');
  const redirectUri = `${issuer}/x/callback`;
  const key = flowKey(env);
  const ipHash = (ip) => (key ? crypto.createHmac('sha256', key).update(`ip|${ip}`).digest('hex').slice(0, 32) : '');
  const starts = new Map();
  const tooManyStarts = (ip) => {
    const t = now();
    const list = (starts.get(ip) || []).filter((x) => t - x < 3600_000);
    list.push(t);
    starts.set(ip, list);
    if (starts.size > 5000) starts.clear();
    return list.length > LIMITS.startsPerIpHour;
  };
  const page = (status, msg) => ({ status, html: errorPage(msg) });
  const back = (ret, error) => ({
    status: 302,
    redirect: withFragment(ret, { bwx_x_error: error }),
    headers: { 'Set-Cookie': setCookie('', 0), 'Referrer-Policy': 'no-referrer' },
  });
  const readFlow = (cookie) => {
    const raw = readCookie(cookie, COOKIE);
    const flow = raw && key ? unseal(raw, key) : null;
    return flow && flow.t === 'xflow' && flow.e > now() ? flow : null;
  };
  const ready = () => enabled(env) && !!env.X_OAUTH_CLIENT_ID && !!env.X_OAUTH_CLIENT_SECRET && !!key && !!attestKey;

  return {
    issuer,
    redirectUri,

    /** GET /x?client=&return=[&nonce=][&pair=] */
    start: async (q, ip = 'unknown') => {
      const ret = validReturn(q.return, q.client, clients);
      if (!ret) return page(400, 'This site is not registered for Continue with X, or its return address is not.');
      if (!ready()) return back(ret, 'unavailable');
      if (q.nonce != null && q.nonce !== '' && !NONCE_RE.test(String(q.nonce))) return back(ret, 'bad_request');
      const pair = validPair(q.pair, ret);
      if (pair === null) return back(ret, 'bad_request');
      if (tooManyStarts(ip)) return back(ret, 'rate_limited');
      const { verifier, challenge } = pkcePair();
      const f = randId();
      const flow = {
        t: 'xflow',
        f,
        pv: verifier,
        c: String(q.client),
        r: ret,
        n: String(q.nonce || ''),
        p: pair,
        e: now() + FLOW_TTL_MS,
      };
      const u = new URL('https://x.com/i/oauth2/authorize');
      u.search = new URLSearchParams({
        response_type: 'code',
        client_id: env.X_OAUTH_CLIENT_ID,
        redirect_uri: redirectUri,
        scope: 'users.read tweet.read',
        state: f,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();
      return {
        status: 302,
        redirect: u.toString(),
        headers: { 'Set-Cookie': setCookie(seal(flow, key), FLOW_TTL_MS / 1000), 'Referrer-Policy': 'no-referrer' },
      };
    },

    /** GET /x/callback?code&state (or error) — only the browser holding the flow cookie gets anywhere. */
    callback: async (q, cookie) => {
      const flow = key ? readFlow(cookie) : null;
      if (!flow || flow.x || !FLOW_RE.test(String(q.state || '')) || q.state !== flow.f)
        return page(
          400,
          'This X sign-in has expired or was started in another browser. Go back to the site and try again.',
        );
      if (q.error || !q.code) return back(flow.r, q.error === 'access_denied' ? 'cancelled' : 'x_error');
      if (!ready()) return back(flow.r, 'unavailable');
      let x;
      try {
        x = await xAccountFromCode({ code: String(q.code), verifier: flow.pv, redirectUri, env, f });
      } catch {
        return back(flow.r, 'x_error');
      }
      const witnessed = { ...flow, pv: undefined, x, w: now(), k: randId(), e: now() + FLOW_TTL_MS };
      return {
        status: 302,
        redirect: WALLET_LANDING,
        headers: {
          'Set-Cookie': setCookie(seal(witnessed, key), FLOW_TTL_MS / 1000),
          'Referrer-Policy': 'no-referrer',
        },
      };
    },

    /** GET /x/pending (web wallet, with the cookie): what the wallet shows and signs. */
    pending: async (cookie) => {
      const flow = readFlow(cookie);
      if (!flow || !flow.x)
        return { status: 404, json: { error: 'No X sign-in is waiting. Start again on the site.' } };
      const client = Object.hasOwn(clients, flow.c) ? clients[flow.c] : null;
      const current = store ? await store.getLink(flow.x.id) : null;
      return {
        status: 200,
        json: {
          flow: flow.k,
          x: flow.x,
          client: { id: flow.c, name: client?.name ?? flow.c, site: client?.site ?? '' },
          returnOrigin: new URL(flow.r).origin,
          // The key this X account is linked to today, if any: the wallet must ask before replacing it.
          linkedKey: current?.identity_key ?? null,
          pair: flow.p || null,
          expiresAt: new Date(flow.e).toISOString(),
          protocolID: X_LINK_PROTOCOL,
          keyID: X_LINK_KEY_ID,
        },
      };
    },

    /** POST /x/link { identityKey, timestamp, signature, replace? } with the cookie. */
    link: async (body, cookie, ip = 'unknown') => {
      const flow = readFlow(cookie);
      if (!flow || !flow.x)
        return { status: 404, json: { error: 'No X sign-in is waiting. Start again on the site.' } };
      if (!store || !attestKey) return { status: 503, json: { error: 'Continue with X is not switched on yet.' } };
      const identityKey = String(body?.identityKey || '').toLowerCase();
      const replace = body?.replace ? String(body.replace).toLowerCase() : '';
      if (replace && !PUBKEY_RE.test(replace))
        return { status: 400, json: { error: 'replace must be an identity key' } };
      const fields = {
        xId: flow.x.id,
        xUsername: flow.x.username,
        timestamp: body?.timestamp,
        flow: flow.k,
        replaces: replace,
      };
      const bad = await verifyXLinkSignature({ identityKey, signature: body?.signature, ...fields }, now());
      if (bad) return { status: 401, json: { error: bad } };

      // One X account → one identity key at a time. Moving it needs a fresh X login (this one) AND an explicit,
      // signed "Replaces: <old key>".
      const current = await store.getLink(flow.x.id);
      const prevKey = current ? current.identity_key : null;
      if (prevKey && prevKey !== identityKey && replace !== prevKey)
        return {
          status: 409,
          json: {
            code: 'X_LINKED_ELSEWHERE',
            error: `@${flow.x.username} is linked to another bWalletX key. Replace it to move the link to this wallet.`,
            linkedKey: prevKey,
          },
        };
      if (replace && replace !== prevKey)
        return { status: 409, json: { code: 'X_LINK_CHANGED', error: 'The link changed meanwhile. Try again.' } };

      // Abuse limits (new identity keys per IP per hour, per X account per day).
      const ih = ipHash(ip);
      const newKey = !(await store.keyKnown(identityKey));
      const changes = prevKey !== identityKey;
      if (newKey && (await store.countNewWallets(ih, now() - 3600_000)) >= LIMITS.newWalletsPerIpHour)
        return { status: 429, json: { error: 'Too many new wallets from this network. Try again in an hour.' } };
      if (changes && (await store.countKeyChanges(flow.x.id, now() - 86_400_000)) >= LIMITS.keyChangesPerXDay)
        return { status: 429, json: { error: 'This X account was linked too often today. Try again tomorrow.' } };

      // Burn the witnessed login: one link per X sign-in.
      const at = new Date(now()).toISOString();
      const first = await store.addEvent({
        flow: flow.k,
        x_id: flow.x.id,
        identity_key: identityKey,
        new_key: newKey,
        changed: changes,
        ip_hash: ih,
        created_at: at,
      });
      if (!first) return { status: 409, json: { error: 'This X sign-in was already used. Start again on the site.' } };
      const statement = xLinkStatement({ identityKey, ...fields, timestamp: Number(body.timestamp) });
      const row = {
        x_id: flow.x.id,
        x_username: flow.x.username,
        identity_key: identityKey,
        statement,
        signature: String(body.signature).toLowerCase(),
        signed_at: new Date(Number(body.timestamp)).toISOString(),
        updated_at: at,
        replaced_key: prevKey && prevKey !== identityKey ? prevKey : null,
        ...(prevKey ? {} : { created_at: at }),
      };
      if (!(await store.putLink(row, prevKey)))
        return {
          status: 409,
          json: { code: 'X_LINK_CHANGED', error: 'The link changed meanwhile. Start again on the site.' },
        };

      const attestation = signAttestation(attestKey, {
        identityKey,
        x: flow.x,
        aud: flow.c,
        nonce: flow.n,
        issuedAt: at,
      });
      const params = { bwx_x: encodeAttestation(attestation) };
      return {
        status: 200,
        json: { ok: true, attestation, redirect: withFragment(flow.r, params), pair: flow.p || null },
        headers: { 'Set-Cookie': setCookie('', 0) },
      };
    },

    /** POST /x/verify { attestation } (object or the base64url fragment value). Public. */
    verify: async (body) => {
      const a = decodeAttestation(body?.attestation);
      const keys = attestKey ? [attestKey.publicKey] : [];
      const err = verifyAttestation(a, keys);
      if (err) return { status: 200, json: { valid: false, error: err } };
      let current = null;
      if (store) {
        const row = await store.getLink(a.x.id).catch(() => undefined);
        if (row !== undefined) current = !!row && row.identity_key === a.identityKey;
      }
      return { status: 200, json: { valid: true, current, attestation: a } };
    },

    /** GET /.well-known/bwalletx-attest.json */
    keys: async () => ({
      status: attestKey ? 200 : 503,
      headers: { 'Cache-Control': 'public, max-age=300' },
      json: attestKey
        ? {
            v: 1,
            issuer,
            keys: [{ publicKey: attestKey.publicKey, curve: 'secp256k1', types: ['x-link'] }],
            signature: 'ECDSA secp256k1 over SHA-256 of the UTF-8 attestation text, DER hex (docs/CONTINUE-WITH-X.md)',
            verify: `${issuer}/x/verify`,
          }
        : { error: 'not-configured' },
    }),
  };
}

/** Credentialed CORS for the web wallet's calls (/x/pending, /x/link): its exact origin, never '*'. */
const walletCorsOrigin = (origin) => (WALLET_ORIGINS.includes(String(origin)) ? String(origin) : null);

module.exports = {
  makeXFront,
  memoryXStore,
  supabaseXStore,
  pkcePair,
  clientOrigins,
  validReturn,
  validPair,
  xLinkStatement,
  verifyXLinkSignature,
  loadAttestKey,
  attestationText,
  signAttestation,
  verifyAttestation,
  encodeAttestation,
  decodeAttestation,
  withFragment,
  walletCorsOrigin,
  flowKey,
  seal,
  unseal,
  X_LINK_PROTOCOL,
  X_LINK_KEY_ID,
  WALLET_ORIGINS,
  WALLET_LANDING,
  LIMITS,
  COOKIE,
};
