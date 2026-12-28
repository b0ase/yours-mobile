import { describe, expect, test } from 'bun:test';
import crypto from 'crypto';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import pm from '../lib/paymail.js';
import rs from '../lib/paymailReserve.js';
import storeLib from '../lib/paymailStore.js';
import social from '../lib/social.js';
import np from '../lib/nameProof.js';

// Locally generated test keys, a throwaway seal key and made-up service secrets only: nothing real.
const AUD = 'test-client-id.apps.example';
const BADS = 'b'.repeat(40);
const BDRIVE = 'd'.repeat(40);
const ADMIN = 'admin-secret-for-tests-only';
const ENV = {
  PAYMAIL_DOMAIN: 'pay.test',
  NODE_ENV: 'test',
  SOCIAL_SEAL_KEY: 'ab'.repeat(32),
  GOOGLE_CLIENT_ID: AUD,
  PAYMAIL_RESERVE_SERVICE_KEYS: `bads=${BADS}, bdrivex=${BDRIVE}, weak=short`,
  PAYMAIL_ADMIN_SECRET: ADMIN,
};
const DAY = 86_400_000;

const rsa = (kid) => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const j = publicKey.export({ format: 'jwk' });
  return { kid, privateKey, pub: { kid, jwk: { kty: 'RSA', kid, n: j.n, e: j.e, alg: 'RS256' } } };
};
const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (k, claims) => {
  const input = `${enc({ alg: 'RS256', kid: k.kid })}.${enc(claims)}`;
  return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), k.privateKey).toString('base64url')}`;
};

const user = () => {
  const priv = PrivateKey.fromRandom();
  const wallet = new ProtoWallet(priv);
  const identityKey = priv.toPublicKey().toString();
  const sign = async (action, fields, timestamp = Date.now()) => {
    const all = { ...fields, nonce: crypto.randomBytes(16).toString('hex'), identityKey, timestamp: String(timestamp) };
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(pm.signedMessage(action, all), 'utf8'),
      protocolID: pm.SIGN_PROTOCOL,
      keyID: pm.SIGN_KEY_ID,
      counterparty: 'anyone',
    });
    const { identityKey: _k, timestamp: _t, ...f } = all;
    return { identityKey, timestamp, fields: f, signature: Utils.toHex(signature) };
  };
  return { identityKey, sign };
};

/**
 * An in-memory store with the database's rules: one live reservation per account and per name, a name in only one of
 * aliases / reservations (the guard triggers), and the claim RPC's all-or-nothing answer.
 */
const memStore = (clock) => {
  const aliases = new Map();
  const forwards = new Map();
  const reservations = new Map();
  const events = [];
  const iso = () => new Date(clock.t).toISOString();
  const liveRes = (name) =>
    [...reservations.values()].find(
      (r) =>
        r.name === name && !r.claimed_at && !r.released_at && Date.parse(r.last_activity_at) > clock.t - rs.HOLD_MS,
    );
  const putAlias = (row) => {
    if (aliases.has(row.alias) || liveRes(row.alias)) {
      const e = new Error('supabase 409');
      e.status = 409;
      throw e;
    }
    aliases.set(row.alias, { kind: 'plain', ...row });
  };
  return {
    aliases,
    forwards,
    reservations,
    events,
    putAlias,
    getAlias: async (a) => aliases.get(a) ?? null,
    getForward: async (a) => forwards.get(a) ?? null,
    deleteForward: async (a) => void forwards.delete(a),
    getBinding: async () => null,
    getAliasByKey: async (k) => [...aliases.values()].find((r) => r.identity_key === k && r.is_primary) ?? null,
    getAliasByKeyKind: async (k, kind) =>
      [...aliases.values()].find((r) => r.identity_key === k && r.kind === kind && r.is_primary) ?? null,
    listByKey: async (k) => [...aliases.values()].filter((r) => r.identity_key === k),
    insertAlias: async (row) => {
      putAlias({ is_primary: true, ...row });
      return aliases.get(row.alias);
    },
    recordNameEvent: async (r) => void events.push(r),
    deleteForeignBindings: async () => {},
    // Account delete (paymailStore.deleteNames): reservations this key claimed are released, then its names go.
    deleteNames: async (k) => {
      for (const r of reservations.values()) if (r.claimed_key === k && !r.released_at) r.released_at = iso();
      let n = 0;
      for (const [a, r] of aliases) if (r.identity_key === k) aliases.delete(a) && n++;
      return { deleted: true, aliases: n, payments: 0 };
    },
    countRecentPayments: async () => 0,
    insertPayment: async () => {
      throw new Error('a keyless name must never get a payment row');
    },
    // ---- reservations ----
    getLiveReservationByName: async (n) =>
      [...reservations.values()].find((r) => r.name === n && !r.claimed_at && !r.released_at) ?? null,
    getReservation: async (id) => reservations.get(id) ?? null,
    getReservationBySub: async (h) =>
      [...reservations.values()].find((r) => r.google_sub_hash === h && !r.released_at) ?? null,
    insertReservation: async (row) => {
      const vals = [...reservations.values()];
      if (vals.some((r) => r.google_sub_hash === row.google_sub_hash && !r.released_at)) return 'sub-taken';
      if (vals.some((r) => r.name === row.name && !r.claimed_at && !r.released_at)) return 'name-taken';
      if (aliases.has(row.name) || forwards.has(row.name)) return 'name-taken';
      const r = {
        id: crypto.randomUUID(),
        ...row,
        claimed_at: null,
        claimed_key: null,
        claimed_alias: null,
        released_at: null,
        last_activity_at: iso(),
        created_at: iso(),
      };
      reservations.set(r.id, r);
      return { ...r };
    },
    countServiceReservations: async (service, since) =>
      [...reservations.values()].filter((r) => r.service === service && r.created_at >= since).length,
    touchReservation: async (id, nowIso, stale) => {
      const r = reservations.get(id);
      if (!r || r.released_at || r.last_activity_at < stale) return null;
      r.last_activity_at = nowIso;
      return { ...r };
    },
    releaseReservation: async (id, stale, nowIso) => {
      const r = reservations.get(id);
      if (r && !r.claimed_at && !r.released_at && r.last_activity_at < stale) r.released_at = nowIso;
    },
    releaseStaleReservations: async (stale, nowIso) => {
      let n = 0;
      for (const r of reservations.values())
        if (!r.claimed_at && !r.released_at && r.last_activity_at < stale) {
          r.released_at = nowIso;
          n++;
        }
      return n;
    },
    claimReservation: async ({ id, subHash, identityKey, alias, primary, displayName, isNew }) => {
      const r = reservations.get(id);
      if (!r || r.released_at) return 'gone';
      if (r.google_sub_hash !== subHash) return 'wrong-account';
      if (r.claimed_at) return r.claimed_key === identityKey ? 'already' : 'claimed';
      if (!isNew) {
        const own = aliases.get(alias);
        if (!own || own.identity_key !== identityKey) return 'taken';
      }
      const before = { ...r };
      Object.assign(r, { claimed_at: iso(), claimed_key: identityKey, claimed_alias: alias });
      if (isNew) {
        try {
          putAlias({ alias, identity_key: identityKey, kind: 'plain', is_primary: primary, display_name: displayName });
        } catch {
          Object.assign(r, before);
          return 'taken';
        }
      }
      return 'ok';
    },
  };
};

const setup = (extra = {}) => {
  const clock = { t: Date.now() };
  const store = memStore(clock);
  const k = rsa('k1');
  const opnsCalls = [];
  const h = pm.makeHandlers({
    store,
    env: { ...ENV, ...(extra.env || {}) },
    now: () => clock.t,
    providerJwks: async () => [k.pub],
    // An OpNS name that would answer every handle: a reserved name must never fall back to it.
    opns: async (alias) => {
      opnsCalls.push(alias);
      return { identityKey: '02' + 'ee'.repeat(32), displayName: 'opns' };
    },
  });
  const svc = { serviceKey: BADS };
  const reserve = (googleSub, displayName, ctx = svc) => h.reserve({}, { googleSub, displayName }, ctx);
  /** A Continue with Google ticket for `wallet`, for Google account `sub`, its ID token's nonce bound to `nonceKey`. */
  const ticket = (wallet, sub = 'g-1', nonceKey = wallet.identityKey, proofKey = wallet.identityKey) => {
    const t = Math.floor(clock.t / 1000);
    const idToken = jwt(k, {
      iss: 'https://accounts.google.com',
      aud: AUD,
      sub,
      email: 'someone@example.com',
      email_verified: true,
      nonce: np.proofNonce(nonceKey),
      iat: t,
      exp: t + 3600,
    });
    return {
      ticket: social.seal(
        {
          p: 'google',
          id: sub,
          name: 'someone@example.com',
          vh: social.sha256Hex('s3cret'),
          e: clock.t + 60_000,
          it: idToken,
          pk: proofKey,
        },
        { ...ENV },
      ),
      secret: 's3cret',
    };
  };
  const claim = async (wallet, fields = {}, sub = 'g-1', t) => ({
    ...(await wallet.sign('reserve-claim', fields, clock.t)),
    ...(t || ticket(wallet, sub)),
  });
  return { clock, store, h, k, reserve, ticket, claim, svc, opnsCalls };
};

describe('name from the Google display name', () => {
  test('lower-case, accents stripped, spaces to -, symbols dropped, repeats collapsed', () => {
    expect(rs.nameBase('Zoë Ångström')).toBe('zoe-angstrom');
    expect(rs.nameBase('  José   María!! ')).toBe('jose-maria');
    expect(rs.nameBase('Dr. Jane O’Neil-Smith')).toBe('dr-jane-oneil-smith');
    expect(rs.nameBase('a -- b')).toBe('a-b');
    expect(rs.nameBase('李小龍')).toBe('');
    expect(rs.nameBase('')).toBe('');
  });
  test('never the email: a display name holding an address gives nothing', () => {
    expect(rs.nameBase('jane.doe@gmail.com')).toBe('');
  });
  test('32 characters at most, suffixes included, never ending in -', () => {
    const long = 'Bartholomew Maximilian Fitzgerald Wolfeschlegel';
    const c = [...rs.nameCandidates(long, () => 123456)];
    for (const n of c) {
      expect(n.length).toBeLessThanOrEqual(32);
      expect(n).toMatch(/^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/);
    }
    expect(c[1].endsWith('-2')).toBe(true);
  });
  test('base, base-2 … then a neutral friend-<n>; an empty name goes straight to friend-<n>', () => {
    const c = [...rs.nameCandidates('Bob Smith', () => 424242)];
    expect(c.slice(0, 3)).toEqual(['bob-smith', 'bob-smith-2', 'bob-smith-3']);
    expect(c.at(-1)).toBe('friend-424242');
    expect([...rs.nameCandidates('', () => 111111)][0]).toBe('friend-111111');
  });
});

describe('service keys', () => {
  test('a configured key names its service; a wrong, missing or short (<32) secret is refused', () => {
    expect(rs.serviceFor(BADS, ENV)).toBe('bads');
    expect(rs.serviceFor(BDRIVE, ENV)).toBe('bdrivex');
    expect(rs.serviceFor('short', ENV)).toBeNull();
    expect(rs.serviceFor('x'.repeat(40), ENV)).toBeNull();
    expect(rs.serviceFor('', ENV)).toBeNull();
    expect(rs.serviceFor(BADS, {})).toBeNull();
  });
});

describe('reserve / touch / resolve (services)', () => {
  test('needs the service key', async () => {
    const { reserve } = setup();
    expect((await reserve('g-1', 'Jane Doe', {}))[0]).toBe(401);
    expect((await reserve('g-1', 'Jane Doe', { serviceKey: 'nope' }))[0]).toBe(401);
  });
  test('reserves $name@domain with no key; asking again for the same account answers the same one', async () => {
    const { reserve, store } = setup();
    const [s, out] = await reserve('g-1', 'Jane Doe');
    expect(s).toBe(200);
    expect(out).toMatchObject({
      name: 'jane-doe',
      handle: '$jane-doe',
      paymail: 'jane-doe@pay.test',
      status: 'reserved',
      identityKey: null,
    });
    expect(out.reservationId).toMatch(rs.ID_RE);
    const [, again] = await reserve('g-1', 'Someone Else');
    expect(again.reservationId).toBe(out.reservationId);
    expect(again.name).toBe('jane-doe');
    // Stored: the hashed account, the name, the service. No email, display name or key.
    const row = store.reservations.get(out.reservationId);
    expect(row.google_sub_hash).toBe(rs.subHash('g-1'));
    expect(JSON.stringify(row)).not.toContain('g-1');
    expect(JSON.stringify(row)).not.toMatch(/Jane|@/);
  });
  test('a taken name (registered, forwarding or reserved) moves on to -2, -3', async () => {
    const { reserve, store } = setup();
    store.putAlias({ alias: 'jane-doe', identity_key: '02' + 'aa'.repeat(32), is_primary: true });
    expect((await reserve('g-1', 'Jane Doe'))[1].name).toBe('jane-doe-2');
    expect((await reserve('g-2', 'Jane Doe'))[1].name).toBe('jane-doe-3');
    store.forwards.set('jane-doe-4', { from_alias: 'jane-doe-4', to_alias: 'x', identity_key: '02' + 'aa'.repeat(32) });
    expect((await reserve('g-3', 'Jane Doe'))[1].name).toBe('jane-doe-5');
  });
  test('short (priced) names are skipped; an empty display name gets friend-<n>', async () => {
    const { reserve } = setup();
    const [, al] = await reserve('g-1', 'Al');
    expect(al.name.length).toBeGreaterThanOrEqual(5);
    expect(al.name.startsWith('al-')).toBe(true);
    const [, none] = await reserve('g-2', '');
    expect(none.name).toMatch(/^friend-\d{6}$/);
    const [, email] = await reserve('g-3', 'jane@example.com');
    expect(email.name).toMatch(/^friend-\d{6}$/);
  });
  test('reserved words are never handed out', async () => {
    const { reserve } = setup();
    const [, out] = await reserve('g-1', 'Admin');
    expect(out.name).not.toBe('admin');
  });
  test('a daily cap per service', async () => {
    const { reserve } = setup({ env: { PAYMAIL_RESERVE_PER_SERVICE_DAY: '2' } });
    expect((await reserve('g-1', 'Ann Apple'))[0]).toBe(200);
    expect((await reserve('g-2', 'Ben Brown'))[0]).toBe(200);
    expect((await reserve('g-3', 'Cat Clark'))[0]).toBe(429);
    // Asking again for an account that already has one is not a new reservation.
    expect((await reserve('g-1', 'Ann Apple'))[0]).toBe(200);
    // Another service has its own cap.
    expect((await reserve('g-3', 'Cat Clark', { serviceKey: BDRIVE }))[0]).toBe(200);
  });
  test('touch keeps it held; resolve answers null until claimed', async () => {
    const { reserve, h, svc, clock, store } = setup();
    const [, r] = await reserve('g-1', 'Jane Doe');
    clock.t += 10 * DAY;
    const [ts, touched] = await h['reserve-touch']({}, { reservationId: r.reservationId }, svc);
    expect(ts).toBe(200);
    expect(touched.lastActivityAt).toBe(new Date(clock.t).toISOString());
    expect(store.reservations.get(r.reservationId).last_activity_at).toBe(new Date(clock.t).toISOString());
    const [rs1, res] = await h['reserve-resolve']({}, { reservationId: r.reservationId }, svc);
    expect(rs1).toBe(200);
    expect(res.identityKey).toBeNull();
    expect(res.status).toBe('reserved');
    expect((await h['reserve-resolve']({}, { reservationId: 'nope' }, svc))[0]).toBe(400);
    expect((await h['reserve-resolve']({}, { reservationId: crypto.randomUUID() }, svc))[0]).toBe(404);
    expect((await h['reserve-touch']({}, { reservationId: r.reservationId }, {}))[0]).toBe(401);
    expect((await h['reserve-resolve']({}, { reservationId: r.reservationId }, {}))[0]).toBe(401);
  });
});

describe('a keyless name answers "not set up yet"', () => {
  test('pki, verify, profile, ord, p2p, receive and lookup: 404 not-active, no key, no outputs, no OpNS', async () => {
    const { reserve, h, opnsCalls } = setup();
    await reserve('g-1', 'Jane Doe');
    const handle = 'jane-doe@pay.test';
    const answers = [
      await h.pki({ handle }),
      await h.verify({ handle, pubkey: '02' + 'ee'.repeat(32) }),
      await h.profile({ handle }),
      await h.ord({ handle }),
      await h.p2pDestination({ handle }, { satoshis: 1000 }),
      await h.receive({ handle }, { reference: 'a'.repeat(32), hex: '00' }),
      await h.lookup({ alias: 'jane-doe' }),
      await h.lookup({ handle: '$jane-doe' }),
    ];
    for (const [s, body] of answers) {
      expect(s).toBe(404);
      expect(body).toEqual(pm.NOT_ACTIVE);
      expect(JSON.stringify(body)).not.toMatch(/pubkey|outputs|identity|script/i);
    }
    expect(opnsCalls).toEqual([]);
    // A name no one has still falls through to OpNS (unchanged).
    expect((await h.pki({ handle: 'nobody-here@pay.test' }))[0]).toBe(200);
  });
  test('the name is taken to everyone else: available, register, names-add', async () => {
    const { reserve, h, store } = setup();
    await reserve('g-1', 'Jane Doe');
    const [, av] = await h.available({ alias: 'jane-doe' });
    expect(av.status).toBe('taken');
    const other = user();
    const [rs1, reg] = await h.register({}, await other.sign('register', { alias: 'jane-doe' }));
    expect([rs1, reg.error]).toEqual([409, 'That name is taken']);
    store.putAlias({ alias: 'main-name', identity_key: other.identityKey, is_primary: true });
    const [rs2, add] = await h['names-add']({}, await other.sign('names-add', { alias: 'jane-doe' }));
    expect([rs2, add.error]).toEqual([409, 'That name is taken']);
    expect(store.aliases.has('jane-doe')).toBe(false);
  });
});

describe('claim (the wallet proves the same Google account)', () => {
  test('keeps the reserved name: free, a first claim (not a rename), the key bound, the name live', async () => {
    const { reserve, h, claim, svc, store } = setup();
    const [, r] = await reserve('g-1', 'Jane Doe');
    const w = user();
    const [s, out] = await h['reserve-claim']({}, await claim(w));
    expect(s).toBe(200);
    expect(out).toMatchObject({ reservationId: r.reservationId, paymail: 'jane-doe@pay.test', pubkey: w.identityKey });
    expect(store.aliases.get('jane-doe')).toMatchObject({ identity_key: w.identityKey, is_primary: true });
    expect(store.events).toEqual([{ identity_key: w.identityKey, alias: 'jane-doe', kind: 'claim', ip_hash: null }]);
    const [ps, pki] = await h.pki({ handle: 'jane-doe@pay.test' });
    expect(ps).toBe(200);
    expect(pki.pubkey).toBe(w.identityKey);
    const [, res] = await h['reserve-resolve']({}, { reservationId: r.reservationId }, svc);
    expect(res).toMatchObject({ status: 'claimed', identityKey: w.identityKey, name: 'jane-doe' });
    // Claiming again from the same wallet is fine; the name is already its own.
    const [s2, again] = await h['reserve-claim']({}, await claim(w));
    expect(s2).toBe(200);
    expect(again.already).toBe(true);
  });
  test('picks another free name instead; the reserved one is freed', async () => {
    const { reserve, h, claim, svc, store } = setup();
    const [, r] = await reserve('g-1', 'Jane Doe');
    const w = user();
    const [s, out] = await h['reserve-claim']({}, await claim(w, { alias: 'janie-d' }));
    expect(s).toBe(200);
    expect(out.paymail).toBe('janie-d@pay.test');
    expect(store.aliases.get('janie-d').identity_key).toBe(w.identityKey);
    expect((await h.available({ alias: 'jane-doe' }))[1].status).toBe('free');
    expect((await h['reserve-resolve']({}, { reservationId: r.reservationId }, svc))[1].name).toBe('janie-d');
  });
  test('another name must be free and 5+ characters', async () => {
    const { reserve, h, claim, store } = setup();
    await reserve('g-1', 'Jane Doe');
    await reserve('g-2', 'Bob Smith');
    store.putAlias({ alias: 'taken-one', identity_key: '02' + 'aa'.repeat(32), is_primary: true });
    const w = user();
    expect((await h['reserve-claim']({}, await claim(w, { alias: 'jan' })))[0]).toBe(400);
    expect((await h['reserve-claim']({}, await claim(w, { alias: 'taken-one' })))[0]).toBe(409);
    expect((await h['reserve-claim']({}, await claim(w, { alias: 'bob-smith' })))[0]).toBe(409);
    expect((await h['reserve-claim']({}, await claim(w, { alias: 'jane.x' })))[0]).toBe(400);
    expect(store.aliases.has('jan')).toBe(false);
  });
  test('a wallet that already has a name may keep it (the reservation is marked claimed)', async () => {
    const { reserve, h, claim, svc, store } = setup();
    const [, r] = await reserve('g-1', 'Jane Doe');
    const w = user();
    store.putAlias({ alias: 'my-old-name', identity_key: w.identityKey, is_primary: true });
    const [s, out] = await h['reserve-claim']({}, await claim(w, { alias: 'my-old-name' }));
    expect(s).toBe(200);
    expect(out.kept).toBe(true);
    expect(store.events).toEqual([]);
    expect((await h['reserve-resolve']({}, { reservationId: r.reservationId }, svc))[1]).toMatchObject({
      status: 'claimed',
      identityKey: w.identityKey,
      name: 'my-old-name',
    });
    expect((await h.available({ alias: 'jane-doe' }))[1].status).toBe('free');
  });
  test('a different Google account claims nothing', async () => {
    const { reserve, h, claim, store } = setup();
    await reserve('g-1', 'Jane Doe');
    const w = user();
    const [s] = await h['reserve-claim']({}, await claim(w, {}, 'g-999'));
    expect(s).toBe(404);
    expect(store.aliases.size).toBe(0);
  });
  test("another wallet can't use someone's Google sign-in (ticket and ID-token nonce are bound to the key)", async () => {
    const { reserve, h, ticket, clock, store } = setup();
    await reserve('g-1', 'Jane Doe');
    const owner = user();
    const thief = user();
    // The owner's ticket, presented by the thief.
    const stolen = ticket(owner, 'g-1');
    const [s1] = await h['reserve-claim']({}, { ...(await thief.sign('reserve-claim', {}, clock.t)), ...stolen });
    expect(s1).toBe(403);
    // A ticket started for the thief whose ID token nonce is the owner's key.
    const mixed = ticket(thief, 'g-1', owner.identityKey);
    const [s2] = await h['reserve-claim']({}, { ...(await thief.sign('reserve-claim', {}, clock.t)), ...mixed });
    expect(s2).toBe(403);
    // No Google sign-in at all.
    const [s3] = await h['reserve-claim']({}, await thief.sign('reserve-claim', {}, clock.t));
    expect(s3).toBe(401);
    expect(store.aliases.size).toBe(0);
  });
  test('a bad signature or a replayed request fails', async () => {
    const { reserve, h, claim, store } = setup();
    await reserve('g-1', 'Jane Doe');
    const w = user();
    const body = await claim(w);
    expect((await h['reserve-claim']({}, { ...body, signature: 'ab'.repeat(35) }))[0]).toBe(401);
    expect((await h['reserve-claim']({}, body))[0]).toBe(200);
    const [rs1, replay] = await h['reserve-claim']({}, body);
    expect(rs1).toBe(401);
    expect(replay.error).toMatch(/already used/);
    expect(store.aliases.size).toBe(1);
  });
  test('once claimed by one wallet, another wallet with the same Google account is refused', async () => {
    const { reserve, h, claim, store } = setup();
    await reserve('g-1', 'Jane Doe');
    const a = user();
    const b = user();
    expect((await h['reserve-claim']({}, await claim(a)))[0]).toBe(200);
    expect((await h['reserve-claim']({}, await claim(b)))[0]).toBe(409);
    expect(store.aliases.get('jane-doe').identity_key).toBe(a.identityKey);
  });
  test('reserve-mine shows the wallet its reserved name', async () => {
    const { reserve, h, ticket, clock } = setup();
    await reserve('g-1', 'Jane Doe');
    const w = user();
    const [s, out] = await h['reserve-mine'](
      {},
      {
        ...(await w.sign('reserve-mine', {}, clock.t)),
        ...ticket(w, 'g-1'),
      },
    );
    expect(s).toBe(200);
    expect(out).toMatchObject({ name: 'jane-doe', status: 'reserved', identityKey: null });
    const [s2] = await h['reserve-mine']({}, { ...(await w.sign('reserve-mine', {}, clock.t)), ...ticket(w, 'g-2') });
    expect(s2).toBe(404);
  });
});

describe('release after 12 months without activity', () => {
  test('the sweep releases what ran out, once (idempotent); admin only', async () => {
    const { reserve, h, svc, clock } = setup();
    const [, a] = await reserve('g-1', 'Jane Doe');
    clock.t += 200 * DAY;
    const [, b] = await reserve('g-2', 'Bob Smith');
    clock.t += 200 * DAY; // a: 400 days idle, b: 200 days
    expect((await h['reserve-sweep']({}, {}, {}))[0]).toBe(401);
    expect((await h['reserve-sweep']({}, {}, { adminSecret: 'wrong-secret-wrong-secret' }))[0]).toBe(401);
    expect(await h['reserve-sweep']({}, {}, { adminSecret: ADMIN })).toEqual([200, { released: 1 }]);
    expect(await h['reserve-sweep']({}, {}, { adminSecret: ADMIN })).toEqual([200, { released: 0 }]);
    expect((await h['reserve-resolve']({}, { reservationId: a.reservationId }, svc))[1].status).toBe('released');
    expect((await h['reserve-resolve']({}, { reservationId: b.reservationId }, svc))[1].status).toBe('reserved');
    // The name is free again, and touch can't bring a released one back.
    expect((await h.available({ alias: 'jane-doe' }))[1].status).toBe('free');
    expect((await h['reserve-touch']({}, { reservationId: a.reservationId }, svc))[0]).toBe(404);
    // The same Google account can be given a new reservation.
    const [, again] = await reserve('g-1', 'Jane Doe');
    expect(again.reservationId).not.toBe(a.reservationId);
  });
  test('a purchase (touch) restarts the 12 months; a stale one is released when read', async () => {
    const { reserve, h, svc, clock, claim } = setup();
    const [, a] = await reserve('g-1', 'Jane Doe');
    clock.t += 300 * DAY;
    await h['reserve-touch']({}, { reservationId: a.reservationId }, svc);
    clock.t += 300 * DAY;
    expect((await h.pki({ handle: 'jane-doe@pay.test' }))[1]).toEqual(pm.NOT_ACTIVE);
    clock.t += 100 * DAY;
    // Now 400 days idle: the lookup itself lets it go, and a late claim finds nothing.
    expect((await h.pki({ handle: 'jane-doe@pay.test' }))[1]).not.toEqual(pm.NOT_ACTIVE);
    expect((await h['reserve-claim']({}, await claim(user())))[0]).toBe(404);
  });
});

describe('a claimed reservation answers with the name as it stands now (security review, 19 Dec 2026)', () => {
  const claimed = async () => {
    const t = setup();
    const [, r] = await t.reserve('g-1', 'Jane Doe');
    const w = user();
    expect((await t.h['reserve-claim']({}, await t.claim(w)))[0]).toBe(200);
    const resolve = async () => (await t.h['reserve-resolve']({}, { reservationId: r.reservationId }, t.svc))[1];
    return { ...t, r, w, resolve };
  };
  const stranger = '02' + 'cc'.repeat(32);

  test('after a rename it answers the new name, never the old one a stranger took', async () => {
    const { store, w, resolve, reserve } = await claimed();
    // Renamed away; the old name was later released and taken by someone else.
    store.aliases.delete('jane-doe');
    store.putAlias({ alias: 'jane-new', identity_key: w.identityKey, is_primary: true });
    store.putAlias({ alias: 'jane-doe', identity_key: stranger, is_primary: true });
    expect(await resolve()).toMatchObject({
      name: 'jane-new',
      paymail: 'jane-new@pay.test',
      identityKey: w.identityKey,
      status: 'claimed',
    });
    expect((await reserve('g-1', 'Jane Doe'))[1].paymail).toBe('jane-new@pay.test');
  });

  test('a wallet with no name left: no name at all, still never the stranger’s', async () => {
    const { store, w, resolve } = await claimed();
    store.aliases.delete('jane-doe');
    store.putAlias({ alias: 'jane-doe', identity_key: stranger, is_primary: true });
    const out = await resolve();
    expect(out).toMatchObject({ name: null, handle: null, paymail: null, identityKey: w.identityKey });
  });

  test('account delete releases the reservation; the re-taken name is never reported; the account can reserve again', async () => {
    const { h, w, clock, store, resolve, reserve, r, claim } = await claimed();
    const del = await w.sign('delete', { confirm: 'DELETE' }, clock.t);
    expect((await h.delete({}, del))[0]).toBe(200);
    expect(await resolve()).toMatchObject({ status: 'released', name: null, paymail: null, identityKey: null });
    store.putAlias({ alias: 'jane-doe', identity_key: stranger, is_primary: true });
    expect((await resolve()).paymail).toBeNull();
    const [, again] = await reserve('g-1', 'Jane Doe');
    expect(again.reservationId).not.toBe(r.reservationId);
    expect(again.name).toBe('jane-doe-2');
    // The old wallet's ticket can't claim the old (released) reservation; it finds the new one, keyless.
    expect(
      (await h['reserve-resolve']({}, { reservationId: again.reservationId }, { serviceKey: BADS }))[1],
    ).toMatchObject({ status: 'reserved', identityKey: null });
    const w2 = user();
    const [cs, c] = await h['reserve-claim']({}, await claim(w2));
    expect(cs).toBe(200);
    expect(c.paymail).toBe('jane-doe-2@pay.test');
  });

  test('claiming again from the same wallet answers the current name', async () => {
    const { store, w, h, claim } = await claimed();
    store.aliases.delete('jane-doe');
    store.putAlias({ alias: 'jane-new', identity_key: w.identityKey, is_primary: true });
    const [s, out] = await h['reserve-claim']({}, await claim(w));
    expect(s).toBe(200);
    expect(out).toMatchObject({ already: true, paymail: 'jane-new@pay.test' });
  });
});

/** A fake PostgREST: records every call; `respond` decides the answer. */
const fakeFetch = (respond = () => [200, []]) => {
  const calls = [];
  const f = async (url, init = {}) => {
    const call = { url: decodeURIComponent(String(url)), method: init.method || 'GET', body: init.body };
    calls.push(call);
    const [status, json] = respond(call);
    return {
      ok: status < 300,
      status,
      text: async () => (json === undefined ? '' : JSON.stringify(json)),
      headers: { get: () => null },
    };
  };
  return { f, calls };
};
const SENV = { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'test-key' };

describe('paymailStore: reservations', () => {
  test('insert is a plain POST; the database names which rule refused it', async () => {
    const { f, calls } = fakeFetch(() => [201, [{ id: 'x', name: 'jane-doe' }]]);
    const s = storeLib.supabaseStore(SENV, f);
    expect(await s.insertReservation({ google_sub_hash: 'a'.repeat(64), name: 'jane-doe', service: 'bads' })).toEqual({
      id: 'x',
      name: 'jane-doe',
    });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).not.toContain('on_conflict');
    const sub = storeLib.supabaseStore(
      SENV,
      fakeFetch(() => [409, { code: '23505', message: 'duplicate key ... "bwallet_paymail_reservations_live_sub"' }]).f,
    );
    expect(await sub.insertReservation({})).toBe('sub-taken');
    const name = storeLib.supabaseStore(
      SENV,
      fakeFetch(() => [409, { code: '23505', details: 'Key (name)=(jane-doe) is a registered name.' }]).f,
    );
    expect(await name.insertReservation({})).toBe('name-taken');
  });
  test('the claim is one RPC; a name clash answers "taken"', async () => {
    const { f, calls } = fakeFetch(() => [200, 'ok']);
    const s = storeLib.supabaseStore(SENV, f);
    const key = '02' + 'AB'.repeat(32);
    expect(
      await s.claimReservation({
        id: 'id',
        subHash: 'h',
        identityKey: key,
        alias: 'jane-doe',
        primary: true,
        displayName: 'Jane',
        isNew: true,
      }),
    ).toBe('ok');
    expect(calls[0].url).toBe('https://db.test/rest/v1/rpc/bwallet_claim_reservation');
    expect(JSON.parse(calls[0].body)).toEqual({
      p_id: 'id',
      p_sub_hash: 'h',
      p_key: key.toLowerCase(),
      p_alias: 'jane-doe',
      p_primary: true,
      p_display_name: 'Jane',
      p_new: true,
    });
    const clash = storeLib.supabaseStore(
      SENV,
      fakeFetch(() => [409, { code: '23505', details: 'Key (alias)=(jane-doe) is held by a reservation.' }]).f,
    );
    expect(await clash.claimReservation({ identityKey: key })).toBe('taken');
  });
  test('deleting one name or all of them is one RPC, with what was agreed to; no function yet deletes nothing', async () => {
    const key = '02' + 'AB'.repeat(32);
    const done = { deleted: true, aliases: 1, payments: 2 };
    const { f, calls } = fakeFetch(() => [200, done]);
    const s = storeLib.supabaseStore(SENV, f);
    expect(await s.deleteNames(key)).toEqual(done);
    await s.deleteNames(key, { alias: 'ann', agreed: { satoshis: 5, references: ['a'] } });
    expect(calls.map((c) => [c.method, c.url])).toEqual(
      Array(2).fill(['POST', 'https://db.test/rest/v1/rpc/bwallet_delete_paymail']),
    );
    expect(calls.map((c) => JSON.parse(c.body))).toEqual([
      {
        p_key: key.toLowerCase(),
        p_alias: null,
        p_agreed: null,
        p_agreed_satoshis: null,
      },
      {
        p_key: key.toLowerCase(),
        p_alias: 'ann',
        p_agreed: ['a'],
        p_agreed_satoshis: 5,
      },
    ]);
    await expect(s.deleteNames('')).rejects.toThrow();
    const pre = fakeFetch(() => [404, { code: 'PGRST202' }]);
    expect(await storeLib.supabaseStore(SENV, pre.f).deleteNames(key)).toEqual({
      deleted: false,
      reason: 'unavailable',
    });
    expect(pre.calls.length).toBe(1);
    const down = fakeFetch(() => [500, { code: 'XX000' }]);
    await expect(storeLib.supabaseStore(SENV, down.f).deleteNames(key)).rejects.toThrow();
    expect(down.calls.length).toBe(1);
  });

  test('history is what a wallet has and what was set aside when its names went: the same rows, each once', async () => {
    const row = (n, more) => ({ reference: `r${n}`, txid: `t${n}`, received_at: `2026-12-0${n}T00:00:00Z`, ...more });
    const own = [row(2), row(4)];
    let kept = [200, [row(1), row(4), row(5)]]; // r4 was moved between the two looks
    const { f, calls } = fakeFetch((c) => (c.url.includes('/bwallet_paymail_set_aside?') ? kept : [200, own]));
    const s = storeLib.supabaseStore(SENV, f);
    expect((await s.listHistory('k')).map((r) => r.reference)).toEqual(['r1', 'r2', 'r4', 'r5']);
    // What a wallet has is read first, so a payment moved meanwhile is seen twice, never not at all.
    expect(calls.map((c) => c.url.split('?')[0].split('/').pop())).toEqual([
      'bwallet_paymail_payments',
      'bwallet_paymail_set_aside',
    ]);
    for (const c of calls) {
      expect(c.url).toContain('identity_key=eq.k&status=in.(received,collected)');
      expect(c.url).toContain('limit=500');
    }
    kept = [404, { code: 'PGRST205' }]; // before the migration
    expect(await s.listHistory('k')).toEqual(own);
    kept = [500, { code: 'XX000' }]; // never "that is all" when it can't tell
    await expect(s.listHistory('k')).rejects.toThrow();
  });

  test('held deliveries: a few, and one is received only while it is still pending with that transaction', async () => {
    const hit = fakeFetch(() => [200, [{ reference: 'r' }]]);
    const s = storeLib.supabaseStore(SENV, hit.f);
    await s.listHeld('k');
    await s.listHeld('k', 'ann');
    expect(await s.receiveHeld('r', 'aa', 'T')).toBe(true);
    const at = 'https://db.test/rest/v1/bwallet_paymail_payments?';
    const rest = 'status=eq.pending&txid=not.is.null&select=reference,txid&order=created_at.desc&limit=30';
    expect(hit.calls.map((c) => [c.method ?? 'GET', c.url])).toEqual([
      ['GET', `${at}identity_key=eq.k&${rest}`],
      ['GET', `${at}identity_key=eq.k&alias=eq.ann&${rest}`],
      ['PATCH', `${at}reference=eq.r&status=eq.pending&txid=eq.aa&select=reference`],
    ]);
    expect(JSON.parse(hit.calls[2].body)).toEqual({ status: 'received', received_at: 'T' });
    expect(await storeLib.supabaseStore(SENV, fakeFetch(() => [200, []]).f).receiveHeld('r', 'aa', 'T')).toBe(false);
  });

  test('a write to a payment that is gone fails, so a delivery to it is never answered as received', async () => {
    const hit = fakeFetch(() => [200, [{ reference: 'r' }]]);
    await storeLib.supabaseStore(SENV, hit.f).updatePayment('r', { status: 'collected' });
    expect([hit.calls[0].method, hit.calls[0].url, hit.calls[0].body]).toEqual([
      'PATCH',
      'https://db.test/rest/v1/bwallet_paymail_payments?reference=eq.r&select=reference',
      '{"status":"collected"}',
    ]);
    await expect(storeLib.supabaseStore(SENV, fakeFetch(() => [200, []]).f).updatePayment('r', {})).rejects.toThrow(
      'gone',
    );
  });

  test('the name read is null before the migration; touch and release are filtered PATCHes', async () => {
    const missing = storeLib.supabaseStore(SENV, fakeFetch(() => [404, { code: 'PGRST205' }]).f);
    expect(await missing.getLiveReservationByName('jane-doe')).toBeNull();
    const { f, calls } = fakeFetch((c) => [200, c.method === 'PATCH' ? [{ id: 'a' }, { id: 'b' }] : []]);
    const s = storeLib.supabaseStore(SENV, f);
    await s.touchReservation('id', '2026-12-19T00:00:00.000Z', '2025-12-19T00:00:00.000Z');
    expect(calls[0].url).toContain('released_at=is.null');
    expect(calls[0].url).toContain('last_activity_at=gte.2025-12-19');
    expect(await s.releaseStaleReservations('2025-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')).toBe(2);
    expect(calls[1].url).toContain('claimed_at=is.null&released_at=is.null&last_activity_at=lt.2025-12-19');
    // Reads never ask for more than the listed columns.
    await s.getReservation('id');
    expect(calls[2].url).toContain('select=id,name,service,');
  });
});
