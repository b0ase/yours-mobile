// Names reserved for an X account, claimed with Continue with X (owner, 3 Dec 2026: hooligan@ for @fthooligan).
// The reservation is the X hold (lib/xHolds.js); the new proofs are the current bwallet_x_links row and the signed
// x-link attestation from auth.bwalletx.com/x (lib/xFront.js). Pure rules + the register path over an in-memory store.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import pm from '../lib/paymail.js';
import xHolds from '../lib/xHolds.js';
import xFront from '../lib/xFront.js';
import { supabaseStore } from '../lib/paymailStore.js';
import { aliasWrites } from './fixtures/aliasWrites.js';
import { parseArgs, reservation } from '../scripts/reserve-x-name.mjs';

// Test-only values, made fresh each run (not real credentials).
const ADMIN = 'test-admin-secret-0123456789';
const attestPriv = PrivateKey.fromRandom();
const ATTEST = { priv: attestPriv, publicKey: attestPriv.toPublicKey().toString() };
const ENV = {
  PAYMAIL_DOMAIN: 'pay.test',
  SOCIAL_SEAL_KEY: 'cd'.repeat(32),
  PAYMAIL_ADMIN_SECRET: ADMIN,
  AUTH_ATTEST_PRIVATE_KEY_WIF: attestPriv.toWif(),
};
const X_ID = '1015117066947452928';
const OTHER_X_ID = '44196397';
const MIN = 60_000;

const store = () => {
  const aliases = new Map();
  const forwards = new Map();
  const holds = new Map();
  const xLinks = new Map();
  const s = {
    aliases,
    forwards,
    holds,
    xLinks,
    getAlias: async (a) => aliases.get(a) ?? null,
    getAliasByKey: async (k) => [...aliases.values()].find((r) => r.identity_key === k) ?? null,
    getAliasByKeyKind: async (k, kind) =>
      [...aliases.values()].find(
        (r) => r.identity_key === k && (r.kind ?? 'plain') === kind && r.is_primary !== false,
      ) ?? null,
    listByKey: async (k) => [...aliases.values()].filter((r) => r.identity_key === k),
    insertExtraAlias: async (r) => {
      if (aliases.has(r.alias)) throw new Error('supabase 409');
      const row = { ...r, kind: 'plain', is_primary: false };
      aliases.set(r.alias, row);
      return row;
    },
    getForward: async (a) => forwards.get(a) ?? null,
    deleteForward: async (a) => void forwards.delete(a),
    ...aliasWrites(aliases, { forwards }),
    listSocialLinks: async () => [],
    getXLink: async (id) => xLinks.get(id) ?? null,
    getXHold: async (a) => holds.get(a) ?? null,
    listXHolds: async () => [...holds.values()].filter((r) => !r.released_at),
    insertXHold: async (r) => {
      const row = { released_at: null, claimed_at: null, claimed_key: null, ...r };
      holds.set(r.alias, row);
      return row;
    },
    markXHoldClaimed: async (a, key, at) => {
      const h = holds.get(a);
      if (h && !h.claimed_at) Object.assign(h, { claimed_at: at, claimed_key: key });
    },
  };
  return s;
};

const user = () => {
  const priv = PrivateKey.fromRandom();
  const wallet = new ProtoWallet(priv);
  const identityKey = priv.toPublicKey().toString();
  const sign = async (action, fields, timestamp = Date.now()) => {
    const all = { ...fields, identityKey, timestamp: String(timestamp) };
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(pm.signedMessage(action, all), 'utf8'),
      protocolID: pm.SIGN_PROTOCOL,
      keyID: pm.SIGN_KEY_ID,
      counterparty: 'anyone',
    });
    return { identityKey, timestamp, fields, signature: Utils.toHex(signature) };
  };
  return { identityKey, sign };
};

/** What /x/link returns: our attestation that `identityKey` is linked to X user `xId`. */
const attest = (identityKey, xId = X_ID, { key = ATTEST, issuedAt = new Date().toISOString() } = {}) =>
  xFront.encodeAttestation(
    xFront.signAttestation(key, {
      identityKey,
      x: { id: xId, username: 'FThooligan' },
      aud: 'bwalletx',
      nonce: 'claim-nonce-1',
      issuedAt,
    }),
  );
/** /x/link also writes the current link row. */
const linkRow = (s, identityKey, xId = X_ID) => s.xLinks.set(xId, { x_id: xId, identity_key: identityKey });

const reserve = async (h, extra = {}) =>
  h['x-hold-put'](
    {},
    { alias: 'hooligan', x_user_id: X_ID, x_handle: 'fthooligan', days: 0, reserved_by: 'rb', ...extra },
    { adminSecret: ADMIN },
  );
