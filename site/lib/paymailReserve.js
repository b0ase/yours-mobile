// Quiet-wallet paymail reservations (owner, 19 Dec 2026). migrations/20261219_paymail_reservations.sql.
//
// People who buy from our other services (bAdvertisingX first, then bDriveX, bVideoX) sign in with Google and may pay
// by card without ever opening bWalletX. Their account still gets a bWalletX name: `name@bwalletx.com`, shown `$name`,
// RESERVED for their Google account. THE SERVER NEVER MAKES OR HOLDS A KEY: a reservation has no identity key at all.
// The key is made on the person's own device the first time they open bWalletX; they prove the same Google account
// there and the name is bound to that key (reserve-claim). Until then every paymail lookup of the name answers
// "not set up yet" (404 not-active): no key, no outputs, no fallback (paymail.js publicAlias).
//
//   reserve          service  {googleSub, displayName} → {reservationId, name, paymail, handle, status, identityKey}
//                             One live reservation per Google account (idempotent: the same answer again).
//   reserve-touch    service  {reservationId} → last_activity_at = now (each purchase keeps the name held).
//   reserve-resolve  service  {reservationId} → {status, identityKey: the wallet's key, or null until claimed}.
//   reserve-mine     wallet   signed + Google ticket → the reservation of that Google account, if any.
//   reserve-claim    wallet   signed + Google ticket → keep the reserved name or pick another; bound to this key.
//   reserve-sweep    admin    releases reservations unclaimed for 12 months after their last activity.
//
// The name comes from the Google DISPLAY name only (never the email): see nameBase. Only its sha256-hashed Google
// account id (as bwallet_social_links stores it) and the generated name are kept; the display name is never stored.
//
// Service keys (env PAYMAIL_RESERVE_SERVICE_KEYS, Vercel only, never in git): `service=secret` pairs, comma-separated,
// e.g. `bads=<random 32+ chars>,bdrivex=<…>`. A caller sends its secret in the x-service-key header; the service name
// comes from WHICH secret matched, never from the request. Each service may create PAYMAIL_RESERVE_PER_SERVICE_DAY
// reservations per 24 hours (default 500). Unset = every service call is refused.
'use strict';
const crypto = require('crypto');

/** A reservation nobody claims is released this long after its last activity (owner: 12 months). */
const HOLD_MS = 365 * 24 * 60 * 60 * 1000;
const PER_SERVICE_DAY = 500;
const SERVICE_RE = /^[a-z0-9-]{1,32}$/;
/** Google's `sub`: up to 255 printable ASCII characters (in practice 21 digits). Hashed before it is kept. */
const SUB_RE = /^[\x21-\x7e]{1,255}$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIN_SECRET = 32;
const MAX_ALIAS = 32;
/** base, base-2 … base-SUFFIXES, then a few neutral fallbacks. */
const SUFFIXES = 12;
const FALLBACK_TRIES = 6;

/** The account id as kept: sha256('google:' + sub), the same as bwallet_social_links.account (lib/socialLinks.js). */
const subHash = (sub) => crypto.createHash('sha256').update(`google:${sub}`, 'utf8').digest('hex');

/**
 * The name part of a Google DISPLAY name: lower case, accents stripped (NFKD), spaces → '-', anything else dropped,
 * repeated '-' collapsed, no '-' at the ends. '' when nothing usable is left, or when the "display name" is really an
 * email address (never a name built from an email).
 */
