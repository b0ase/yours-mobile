import { describe, expect, test } from 'bun:test';
import crypto from 'crypto';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import xf from '../lib/xFront.js';
import auth from '../lib/auth.js';

const {
  makeXFront,
  memoryXStore,
  pkcePair,
  clientOrigins,
  validReturn,
  validPair,
  xLinkStatement,
  attestationText,
  signAttestation,
  verifyAttestation,
  encodeAttestation,
  decodeAttestation,
  walletCorsOrigin,
  flowKey,
  unseal,
  X_LINK_PROTOCOL,
  X_LINK_KEY_ID,
  WALLET_LANDING,
  LIMITS,
} = xf;

// Throwaway keys made per run. Never real keys.
const attestPriv = PrivateKey.fromRandom();
const ENV = {
  BWALLETX_X_FRONT_DOOR: '1',
  BWALLETX_AUTH_ISSUER: 'https://auth.test',
  X_OAUTH_CLIENT_ID: 'test-client-id',
  X_OAUTH_CLIENT_SECRET: 'test-client-secret',
  AUTH_ATTEST_PRIVATE_KEY_WIF: attestPriv.toWif(),
  SOCIAL_SEAL_KEY: crypto.randomBytes(32).toString('hex'),
};
const CLIENTS = {
  site: { name: 'Site', site: 'site.test', redirectUris: [], origins: ['https://site.test', 'https://www.site.test'] },
  oauth: { name: 'OAuth app', site: 'app.test', redirectUris: ['https://app.test/cb', 'https://www.app.test/cb'] },
  dev: { name: 'Dev', site: 'localhost', redirectUris: ['http://localhost:3000/callback'] },
};

const cookieOf = (r) => /bwx_x=([^;]*)/.exec(r.headers?.['Set-Cookie'] || '')?.[1] ?? null;
const asHeader = (v) => `other=1; bwx_x=${v}`;

/** A fake X: records calls; the token endpoint checks PKCE against the challenge it was sent. */
function fakeX({ id = '1234567890', username = 'Alice_X', fail = false } = {}) {
  const calls = [];
  let challenge = null;
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u === 'https://api.x.com/2/oauth2/token') {
      const b = new URLSearchParams(String(init.body));
      const ok =
        !fail &&
        init.headers.Authorization === 'Basic ' + Buffer.from('test-client-id:test-client-secret').toString('base64') &&
        b.get('redirect_uri') === 'https://auth.test/x/callback' &&
        crypto.createHash('sha256').update(b.get('code_verifier')).digest('base64url') === challenge;
      return Response.json(ok ? { access_token: 'AT-secret', token_type: 'bearer' } : { error: 'invalid_request' });
    }
    if (u === 'https://api.x.com/2/users/me') return Response.json({ data: { id, username, name: 'Alice' } });
    if (u === 'https://api.x.com/2/oauth2/revoke') return Response.json({ revoked: true });
    throw new Error('unexpected fetch ' + u);
  };
  return { f, calls, setChallenge: (c) => (challenge = c) };
}

const setup = ({ env = ENV, x = fakeX(), store = memoryXStore(), start = 1_800_000_000_000 } = {}) => {
  let t = start;
  const fx = makeXFront({ store, env, clients: CLIENTS, now: () => t, fetch: x.f });
  return { fx, store, x, tick: (ms) => (t += ms), now: () => t };
};

/** /x → X → /x/callback. Returns the witnessed cookie value. */
async function login(s, q = {}) {
  const r = await s.fx.start(
    { client: 'site', return: 'https://site.test/play?level=2', nonce: 'site-nonce-1', ...q },
    '1.2.3.4',
  );
  expect(r.status).toBe(302);
  const to = new URL(r.redirect);
  s.x.setChallenge(to.searchParams.get('code_challenge'));
  const cb = await s.fx.callback({ code: 'x-code', state: to.searchParams.get('state') }, asHeader(cookieOf(r)));
  expect(cb.status).toBe(302);
  expect(cb.redirect).toBe(WALLET_LANDING);
  return cookieOf(cb);
}