const claim = async (h, u, xAttestation, alias = 'hooligan') =>
  h.register({}, { ...(await u.sign('register', { alias })), ...(xAttestation ? { xAttestation } : {}) });

describe('reserving a name for an X account', () => {
  test('saves the X id, the @name at reservation, who reserved it; no end date with days 0', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    const [st, out] = await reserve(h);
    expect(st).toBe(200);
    expect(out.hold).toMatchObject({ alias: 'hooligan', status: 'held', xHandle: 'fthooligan' });
    expect(s.holds.get('hooligan')).toMatchObject({
      x_user_id: X_ID,
      x_handle: 'fthooligan',
      reserved_by: 'rb',
      expires_at: null,
      claimed_key: null,
    });
  });

  test('reserved_by is a short label or nothing (omitted, so a hold saves before the column exists)', () => {
    const ok = (b) => xHolds.holdRow({ alias: 'hooligan', x_user_id: X_ID, ...b }, { validAlias: pm.validAlias });
    expect(ok({}).row).not.toHaveProperty('reserved_by');
    expect(ok({ reserved_by: 'rb' }).row.reserved_by).toBe('rb');
    expect(ok({ reserved_by: "rb'; drop table x;--" }).error).toContain('reserved_by');
  });
});

describe('a reserved name blocks registration', () => {
  test('nobody else can register it; the refusal names no X id and no key', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const [st, out] = await claim(h, user());
    expect(st).toBe(403);
    expect(out.reason).toBe('x-hold');
    expect(JSON.stringify(out)).not.toContain(X_ID);
    expect(s.aliases.has('hooligan')).toBe(false);
    const [, avail] = await h.available({ alias: 'hooligan', key: user().identityKey });
    expect(avail).toMatchObject({ status: 'held-x', available: false, xHandle: 'fthooligan' });
    expect(JSON.stringify(avail)).not.toContain(X_ID);
  });

  test('names that read as it (hooligann, hooligan1) are refused too while near is on', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    for (const a of ['hooligann', 'hooligan1', 'thehooligan']) expect((await claim(h, user(), null, a))[0]).toBe(403);
  });
});

describe('claim with Continue with X', () => {
  test('the matching X id, for this wallet, claims it free and marks the reservation claimed', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    linkRow(s, owner.identityKey);
    const [st, out] = await claim(h, owner, attest(owner.identityKey));
    expect(st).toBe(200);
    expect(out.paymail).toBe('hooligan@pay.test');
    expect(s.aliases.get('hooligan').identity_key).toBe(owner.identityKey);
    expect(s.holds.get('hooligan')).toMatchObject({ claimed_key: owner.identityKey });
    expect(s.holds.get('hooligan').claimed_at).toBeTruthy();
  });

  test('the attestation alone works before the x-links table exists (no link row to compare)', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    expect((await claim(h, owner, attest(owner.identityKey)))[0]).toBe(200);
  });

  test('a current x-link row for this key proves it without an attestation; the claim screen says free', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    linkRow(s, owner.identityKey);
    const [, avail] = await h.available({ alias: 'hooligan', key: owner.identityKey });
    expect(avail).toMatchObject({ status: 'free', available: true });
    expect((await claim(h, owner))[0]).toBe(200);
  });

  test('a different X account is refused with the plain message', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const u = user();
    linkRow(s, u.identityKey, OTHER_X_ID);
    const [st, out] = await claim(h, u, attest(u.identityKey, OTHER_X_ID));
    expect(st).toBe(403);
    expect(out.error).toBe('This name is reserved for its X owner.');
    expect(s.aliases.has('hooligan')).toBe(false);
  });

  test("the X owner's attestation can't claim for another wallet", async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    const thief = user();
    linkRow(s, owner.identityKey);
    const [st, out] = await claim(h, thief, attest(owner.identityKey));
    expect(st).toBe(403);
    expect(out.error).toBe('This name is reserved for its X owner.');
  });

  test('refused: not our attestation key, stale, or from the future', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const u = user();
    const p = PrivateKey.fromRandom();
    const forged = attest(u.identityKey, X_ID, { key: { priv: p, publicKey: p.toPublicKey().toString() } });
    expect((await claim(h, u, forged))[0]).toBe(403);
    const stale = attest(u.identityKey, X_ID, { issuedAt: new Date(Date.now() - 31 * MIN).toISOString() });
    expect((await claim(h, u, stale))[0]).toBe(403);
    const future = attest(u.identityKey, X_ID, { issuedAt: new Date(Date.now() + 10 * MIN).toISOString() });
    expect((await claim(h, u, future))[0]).toBe(403);
    expect(s.aliases.has('hooligan')).toBe(false);
  });

  test('refused when the server has no attestation key (nothing verifies)', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: { ...ENV, AUTH_ATTEST_PRIVATE_KEY_WIF: '' } });
    await reserve(h);
    const u = user();
    expect((await claim(h, u, attest(u.identityKey)))[0]).toBe(403);
  });

  test('a key change needs the X login again: an old attestation fails once the link moved', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const oldWallet = user();
    const newWallet = user();
    const oldAttestation = attest(oldWallet.identityKey);
    // The X account was linked again from a new wallet (fresh X login + signed Replace).
    linkRow(s, newWallet.identityKey);
    expect((await claim(h, oldWallet, oldAttestation))[0]).toBe(403);
    expect((await claim(h, newWallet, attest(newWallet.identityKey)))[0]).toBe(200);
  });

  test('fails closed when the link table read errors', async () => {
    const s = store();
    s.getXLink = async () => {
      throw new Error('supabase 500');
    };
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const u = user();
    expect((await claim(h, u, attest(u.identityKey)))[0]).toBe(403);
  });
});