function nameBase(display, max = MAX_ALIAS) {
  const s = String(display ?? '');
  if (s.includes('@')) return '';
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

/** `base` with `-n`, cut so the whole stays within 32 characters. */
const withSuffix = (base, n) => {
  const tail = `-${n}`;
  const head = base.slice(0, MAX_ALIAS - tail.length).replace(/-+$/g, '');
  return head ? `${head}${tail}` : '';
};

/**
 * The names to try for a display name, in order: `richard-boase`, `richard-boase-2`, … then `friend-<n>` (random n).
 * An empty base goes straight to the fallbacks. `rand()` is injectable for tests.
 */
function* nameCandidates(display, rand = () => crypto.randomInt(100000, 1000000)) {
  const base = nameBase(display);
  if (base) {
    yield base;
    for (let n = 2; n <= SUFFIXES; n++) {
      const c = withSuffix(base, n);
      if (c) yield c;
    }
  }
  for (let i = 0; i < FALLBACK_TRIES; i++) yield `friend-${rand()}`;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
/**
 * Which service a secret belongs to, or null. Every configured secret is compared in constant time (no early exit),
 * so timing says nothing about which one, or how much, matched. Secrets shorter than 32 characters are ignored.
 */
function serviceFor(given, env = process.env) {
  const got = String(given || '');
  if (!got) return null;
  const g = sha(got);
  let found = null;
  for (const pair of String(env.PAYMAIL_RESERVE_SERVICE_KEYS || '').split(',')) {
    const at = pair.indexOf('=');
    if (at < 1) continue;
    const name = pair.slice(0, at).trim().toLowerCase();
    const secret = pair.slice(at + 1).trim();
    if (!SERVICE_RE.test(name) || secret.length < MIN_SECRET) continue;
    if (crypto.timingSafeEqual(sha(secret), g) && !found) found = name;
  }
  return found;
}

const iso = (ms) => new Date(ms).toISOString();
/** Unclaimed, not released, and not past 12 months since its last activity. */
const isLive = (r, nowMs) =>
  !!r && !r.claimed_at && !r.released_at && Date.parse(r.last_activity_at || r.created_at) > nowMs - HOLD_MS;
/** Unclaimed and past its 12 months but not marked released yet (the sweep, or the next read, releases it). */
const isStale = (r, nowMs) =>
  !!r && !r.claimed_at && !r.released_at && !(Date.parse(r.last_activity_at || r.created_at) > nowMs - HOLD_MS);

/**
 * `live(alias)`: the live (keyless, unclaimed) reservation of a name, or null. One that ran out is released on the
 * way (idempotent). Before the migration runs the store has no reservations: always null.
 */
function makeReservationReader(store, now) {
  return async function live(alias) {
    if (!store.getLiveReservationByName) return null;
    const r = await store.getLiveReservationByName(alias);
    if (!r) return null;
    if (isStale(r, now())) {
      await store.releaseReservation?.(r.id, iso(now() - HOLD_MS), iso(now())).catch(() => {});
      return null;
    }
    return isLive(r, now()) ? r : null;
  };
}

/**
 * The reservation handlers. `deps` comes from paymail.js makeHandlers:
 *   store, env, now, handleOf(alias), validAlias(alias) → error|null, priceUsd(alias), isSocial(alias),
 *   nameFree(alias) → bool (no name, forward, X hold or live reservation), liveReservation(alias),
 *   liveForward(alias), governingHold(alias), verifySignedOnce(body, action, now), openTicket(ticket, secret, env),
 *   verifyIdToken(token, opts), providerJwks(provider), cleanDisplayName, defaultDisplayName, brandBlocked(name),
 *   displayNameMsg, maxPlainNames, hashIp(ip).
 */
function makeReserveHandlers(deps) {
  const { store, env, now, handleOf } = deps;
  const available = () =>
    !!(store.insertReservation && store.getReservationBySub && store.getReservation && store.claimReservation);
  /**
   * The name a reservation answers with, read now (security review, 19 Dec 2026): a claimed name may since have been
   * renamed, or released and taken by someone else, so the stored claimed_alias is never trusted on its own.
   *   unclaimed  → the reserved name (keyless).
   *   claimed    → claimed_alias while it is still that key's name, else the key's current main name, else none.
   *   released   → none (the name is free for anyone; never report it as this buyer's).
   */
  const currentName = async (r) => {
    if (r.released_at) return null;
    if (!r.claimed_at) return String(r.name);
    const key = String(r.claimed_key || '').toLowerCase();
    const row = r.claimed_alias ? await store.getAlias(String(r.claimed_alias)) : null;
    if (row && String(row.identity_key).toLowerCase() === key) return String(row.alias ?? r.claimed_alias);
    const main = store.getAliasByKey ? await store.getAliasByKey(key) : null;
    return main && String(main.identity_key).toLowerCase() === key ? String(main.alias) : null;
  };
  const out = async (r) => {
    const name = await currentName(r);
    return {
      reservationId: r.id,
      name,
      handle: name ? `$${name}` : null,
      paymail: name ? handleOf(name) : null,
      status: r.released_at ? 'released' : r.claimed_at ? 'claimed' : 'reserved',
      // A released reservation (ran out, or its wallet deleted its account) points at no wallet.
      identityKey: (!r.released_at && r.claimed_key) || null,
    };
  };
  const auth = (ctx) => serviceFor(ctx && ctx.serviceKey, env);
  const idOf = (body) =>
    String((body && body.reservationId) || '')
      .trim()
      .toLowerCase();
  /** Release a reservation that ran out (only while it is still unclaimed and stale). */
  const releaseIfStale = async (r) => {
    if (!isStale(r, now())) return r;
    await store.releaseReservation?.(r.id, iso(now() - HOLD_MS), iso(now()));
    return { ...r, released_at: iso(now()) };
  };

  /**
   * The Google account a wallet request proves: a Continue with Google ticket (lib/social.js, opened with the secret
   * only the app holds) carrying Google's signed ID token whose nonce is THIS wallet's identity key (start with
   * proof_key). → { sub } or { error: [status, body] }.
   */
  const googleSub = async (body, identityKey) => {
    const t = deps.openTicket(body.ticket, body.secret, env);
    if (!t) return { error: [401, { error: 'That sign-in has expired. Please sign in with Google again.' }] };
    if (t.provider !== 'google' || !t.id_token)
      return { error: [400, { error: 'Sign in with Google from this wallet first' }] };
    if (t.proof_key && t.proof_key !== identityKey)
      return { error: [403, { error: 'That Google sign-in was for another wallet' }] };
    const keys = await Promise.resolve(deps.providerJwks('google')).catch(() => []);
    const v = deps.verifyIdToken(t.id_token, {
      provider: 'google',
      aud: env.GOOGLE_CLIENT_ID,
      identityKey,
      keys,
      now: now(),
    });
    if (!v.ok) return { error: [403, { error: v.error }] };
    return { sub: String(v.claims.sub) };
  };

  return {
    // ---- server to server (x-service-key) --------------------------------------------------------------------
    reserve: async (_q, body, ctx = {}) => {
      const service = auth(ctx);
      if (!service) return [401, { error: 'unauthorized' }];
      if (!available()) return [503, { error: 'Reservations are not available yet' }];
      body = body || {};
      const sub = String(body.googleSub ?? '');
      if (!SUB_RE.test(sub)) return [400, { error: 'googleSub is required' }];
      if (body.displayName !== undefined && typeof body.displayName !== 'string')
        return [400, { error: 'displayName must be a string' }];
      const hash = subHash(sub);
      // One live reservation per Google account: asking again answers the same one (claimed or not).
      const prev = await store.getReservationBySub(hash);
      if (prev) {
        const r = await releaseIfStale(prev);
        if (!r.released_at) return [200, await out(r)];
      }
      const max = Number(env.PAYMAIL_RESERVE_PER_SERVICE_DAY) || PER_SERVICE_DAY;
      if ((await store.countServiceReservations(service, iso(now() - 86_400_000))) >= max)
        return [429, { error: 'This service has reserved its daily number of names. Try again tomorrow.' }];
      // The display name only feeds the generated name; it is not kept.
      for (const name of nameCandidates(String(body.displayName ?? '').slice(0, 300))) {
        if (deps.validAlias(name) || deps.isSocial(name) || deps.priceUsd(name) > 0) continue;
        if (!(await deps.nameFree(name))) continue;
        // The database decides a race (another reservation or a live name of the same name): a clash = next name.
        const saved = await store.insertReservation({ google_sub_hash: hash, name, service });
        if (saved === 'sub-taken') {
          const won = await store.getReservationBySub(hash);
          if (won) return [200, await out(won)];
          return [409, { error: 'Try again' }];
        }
        if (saved === 'name-taken' || !saved) continue;
        return [200, await out(saved)];
      }
      return [503, { error: 'Could not find a free name. Try again.' }];
    },

    'reserve-touch': async (_q, body, ctx = {}) => {
      if (!auth(ctx)) return [401, { error: 'unauthorized' }];
      if (!available() || !store.touchReservation) return [503, { error: 'Reservations are not available yet' }];
      const id = idOf(body);
      if (!ID_RE.test(id)) return [400, { error: 'reservationId' }];
      const r = await store.touchReservation(id, iso(now()), iso(now() - HOLD_MS));
      if (!r) return [404, { error: 'No live reservation with that id' }];
      return [200, { ...(await out(r)), lastActivityAt: r.last_activity_at }];
    },

    'reserve-resolve': async (_q, body, ctx = {}) => {
      if (!auth(ctx)) return [401, { error: 'unauthorized' }];
      if (!available()) return [503, { error: 'Reservations are not available yet' }];
      const id = idOf(body);
      if (!ID_RE.test(id)) return [400, { error: 'reservationId' }];
      const found = await store.getReservation(id);
      if (!found) return [404, { error: 'No reservation with that id' }];
      const r = await releaseIfStale(found);
      return [200, await out(r)];
    },

    // ---- the wallet (signed by its identity key + a Google sign-in for that key) ---------------------------------
    'reserve-mine': async (_q, body) => {
      body = body || {};
      const sigErr = await deps.verifySignedOnce(body, 'reserve-mine', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!available()) return [503, { error: 'Reservations are not available yet' }];
      const identityKey = String(body.identityKey).toLowerCase();
      const g = await googleSub(body, identityKey);
      if (g.error) return g.error;
      const found = await store.getReservationBySub(subHash(g.sub));
      const r = found ? await releaseIfStale(found) : null;
      if (!r || r.released_at) return [404, { error: 'No name is reserved for this Google account' }];
      return [200, await out(r)];
    },

    /**
     * Claim: keep the reserved name, pick another free name, or keep a name this wallet already has. Free: no name fee,
     * and it is a first claim (kind 'claim'), never a rename, so it doesn't start the 30-day name-change wait. One
     * database call (bwallet_claim_reservation) marks the reservation claimed and writes the name, or neither.
     */
    'reserve-claim': async (_q, body, ctx = {}) => {
      body = body || {};
      const sigErr = await deps.verifySignedOnce(body, 'reserve-claim', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!available()) return [503, { error: 'Reservations are not available yet' }];
      const identityKey = String(body.identityKey).toLowerCase();
      const f = body.fields || {};
      const g = await googleSub(body, identityKey);
      if (g.error) return g.error;
      const hash = subHash(g.sub);
      const found = await store.getReservationBySub(hash);
      const r = found ? await releaseIfStale(found) : null;
      if (!r || r.released_at) return [404, { error: 'No name is reserved for this Google account' }];
      if (r.claimed_at) {
        if (String(r.claimed_key).toLowerCase() === identityKey)
          return [200, { ...(await out(r)), pubkey: identityKey, already: true }];
        return [409, { error: 'This reserved name was already claimed by another wallet' }];
      }
      const alias = String(f.alias || r.name)
        .trim()
        .toLowerCase();
      const main = await store.getAliasByKeyKind?.(identityKey, 'plain');
      const own = alias === String(r.name) ? null : await store.getAlias(alias);
      const keepOwn =
        !!own && String(own.identity_key).toLowerCase() === identityKey && (own.kind ?? 'plain') === 'plain';
      let fwd = null;
      if (!keepOwn) {
        if (deps.isSocial(alias)) return [400, { error: 'Pick a plain name (a-z, 0-9, - or _)' }];
        const bad = deps.validAlias(alias);
        if (bad) return [400, { error: bad }];
        if (alias !== String(r.name)) {
          // Another name: the same rules as any claim, but only free names here (5+ characters). Shorter, priced
          // names can be bought later from Settings.
          if (deps.priceUsd(alias) > 0)
            return [400, { error: 'Pick a name of 5 or more characters here. Shorter names can be bought later.' }];
          if (own) return [409, { error: 'That name is taken' }];
          fwd = await deps.liveForward(alias);
          if (fwd && String(fwd.identity_key).toLowerCase() !== identityKey)
            return [409, { error: 'That name is taken' }];
          if (await deps.governingHold(alias)) return [403, { error: 'That name is held. Pick another one.' }];
          if (await deps.liveReservation(alias)) return [409, { error: 'That name is taken' }];
        }
        if (main && store.listByKey) {
          const plain = (await store.listByKey(identityKey)).filter((x) => (x.kind ?? 'plain') === 'plain');
          if (plain.length >= deps.maxPlainNames)
            return [409, { error: `A wallet can have up to ${deps.maxPlainNames} names` }];
        }
      }
      if (f.name && deps.brandBlocked(identityKey, f.name)) return [400, { error: deps.displayNameMsg }];
      const displayName =
        deps.cleanDisplayName(f.name) ||
        deps.cleanDisplayName(main && main.display_name) ||
        deps.defaultDisplayName(alias);
      const res = await store.claimReservation({
        id: r.id,
        subHash: hash,
        identityKey,
        alias,
        primary: !main,
        displayName,
        isNew: !keepOwn,
      });
      if (res === 'already') {
        // Claimed by this wallet meanwhile: answer with the name as it stands now, not the one asked for.
        const latest = (await store.getReservation(r.id)) || { ...r, claimed_at: true, claimed_key: identityKey };
        return [200, { ...(await out(latest)), pubkey: identityKey, already: true }];
      }
      if (res === 'claimed') return [409, { error: 'This reserved name was already claimed by another wallet' }];
      if (res === 'wrong-account') return [403, { error: 'That Google account did not reserve this name' }];
      if (res === 'gone') return [404, { error: 'No name is reserved for this Google account' }];
      if (res === 'taken') return [409, { error: 'That name was just taken. Pick another one.' }];
      if (res !== 'ok') return [500, { error: 'server-error' }];
      if (!keepOwn) {
        // A name taken fresh carries no signed binding of another wallet (darkasep112), and this wallet's own forward
        // from it (renamed away < 90 days ago) is a live row again.
        await store.deleteForeignBindings?.(alias, identityKey);
        if (fwd) await store.deleteForward?.(alias);
        // A first claim: kind 'claim', so it never counts as a rename (the 30-day wait reads kind 'rename' only).
        await store
          .recordNameEvent?.({ identity_key: identityKey, alias, kind: 'claim', ip_hash: deps.hashIp(ctx.ip) })
          .catch(() => {});
      }
      return [200, { reservationId: r.id, paymail: handleOf(alias), pubkey: identityKey, kept: keepOwn }];
    },

    // ---- admin (x-admin-secret = PAYMAIL_ADMIN_SECRET): release what ran out. Idempotent. -------------------------
    'reserve-sweep': async (_q, _body, ctx = {}) => {
      if (!deps.adminOk(ctx.adminSecret)) return [401, { error: 'unauthorized' }];
      if (!store.releaseStaleReservations) return [503, { error: 'Reservations are not available yet' }];
      const released = await store.releaseStaleReservations(iso(now() - HOLD_MS), iso(now()));
      return [200, { released }];
    },
  };
}

module.exports = {
  HOLD_MS,
  PER_SERVICE_DAY,
  SUB_RE,
  ID_RE,
  subHash,
  nameBase,
  nameCandidates,
  serviceFor,
  isLive,
  isStale,
  makeReservationReader,
  makeReserveHandlers,
};