const userKey = PrivateKey.fromRandom();
const wallet = new ProtoWallet(userKey);

/** What the web wallet does: read /x/pending, sign the statement, post /x/link. */
async function signLink(s, cookie, { w = wallet, replace, ip = '1.2.3.4', at } = {}) {
  const p = await s.fx.pending(asHeader(cookie));
  expect(p.status).toBe(200);
  const { publicKey: identityKey } = await w.getPublicKey({ identityKey: true });
  const timestamp = at ?? s.now();
  const text = xLinkStatement({
    identityKey,
    xId: p.json.x.id,
    xUsername: p.json.x.username,
    timestamp,
    flow: p.json.flow,
    replaces: replace,
  });
  const { signature } = await w.createSignature({
    data: Utils.toArray(text, 'utf8'),
    protocolID: p.json.protocolID,
    keyID: p.json.keyID,
    counterparty: 'anyone',
  });
  return s.fx.link({ identityKey, timestamp, signature: Utils.toHex(signature), replace }, asHeader(cookie), ip);
}

describe('pure parts', () => {
  test('PKCE pair is S256 and passes the auth server check', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(auth.pkceOk(verifier, challenge)).toBe(true);
    expect(auth.pkceOk(pkcePair().verifier, challenge)).toBe(false);
  });

  test('client origins: listed origins, else the redirect URIs’ origins', () => {
    expect(clientOrigins(CLIENTS.site)).toEqual(['https://site.test', 'https://www.site.test']);
    expect(clientOrigins(CLIENTS.oauth)).toEqual(['https://app.test', 'https://www.app.test']);
    expect(clientOrigins(undefined)).toEqual([]);
  });

  test('the real registry: scammerscartel and dnsdex', () => {
    expect(validReturn('https://scammerscartel.com/', 'scammerscartel')).toBe('https://scammerscartel.com/');
    expect(validReturn('https://www.scammerscartel.com/city?x=1', 'scammerscartel')).toBe(
      'https://www.scammerscartel.com/city?x=1',
    );
    expect(validReturn('https://evil.scammerscartel.com/', 'scammerscartel')).toBeNull();
    expect(validReturn('https://www.dns-dex.com/account', 'dnsdex')).toBe('https://www.dns-dex.com/account');
    expect(validReturn('https://scammerscartel.com/', 'dnsdex')).toBeNull();
  });

  test('return URL validation', () => {
    const ok = (u, c = 'site') => validReturn(u, c, CLIENTS);
    expect(ok('https://site.test/a?b=1')).toBe('https://site.test/a?b=1');
    expect(ok('https://site.test/a#old')).toBe('https://site.test/a'); // our fragment replaces any
    expect(ok('https://www.app.test/', 'oauth')).toBe('https://www.app.test/');
    expect(ok('http://localhost:3000/x', 'dev')).toBe('http://localhost:3000/x');
    for (const bad of [
      'http://site.test/',
      'https://site.test:8443/',
      'https://user:pw@site.test/',
      'https://site.test.evil.com/',
      'https://evil.com/?https://site.test/',
      'javascript:alert(1)',
      '//site.test/',
      '',
      'https://site.test/' + 'a'.repeat(1100),
    ])
      expect(ok(bad)).toBeNull();
    expect(ok('https://site.test/', 'nope')).toBeNull();
    expect(ok('https://site.test/', '__proto__')).toBeNull();
    expect(ok('https://site.test/', 'toString')).toBeNull();
  });

  test('pair parameters must be for the return origin', () => {
    expect(validPair(undefined, 'https://site.test/')).toBe('');
    expect(validPair('bwxpair=1&o=https%3A%2F%2Fsite.test&c=abc', 'https://site.test/x')).toBe(
      'o=https%3A%2F%2Fsite.test&c=abc',
    );
    expect(validPair('o=https%3A%2F%2Fevil.test&c=abc', 'https://site.test/')).toBeNull();
    expect(validPair('c=abc', 'https://site.test/')).toBeNull();
    expect(validPair('o=https%3A%2F%2Fsite.test&c=' + 'a'.repeat(1300), 'https://site.test/')).toBeNull();
  });

  test('link statement: exact canonical text', () => {
    const text = xLinkStatement({
      identityKey: '02' + 'ab'.repeat(32),
      xId: '1234567890',
      xUsername: 'Alice_X',
      timestamp: 1_800_000_000_000,
      flow: 'AAAAAAAAAAAAAAAAAAAAAA',
      replaces: '',
    });
    expect(text).toBe(
      'bWalletX X link v1\n' +
        `My key 02${'ab'.repeat(32)} is linked to X user 1234567890 (@Alice_X) at 2027-01-15T08:00:00.000Z.\n` +
        'Flow: AAAAAAAAAAAAAAAAAAAAAA\n' +
        'Replaces: none',
    );
    expect(X_LINK_PROTOCOL).toEqual([2, 'bwalletx x link']);
    expect(X_LINK_KEY_ID).toBe('1');
  });

  test('attestation: sign, verify, tamper, wrong signer, fragment round trip', () => {
    const key = { priv: attestPriv, publicKey: attestPriv.toPublicKey().toString() };
    const a = signAttestation(key, {
      identityKey: '03' + 'cd'.repeat(32),
      x: { id: '42', username: 'bob' },
      aud: 'site',
      nonce: 'n-12345678',
      issuedAt: '2027-01-15T08:00:00.000Z',
    });
    expect(Object.keys(a)).toEqual(['v', 'type', 'identityKey', 'x', 'aud', 'nonce', 'issuedAt', 'signedBy', 'sig']);
    expect(attestationText(a).split('\n')[0]).toBe('bwalletx attestation v1');
    expect(verifyAttestation(a, [key.publicKey])).toBeNull();
    expect(verifyAttestation(decodeAttestation(encodeAttestation(a)), [key.publicKey])).toBeNull();
    expect(verifyAttestation({ ...a, x: { id: '43', username: 'bob' } }, [key.publicKey])).toBe('bad signature');
    expect(verifyAttestation({ ...a, aud: 'other' }, [key.publicKey])).toBe('bad signature');
    expect(verifyAttestation(a, [PrivateKey.fromRandom().toPublicKey().toString()])).toMatch(/not signed/);
    const other = PrivateKey.fromRandom();
    const forged = signAttestation({ priv: other, publicKey: other.toPublicKey().toString() }, a);
    expect(verifyAttestation(forged, [key.publicKey])).toMatch(/not signed/);
    expect(verifyAttestation({ ...forged, signedBy: key.publicKey }, [key.publicKey])).toBe('bad signature');
    expect(verifyAttestation(null, [key.publicKey])).toBe('not an attestation');
    expect(decodeAttestation('%%%')).toBeNull();
  });

  test('wallet CORS: exact web wallet origins only', () => {
    expect(walletCorsOrigin('https://web.bwalletx.com')).toBe('https://web.bwalletx.com');
    expect(walletCorsOrigin('https://evil.bwalletx.com')).toBeNull();
    expect(walletCorsOrigin('https://web.bwalletx.com.evil.com')).toBeNull();
    expect(walletCorsOrigin(undefined)).toBeNull();
  });
});