describe('claim as an extra name (the wallet already has one)', () => {
  test('names-add takes the same proof; the main name stays; others are refused', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    await s.insertAlias({ kind: 'plain', alias: 'ownername', identity_key: owner.identityKey, is_primary: true });
    const add = async (u, xAttestation) =>
      h['names-add'](
        {},
        { ...(await u.sign('names-add', { alias: 'hooligan' })), ...(xAttestation ? { xAttestation } : {}) },
      );
    const other = user();
    await s.insertAlias({ kind: 'plain', alias: 'othername', identity_key: other.identityKey, is_primary: true });
    const [st0, out0] = await add(other, attest(other.identityKey, OTHER_X_ID));
    expect(st0).toBe(403);
    expect(out0.error).toBe('This name is reserved for its X owner.');
    const [st, out] = await add(owner, attest(owner.identityKey));
    expect(st).toBe(200);
    expect(out.added).toBe('hooligan@pay.test');
    expect(s.aliases.get('ownername').identity_key).toBe(owner.identityKey);
    expect(s.holds.get('hooligan').claimed_key).toBe(owner.identityKey);
  });
});

describe('one claim', () => {
  test('a claimed reservation stops blocking only for the claimant', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    linkRow(s, owner.identityKey);
    expect((await claim(h, owner, attest(owner.identityKey)))[0]).toBe(200);
    // The claimant updates its own name with no X proof at all.
    s.xLinks.clear();
    expect((await claim(h, owner))[0]).toBe(200);
    const [, mine] = await h.available({ alias: 'hooligan', key: owner.identityKey });
    expect(mine.status).toBe('mine');
    // Everyone else: taken, and its look-alikes stay reserved.
    const other = user();
    expect((await claim(h, other))[0]).toBe(409);
    expect((await claim(h, other, null, 'hooligann'))[0]).toBe(403);
    const [, pub] = await h['x-hold']({ alias: 'hooligan' });
    expect(pub).toMatchObject({ status: 'claimed', xHandle: 'fthooligan' });
    expect(JSON.stringify(pub)).not.toContain(owner.identityKey);
  });

  test('the claim is recorded once: a later claimed-mark never overwrites the claimant', async () => {
    const s = store();
    const h = pm.makeHandlers({ store: s, env: ENV });
    await reserve(h);
    const owner = user();
    expect((await claim(h, owner, attest(owner.identityKey)))[0]).toBe(200);
    await s.markXHoldClaimed('hooligan', user().identityKey, new Date().toISOString());
    expect(s.holds.get('hooligan').claimed_key).toBe(owner.identityKey);
  });
});

describe('attestationProves (pure)', () => {
  const hold = { x_user_id: X_ID };
  const k = user().identityKey;
  const a = () => attest(k);
  const keys = [ATTEST.publicKey];
  test('yes only for our key, this X id, this wallet, fresh, link not moved', () => {
    expect(xHolds.attestationProves({ attestation: a(), hold, identityKey: k, keys, link: null })).toBe(null);
    expect(xHolds.attestationProves({ attestation: a(), hold, identityKey: k, keys, link: { identity_key: k } })).toBe(
      null,
    );
    expect(xHolds.attestationProves({ attestation: a(), hold, identityKey: k, keys: [], link: null })).toBeTruthy();
    expect(
      xHolds.attestationProves({ attestation: a(), hold: { x_user_id: OTHER_X_ID }, identityKey: k, keys, link: null }),
    ).toBe('another X account');
    expect(
      xHolds.attestationProves({ attestation: a(), hold, identityKey: user().identityKey, keys, link: null }),
    ).toBe('another wallet');
    expect(
      xHolds.attestationProves({
        attestation: a(),
        hold,
        identityKey: k,
        keys,
        link: { identity_key: user().identityKey },
      }),
    ).toBe('X account now linked to another wallet');
    expect(xHolds.attestationProves({ attestation: a(), hold, identityKey: k, keys, link: undefined })).toBe(
      'link unreadable',
    );
    expect(xHolds.attestationProves({ attestation: 'junk', hold, identityKey: k, keys, link: null })).toBeTruthy();
  });
});