describe('flow', () => {
  test('/x sends the browser to X with PKCE S256, minimal scopes and a state bound to a sealed cookie', async () => {
    const s = setup();
    const r = await s.fx.start({ client: 'site', return: 'https://site.test/' }, 'ip');
    const u = new URL(r.redirect);
    expect(u.origin + u.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(u.searchParams.get('scope')).toBe('users.read tweet.read');
    expect(u.searchParams.get('redirect_uri')).toBe('https://auth.test/x/callback');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('client_id')).toBe('test-client-id');
    const c = r.headers['Set-Cookie'];
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/Secure/);
    expect(c).toMatch(/SameSite=Lax/);
    expect(c).toMatch(/Path=\/x;/);
    const flow = unseal(cookieOf(r), flowKey(ENV));
    expect(flow.f).toBe(u.searchParams.get('state'));
    expect(auth.pkceOk(flow.pv, u.searchParams.get('code_challenge'))).toBe(true);
    // The verifier never leaves the server in clear.
    expect(r.redirect).not.toContain(flow.pv);
  });

  test('/x refuses unknown clients and foreign returns with a page, never a redirect', async () => {
    const s = setup();
    for (const q of [
      { client: 'nope', return: 'https://site.test/' },
      { client: 'site', return: 'https://evil.test/' },
      { client: 'site' },
    ]) {
      const r = await s.fx.start(q, 'ip');
      expect(r.status).toBe(400);
      expect(r.redirect).toBeUndefined();
    }
  });

  test('switched off (no flag, or no X keys): back to the site with bwx_x_error=unavailable', async () => {
    for (const env of [
      { ...ENV, BWALLETX_X_FRONT_DOOR: '' },
      { ...ENV, X_OAUTH_CLIENT_SECRET: '' },
      { ...ENV, AUTH_ATTEST_PRIVATE_KEY_WIF: '' },
      { ...ENV, SOCIAL_SEAL_KEY: '' },
    ]) {
      const s = setup({ env });
      const r = await s.fx.start({ client: 'site', return: 'https://site.test/a' }, 'ip');
      expect(r.status).toBe(302);
      expect(r.redirect).toBe('https://site.test/a#bwx_x_error=unavailable');
    }
  });

  test('callback: state must match the cookie (another browser, or a forged state, gets nowhere)', async () => {
    const s = setup();
    const r = await s.fx.start({ client: 'site', return: 'https://site.test/' }, 'ip');
    const state = new URL(r.redirect).searchParams.get('state');
    expect((await s.fx.callback({ code: 'c', state }, '')).status).toBe(400);
    expect((await s.fx.callback({ code: 'c', state: 'B'.repeat(22) }, asHeader(cookieOf(r)))).status).toBe(400);
    const other = await s.fx.start({ client: 'site', return: 'https://site.test/' }, 'ip');
    expect((await s.fx.callback({ code: 'c', state }, asHeader(cookieOf(other)))).status).toBe(400);
    s.tick(11 * 60_000);
    expect((await s.fx.callback({ code: 'c', state }, asHeader(cookieOf(r)))).status).toBe(400);
    expect(s.x.calls.length).toBe(0);
  });

  test('callback: X says no → back to the site, cancelled', async () => {
    const s = setup();
    const r = await s.fx.start({ client: 'site', return: 'https://site.test/p' }, 'ip');
    const state = new URL(r.redirect).searchParams.get('state');
    const cb = await s.fx.callback({ error: 'access_denied', state }, asHeader(cookieOf(r)));
    expect(cb.redirect).toBe('https://site.test/p#bwx_x_error=cancelled');
    expect(cb.headers['Set-Cookie']).toMatch(/Max-Age=0/);
  });

  test('callback: the token is used once, revoked and never kept', async () => {
    const s = setup();
    const cookie = await login(s);
    const flow = unseal(cookie, flowKey(ENV));
    expect(flow.x).toEqual({ id: '1234567890', username: 'Alice_X' });
    expect(flow.pv).toBeUndefined();
    expect(JSON.stringify(flow)).not.toContain('AT-secret');
    expect(s.x.calls.map((c) => c.url)).toEqual([
      'https://api.x.com/2/oauth2/token',
      'https://api.x.com/2/users/me',
      'https://api.x.com/2/oauth2/revoke',
    ]);
    // A witnessed cookie can't run the callback again.
    expect((await s.fx.callback({ code: 'c', state: flow.f }, asHeader(cookie))).status).toBe(400);
  });

  test('callback: a failed exchange goes back to the site', async () => {
    const s = setup({ x: fakeX({ fail: true }) });
    const r = await s.fx.start({ client: 'site', return: 'https://site.test/' }, 'ip');
    const state = new URL(r.redirect).searchParams.get('state');
    const cb = await s.fx.callback({ code: 'c', state }, asHeader(cookieOf(r)));
    expect(cb.redirect).toBe('https://site.test/#bwx_x_error=x_error');
  });

  test('link → attestation in the fragment → verify; the login links once', async () => {
    const s = setup();
    const cookie = await login(s);
    const p = await s.fx.pending(asHeader(cookie));
    expect(p.json).toMatchObject({
      x: { id: '1234567890', username: 'Alice_X' },
      client: { id: 'site', name: 'Site', site: 'site.test' },
      returnOrigin: 'https://site.test',
      linkedKey: null,
      protocolID: [2, 'bwalletx x link'],
      keyID: '1',
    });
    const r = await signLink(s, cookie);
    expect(r.status).toBe(200);
    expect(r.headers['Set-Cookie']).toMatch(/Max-Age=0/);
    const ik = userKey.toPublicKey().toString();
    expect(r.json.attestation).toMatchObject({
      v: 1,
      type: 'x-link',
      identityKey: ik,
      x: { id: '1234567890', username: 'Alice_X' },
      aud: 'site',
      nonce: 'site-nonce-1',
      signedBy: attestPriv.toPublicKey().toString(),
    });
    const ret = new URL(r.json.redirect);
    expect(ret.origin + ret.pathname + ret.search).toBe('https://site.test/play?level=2');
    const frag = new URLSearchParams(ret.hash.slice(1));
    expect(decodeAttestation(frag.get('bwx_x'))).toEqual(r.json.attestation);

    const v = await s.fx.verify({ attestation: frag.get('bwx_x') });
    expect(v.json).toMatchObject({ valid: true, current: true });
    expect((await s.fx.verify({ attestation: { ...r.json.attestation, nonce: 'x' } })).json.valid).toBe(false);

    const row = s.store.links.get('1234567890');
    expect(row).toMatchObject({ identity_key: ik, x_username: 'Alice_X', replaced_key: null });
    expect(row.statement).toContain(`My key ${ik} is linked to X user 1234567890 (@Alice_X)`);

    // The same witnessed login can't link again (replayed request or a second wallet).
    const again = await signLink(s, cookie);
    expect(again.status).toBe(409);
  });

  test('the signature must be by the posted key, over this flow, and fresh', async () => {
    const s = setup();
    const cookie = await login(s);
    const p = (await s.fx.pending(asHeader(cookie))).json;
    const ik = userKey.toPublicKey().toString();
    const sign = async (fields) =>
      Utils.toHex(
        (
          await wallet.createSignature({
            data: Utils.toArray(xLinkStatement(fields), 'utf8'),
            protocolID: X_LINK_PROTOCOL,
            keyID: X_LINK_KEY_ID,
            counterparty: 'anyone',
          })
        ).signature,
      );
    const base = {
      identityKey: ik,
      xId: p.x.id,
      xUsername: p.x.username,
      timestamp: s.now(),
      flow: p.flow,
      replaces: '',
    };
    // Another flow id
    let sig = await sign({ ...base, flow: 'C'.repeat(22) });
    expect((await s.fx.link({ identityKey: ik, timestamp: s.now(), signature: sig }, asHeader(cookie))).status).toBe(
      401,
    );
    // Another X account
    sig = await sign({ ...base, xId: '999' });
    expect((await s.fx.link({ identityKey: ik, timestamp: s.now(), signature: sig }, asHeader(cookie))).status).toBe(
      401,
    );
    // Someone else's key posted with my signature
    sig = await sign(base);
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    expect((await s.fx.link({ identityKey: other, timestamp: s.now(), signature: sig }, asHeader(cookie))).status).toBe(
      401,
    );
    // Too old
    const old = s.now() - 6 * 60_000;
    sig = await sign({ ...base, timestamp: old });
    expect((await s.fx.link({ identityKey: ik, timestamp: old, signature: sig }, asHeader(cookie))).status).toBe(401);
    // No cookie
    sig = await sign(base);
    expect((await s.fx.link({ identityKey: ik, timestamp: s.now(), signature: sig }, '')).status).toBe(404);
    // Still unused: the right one works.
    expect((await s.fx.link({ identityKey: ik, timestamp: s.now(), signature: sig }, asHeader(cookie))).status).toBe(
      200,
    );
  });

  test('one X account → one key: moving it needs a fresh login AND a signed replace', async () => {
    const s = setup();
    const first = await signLink(s, await login(s));
    expect(first.status).toBe(200);
    const oldKey = userKey.toPublicKey().toString();

    const w2 = new ProtoWallet(PrivateKey.fromRandom());
    const k2 = (await w2.getPublicKey({ identityKey: true })).publicKey;
    let cookie = await login(s);
    expect((await s.fx.pending(asHeader(cookie))).json.linkedKey).toBe(oldKey);
    const refused = await signLink(s, cookie, { w: w2 });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'X_LINKED_ELSEWHERE', linkedKey: oldKey });
    // The refused attempt did not burn the login: the user can confirm Replace.
    const wrongReplace = await signLink(s, cookie, {
      w: w2,
      replace: PrivateKey.fromRandom().toPublicKey().toString(),
    });
    expect(wrongReplace.status).toBe(409);
    const moved = await signLink(s, cookie, { w: w2, replace: oldKey });
    expect(moved.status).toBe(200);
    expect(s.store.links.get('1234567890')).toMatchObject({ identity_key: k2, replaced_key: oldKey });
    // The old attestation still verifies as a signature but is no longer current.
    expect((await s.fx.verify({ attestation: first.json.attestation })).json).toMatchObject({
      valid: true,
      current: false,
    });

    // Re-linking the same key (a refresh) needs no replace.
    cookie = await login(s);
    expect((await signLink(s, cookie, { w: w2 })).status).toBe(200);
  });

  test('abuse limits: new wallets per IP per hour', async () => {
    const s = setup({ x: fakeX() });
    for (let i = 0; i < LIMITS.newWalletsPerIpHour; i++) {
      // A different X account each time so the per-X limit doesn't trip first.
      const si = setup({ store: s.store, x: fakeX({ id: String(100 + i) }), start: s.now() });
      const r = await signLink(si, await login(si), { w: new ProtoWallet(PrivateKey.fromRandom()), ip: '9.9.9.9' });
      expect(r.status).toBe(200);
    }
    const last = setup({ store: s.store, x: fakeX({ id: '999' }), start: s.now() });
    const blocked = await signLink(last, await login(last), {
      w: new ProtoWallet(PrivateKey.fromRandom()),
      ip: '9.9.9.9',
    });
    expect(blocked.status).toBe(429);
    // Another network is fine; so is the same network an hour later.
    const elsewhere = setup({ store: s.store, x: fakeX({ id: '998' }), start: s.now() });
    expect(
      (
        await signLink(elsewhere, await login(elsewhere), {
          w: new ProtoWallet(PrivateKey.fromRandom()),
          ip: '8.8.8.8',
        })
      ).status,
    ).toBe(200);
    const later = setup({ store: s.store, x: fakeX({ id: '997' }), start: s.now() + 3601_000 });
    expect(
      (await signLink(later, await login(later), { w: new ProtoWallet(PrivateKey.fromRandom()), ip: '9.9.9.9' }))
        .status,
    ).toBe(200);
    // IPs are stored only as a keyed hash.
    expect(JSON.stringify(s.store.events)).not.toContain('9.9.9.9');
  });

  test('abuse limits: key changes per X account per day', async () => {
    const store = memoryXStore();
    let prev = '';
    let t = 1_800_000_000_000;
    for (let i = 0; i < LIMITS.keyChangesPerXDay; i++) {
      const s = setup({ store, start: t });
      const w = new ProtoWallet(PrivateKey.fromRandom());
      const r = await signLink(s, await login(s), { w, replace: prev || undefined, ip: `10.0.0.${i}` });
      expect(r.status).toBe(200);
      prev = r.json.attestation.identityKey;
      t += 60_000;
    }
    const s = setup({ store, start: t });
    const r = await signLink(s, await login(s), {
      w: new ProtoWallet(PrivateKey.fromRandom()),
      replace: prev,
      ip: '10.0.1.1',
    });
    expect(r.status).toBe(429);
  });

  test('well-known keys and verify without a store', async () => {
    const s = setup({ store: null });
    const k = await s.fx.keys();
    expect(k.status).toBe(200);
    expect(k.json.keys[0].publicKey).toBe(attestPriv.toPublicKey().toString());
    expect(k.json.verify).toBe('https://auth.test/x/verify');
    const off = makeXFront({ store: null, env: { ...ENV, AUTH_ATTEST_PRIVATE_KEY_WIF: '' }, clients: CLIENTS });
    expect((await off.keys()).status).toBe(503);
    expect((await off.verify({ attestation: 'x' })).json.valid).toBe(false);
  });
});

describe('api/auth.js routing for Continue with X', () => {
  const handler = require('../api/auth.js');
  const call = async ({ op, method = 'GET', origin, body, query = '' }) => {
    const headers = {};
    const res = {
      statusCode: 0,
      headers,
      body: '',
      setHeader: (k, v) => (headers[k.toLowerCase()] = v),
      end: (b = '') => (res.body = String(b)),
    };
    await handler(
      {
        url: `/api/auth?op=${op}${query}`,
        method,
        headers: { host: 'auth.bwalletx.com', ...(origin ? { origin } : {}), 'x-real-ip': '203.0.113.9' },
        body,
      },
      res,
    );
    return res;
  };

  test('the web wallet gets credentialed CORS for its exact origin; nobody else does', async () => {
    const ok = await call({ op: 'x-pending', method: 'OPTIONS', origin: 'https://web.bwalletx.com' });
    expect(ok.statusCode).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('https://web.bwalletx.com');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await call({ op: 'x-pending', method: 'OPTIONS', origin: 'https://evil.test' });
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    expect(evil.headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('a link posted from any other origin is refused before anything runs', async () => {
    const r = await call({ op: 'x-link', method: 'POST', origin: 'https://evil.test', body: {} });
    expect(r.statusCode).toBe(403);
  });

  test('the start is a navigation (no CORS) and fails closed while switched off', async () => {
    const ret = encodeURIComponent('https://scammerscartel.com/');
    const r = await call({ op: 'x', query: `&client=scammerscartel&return=${ret}` });
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('https://scammerscartel.com/#bwx_x_error=unavailable');
    const bad = await call({
      op: 'x',
      query: `&client=scammerscartel&return=${encodeURIComponent('https://evil.test/')}`,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers.location).toBeUndefined();
  });

  test('the attestation key file and verify are public', async () => {
    const k = await call({ op: 'attest-keys' });
    expect(k.headers['access-control-allow-origin']).toBe('*');
    const v = await call({ op: 'x-verify', method: 'POST', origin: 'https://any.test', body: { attestation: 'x' } });
    expect(v.headers['access-control-allow-origin']).toBe('*');
    expect(JSON.parse(v.body).valid).toBe(false);
  });
});