describe('paymailStore.getXLink', () => {
  const env = { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key' };
  test('reads the current link by X id; no table yet = null; other errors throw', async () => {
    const calls = [];
    const ok = supabaseStore(env, async (u) => {
      calls.push(String(u));
      return new Response(JSON.stringify([{ x_id: X_ID, identity_key: '02' + 'a'.repeat(64) }]), { status: 200 });
    });
    expect((await ok.getXLink(X_ID)).x_id).toBe(X_ID);
    expect(calls[0]).toContain(`bwallet_x_links?x_id=eq.${X_ID}`);
    const missing = supabaseStore(
      env,
      async () => new Response('{"code":"PGRST205","message":"no table"}', { status: 404 }),
    );
    expect(await missing.getXLink(X_ID)).toBe(null);
    const broken = supabaseStore(env, async () => new Response('boom', { status: 500 }));
    await expect(broken.getXLink(X_ID)).rejects.toThrow();
  });
});

describe('scripts/reserve-x-name.mjs (dry run)', () => {
  test('prints SQL and the admin call for the X id; guarded; no secret in it', () => {
    const o = parseArgs(['hooligan', '@FThooligan', '--id', X_ID]);
    const r = reservation(o);
    expect(r.error).toBeUndefined();
    expect(r.row).toMatchObject({ alias: 'hooligan', x_user_id: X_ID, x_handle: 'fthooligan', near: true });
    expect(r.sql).toContain(`'hooligan', '${X_ID}', 'fthooligan'`);
    expect(r.sql).toContain('raise exception');
    expect(r.sql).toContain('on conflict (alias) do nothing;');
    expect(r.sql).toContain('null, ');
    expect(r.curl).toContain('x-admin-secret: $PAYMAIL_ADMIN_SECRET"');
    expect(r.curl).not.toMatch(/x-admin-secret: [^$]/);
  });

  test('refuses a reserved name, a dotted name and a non-numeric id; quotes in a note are escaped', () => {
    expect(reservation(parseArgs(['bcorp', '@someone', '--id', X_ID])).error).toBeTruthy();
    expect(reservation(parseArgs(['a.x', '@someone', '--id', X_ID])).error).toBeTruthy();
    expect(reservation(parseArgs(['hooligan', '@someone', '--id', 'fthooligan'])).error).toBeTruthy();
    const r = reservation(parseArgs(['hooligan', '@FThooligan', '--id', X_ID, '--note', "it's his"]));
    expect(r.sql).toContain("'it''s his'");
    expect(() => parseArgs(['hooligan'])).toThrow();
    expect(() => parseArgs(['hooligan', '@bad name!'])).toThrow();
  });
});

describe('migrations-proposed/20261203_x_reserved_names.sql', () => {
  const sql = fs.readFileSync(
    path.join(import.meta.dir, '..', 'migrations-proposed', '20261203_x_reserved_names.sql'),
    'utf8',
  );
  const body = sql
    .split('\n')
    .filter((l) => !/^\s*--/.test(l))
    .join('\n');
  test('one transaction, idempotent, additive, RLS on, nothing for anon / authenticated', () => {
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    expect((body.match(/'/g) || []).length % 2).toBe(0);
    expect(body).toContain('create table if not exists public.bwallet_paymail_x_holds (');
    expect(body).toContain('add column if not exists reserved_by');
    expect(body).toContain('alter table public.bwallet_paymail_x_holds enable row level security;');
    expect(body).toContain('revoke all on public.bwallet_paymail_x_holds from anon, authenticated;');
    expect(body).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b/i);
  });
  test('the table matches the 20261111 migration it re-states', () => {
    const orig = fs.readFileSync(
      path.join(import.meta.dir, '..', '..', 'migrations', '20261111_paymail_x_holds.sql'),
      'utf8',
    );
    const table = (s) => s.slice(s.indexOf('create table if not exists'), s.indexOf(');', s.indexOf('create table')));
    expect(table(sql)).toBe(table(orig));
  });
});
