// Names held for an X account (owner, 11 Nov 2026; migrations/20261111_paymail_x_holds.sql).
//
// A hold keeps one plain alias (e.g. `kurt`) for ONE X account, named by X's numeric user id. Only a wallet that
// proves that X account may register the alias, and it pays no name fee. The proof is either:
//   - link:   the wallet's identity key has a verified X link (Link your accounts, lib/socialLinks.js): the row's
//             `account` is sha256('x:' + X user id), written only after an X sign-in ticket opened AND the
//             identity key signed the link; or
//   - ticket: the register request carries a fresh Continue with X ticket + secret (lib/social.js) for that id,
//             started with proof_key = THIS wallet's identity key (security review, 11 Nov 2026: a ticket is a bearer
//             proof for 10 minutes; bound to one key, a copied ticket can't claim the name for any other wallet).
//             A ticket without proof_key never proves a hold.
//   - x-link: Continue with X (auth.bwalletx.com/x, lib/xFront.js; docs/CONTINUE-WITH-X.md, owner 3 Dec 2026): the CURRENT
//             row in bwallet_x_links for that X id names this wallet's key. That row is written only after our server
//             witnessed the X login AND the identity key signed the link, and it moves to a new key only through a
//             fresh X login plus a signed Replace. So a key change needs the X login again before the new key proves it.
//   - x-attestation: the register request carries the signed x-link attestation that /x returned (#bwx_x=…): signed
//             by our attestation key, for this X id AND this wallet's key, at most 30 minutes old, and the link has not
//             moved to another key since (bwallet_x_links). The register request itself is signed by the key, so the
//             attestation (a public fact: "key K is linked to X user N") can't claim for any other wallet.
//
// Near variants (security review, 11 Nov 2026): while a hold of 4+ characters is live AND its `near` option is on
// (the default; switch it off for a hold on a common word, so `mark` doesn't block `marker`), names that read as it
// are held too (nearHold): the same name after HOLD_FOLD below (ku-rt, ku_rt, k1rt, kirt…), the name with up to 3
// characters added before or after it (kurtt, kurtjr, kurtw, kurt0, thekurt, kurt99), or with one letter doubled
// (kuurt, kurrt). The holder may take them; everyone else is refused with a plain message.
// ⚠ NEVER the @name. X @names change hands; the numeric id does not. x_handle is kept for words on a page only.
//
// Pure rules + one async proof check over an injected store, so it is unit-testable (test/xHolds.test.js).
'use strict';
const crypto = require('crypto');
const social = require('./social');
const xFront = require('./xFront');

/**
 * HOLD_FOLD: the one look-alike mapping for held names, IDENTICAL to bChatX's foldLookalike (bit-sign
 * src/lib/lookalike-handles.ts) so a name is near a hold on both sides or on neither (re-review, 11 Nov 2026):
 * lower case, `-` and `_` dropped, then 0→o, 1→l AND i→l, 3→e, 5→s, 4→a, then rn→m, vv→w. Both alias patterns are
 * ASCII a-z0-9_- only, so no Unicode step is needed. Shared vectors: test/xHolds.test.js and bit-sign
 * x-paymail-hold-selftest.mts (FOLD_VECTORS) must stay the same list.
 */
function holdFold(s) {
  return String(s ?? '')
    .trim()
    .replace(/^[$@]/, '')
    .toLowerCase()
    .replace(/[-_]/g, '')
    .replace(/0/g, 'o')
    .replace(/[1i]/g, 'l')
    .replace(/3/g, 'e')
    .replace(/5/g, 's')
    .replace(/4/g, 'a')
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w');
}

const X_ID_RE = /^[0-9]{1,25}$/;
const X_HANDLE_RE = /^[a-z0-9_]{1,15}$/;
const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;
/** A new hold lasts this long unless the admin says otherwise (the 90-day rename hold's length). */
const DEFAULT_HOLD_DAYS = 90;
const MAX_HOLD_DAYS = 365;
/** A Continue with X attestation proves a hold for this long after it was issued (the claim page uses it at once). */
const ATTEST_MAX_AGE_MS = 30 * 60_000;
/** Who made a hold (`reserved_by`): a short operator label such as `rb`, never a key or a secret. */
const RESERVED_BY_RE = /^[A-Za-z0-9_.@$-]{1,64}$/;

/** The `account` a verified X link stores for this X user id (same as lib/socialLinks.js). */
const xAccountHash = (xUserId) => crypto.createHash('sha256').update(`x:${xUserId}`, 'utf8').digest('hex');

/**
 * Live: not released, and claimed, or its alias is registered right now (`registered`: a hold never expires while
 * its name has a row, so a lost claimed-mark can't let it lapse under its holder), or not past its expiry.
 */
function holdActive(hold, nowMs = Date.now(), { registered = false } = {}) {
  if (!hold || !X_ID_RE.test(String(hold.x_user_id || ''))) return false;
  if (hold.released_at) return false;
  if (hold.claimed_at || registered) return true;
  return !hold.expires_at || Date.parse(hold.expires_at) > nowMs;
}

/** Held names shorter than this protect only themselves (3-letter affixes on `joe` would take joey, joel, joes…). */
const NEAR_MIN_LEN = 4;
const AFFIX_MAX = 3;
/** One run of a letter doubled: kuurt / kurrt → kurt. */
const undoubleOnce = (s) => {
  const out = new Set();
  for (let i = 1; i < s.length; i++) if (s[i] === s[i - 1]) out.add(s.slice(0, i) + s.slice(i + 1));
  return out;
};
/** Does `alias` read as the held name `held` (and is not it)? See "Near variants" above. */
function nearHold(alias, held) {
  const a = String(alias || '').toLowerCase();
  const h = String(held || '').toLowerCase();
  if (!a || !h || a === h || h.length < NEAR_MIN_LEN) return false;
  const f = holdFold(a);
  const x = holdFold(h);
  if (!f || !x) return false;
  if (f === x) return true;
  if (f.length > x.length && f.length - x.length <= AFFIX_MAX && (f.startsWith(x) || f.endsWith(x))) return true;
  return f.length === x.length + 1 && undoubleOnce(f).has(x);
}
/** Does this hold guard its near variants? On unless the row says `near = false`. */
const holdGuardsNear = (hold) => !!hold && hold.near !== false;

const at = (h) => (X_HANDLE_RE.test(String(h || '')) ? `@${h}` : 'someone on X');
/** The plain refusal everybody else gets. */
const holdMessage = (hold) =>
  `This name is held for ${at(hold && hold.x_handle)}. Only that X account can claim it: sign in with X in bWalletX (Settings › Link your accounts) first.`;
/** The refusal for a name that reads as a held one. */
const nearMessage = (hold) =>
  `This name is too close to a name held for ${at(hold && hold.x_handle)}, so only that X account can claim it. Please choose another.`;
/** The plain refusal when an X sign-in was offered but is not the hold's X account (or not for this wallet). */
const X_OWNER_ONLY = 'This name is reserved for its X owner.';
/** What the holder sees before claiming. */
const holderMessage = (hold) => `Held for you (${at(hold && hold.x_handle)} on X). Free to claim.`;
/**
 * The refusal for a wallet whose OWN linked X account holds a different name (owner, 11 Dec 2026: @bethebroadcast
 * held casey@, tried another name, and a bare "reserved" read as a failed X link). `own` = that account's live holds
 * (linkedHolds below: only ever the requester's own), `gate` = { hold, near } of the name refused. The other X
 * account is never named here: the requester is told about their own hold and nothing else.
 */
function ownHoldMessage(own, gate) {
  const mine = (own || []).filter((h) => h && h.alias);
  if (!mine.length) return null;
  const handle = mine.map((h) => h.x_handle).find((h) => X_HANDLE_RE.test(String(h || '')));
  const names = [...new Set(mine.map((h) => `${h.alias}@`))].sort().slice(0, 3);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  const who = handle ? `Your X account @${handle}` : 'Your X account';
  const why =
    gate && gate.near
      ? 'This name is too close to a name held for another X account.'
      : 'This name is held for another X account.';
  return `${who} holds ${list}. ${why}`;
}

/** The attestation public keys this server accepts: its own (AUTH_ATTEST_PRIVATE_KEY_WIF), or none. */
let attestCache = { wif: null, keys: [] };
function attestKeys(env = process.env) {
  const wif = String(env.AUTH_ATTEST_PRIVATE_KEY_WIF || '').trim();
  if (wif !== attestCache.wif) {
    let keys = [];
    try {
      const k = wif ? xFront.loadAttestKey(env) : null;
      keys = k ? [k.publicKey] : [];
    } catch {
      keys = [];
    }
    attestCache = { wif, keys };
  }
  return attestCache.keys;
}

/**
 * The current Continue with X link for an X id: { identity_key } or null (none, or no table yet). `undefined` when the
 * store couldn't say (a read error): callers treat that as "no proof".
 */
async function currentXLink(store, xUserId) {
  if (!store || !store.getXLink) return null;
  try {
    return (await store.getXLink(xUserId)) || null;
  } catch {
    return undefined;
  }
}

/**
 * Pure check of a Continue with X attestation against a hold, for this wallet's key. Returns an error string or null.
 * `link` = currentXLink's answer: a link that moved to another key (or an unreadable one) refuses.
 */
function attestationProves({ attestation, hold, identityKey, keys, link, now = Date.now() }) {
  const a = xFront.decodeAttestation(attestation);
  if (!a) return 'not an attestation';
  const bad = xFront.verifyAttestation(a, keys || []);
  if (bad) return bad;
  if (String(a.x.id) !== String((hold && hold.x_user_id) || '')) return 'another X account';
  if (String(a.identityKey).toLowerCase() !== String(identityKey || '').toLowerCase()) return 'another wallet';
  const at = Date.parse(a.issuedAt);
  if (!(at <= now + 2 * 60_000) || now - at > ATTEST_MAX_AGE_MS) return 'expired: sign in with X again';
  if (link === undefined) return 'link unreadable';
  if (link && String(link.identity_key || '').toLowerCase() !== String(identityKey).toLowerCase())
    return 'X account now linked to another wallet';
  return null;
}

/**
 * Does this wallet prove the hold's X account? Resolves { ok: true, via } or { ok: false, error }.
 * `social` is the optional { ticket, secret } of a Continue with X sign-in (bit-sign's in-app one); `xAttestation` the
 * optional signed x-link attestation from auth.bwalletx.com/x (object or its base64url fragment value). Any failure is
 * "no". When an attestation was offered and nothing proved the hold, the refusal is the plain X_OWNER_ONLY.
 */
async function proveHold({
  hold,
  identityKey,
  social: proof,
  xAttestation,
  store,
  env = process.env,
  now = Date.now(),
}) {
  const want = String((hold && hold.x_user_id) || '');
  const key = String(identityKey || '').toLowerCase();
  const no = { ok: false, error: xAttestation ? X_OWNER_ONLY : holdMessage(hold) };
  if (!X_ID_RE.test(want) || !PUBKEY_RE.test(key)) return no;
  if (proof && proof.ticket && proof.secret) {
    const p = social.openTicket(proof.ticket, proof.secret, env, now);
    // Bound to this wallet's key (proof_key sealed into the ticket at sign-in start), never a bare bearer ticket.
    if (p && p.provider === 'x' && String(p.id || '') === want && String(p.proof_key || '').toLowerCase() === key)
      return { ok: true, via: 'ticket' };
  }
  // Continue with X (lib/xFront.js): the current link row for this X id, read once for both checks below.
  const link = await currentXLink(store, want);
  if (link && String(link.identity_key || '').toLowerCase() === key && String(link.x_id ?? want) === want)
    return { ok: true, via: 'x-link' };
  if (
    xAttestation &&
    !attestationProves({ attestation: xAttestation, hold, identityKey: key, keys: attestKeys(env), link, now })
  )
    return { ok: true, via: 'x-attestation' };
  if (store && store.listSocialLinks) {
    const links = await store.listSocialLinks(key).catch(() => []);
    const account = xAccountHash(want);
    if (
      (links || []).some(
        (l) => l.provider === 'x' && l.account === account && String(l.identity_key || '').toLowerCase() === key,
      )
    )
      return { ok: true, via: 'link' };
  }
  return no;
}

/**
 * Of these holds, the ones whose X account is linked to this key, by the same stored evidence proveHold accepts
 * without a ticket: the current Continue with X link row (getXLink) or a verified "Link your accounts" X link
 * (listSocialLinks). Never a ticket, an attestation or an @name. Any read error counts as "not linked".
 */
async function linkedHolds(holds, identityKey, store) {
  const key = String(identityKey || '').toLowerCase();
  if (!store || !PUBKEY_RE.test(key)) return [];
  const ids = [...new Set((holds || []).map((h) => String((h && h.x_user_id) || '')).filter((id) => X_ID_RE.test(id)))];
  if (!ids.length) return [];
  const linked = new Set();
  if (store.listSocialLinks) {
    const links = (await store.listSocialLinks(key).catch(() => [])) || [];
    for (const id of ids) {
      const account = xAccountHash(id);
      if (
        links.some(
          (l) => l.provider === 'x' && l.account === account && String(l.identity_key || '').toLowerCase() === key,
        )
      )
        linked.add(id);
    }
  }
  for (const id of ids) {
    if (linked.has(id)) continue;
    const link = await currentXLink(store, id);
    if (link && String(link.identity_key || '').toLowerCase() === key && String(link.x_id ?? id) === id) linked.add(id);
  }
  return holds.filter((h) => h && linked.has(String(h.x_user_id || '')));
}

/** Is the hold's X account linked to this key? (the claim screen's GET check: no ticket there). */
async function keyHoldsIt(hold, identityKey, store) {
  return (await proveHold({ hold, identityKey, store })).ok;
}

/**
 * The admin's new hold, checked. Returns { row, warning? } or { error }. `validAlias` is paymail.js's (format +
 * reserved + look-alike rules): a hold is for an ordinary name, never a reserved one.
 * No alias: the hold is for the X @name itself (lower case). An alias that differs from the @name is still saved
 * (deliberate nickname holds exist) but comes back with a `warning`, so a typo'd or mixed-up hold is seen at once
 * (owner, 11 Dec 2026: @bethebroadcast's hold was casey@).
 */
function holdRow(body, { validAlias, now = Date.now() }) {
  const b = body || {};
  const xHandle = String(b.x_handle ?? b.xHandle ?? '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  if (xHandle && !X_HANDLE_RE.test(xHandle)) return { error: 'x_handle must be an X @name' };
  const alias =
    String(b.alias || '')
      .trim()
      .toLowerCase() || xHandle;
  if (!alias) return { error: 'alias (or x_handle) is required' };
  if (alias.includes('.')) return { error: 'A held name is a plain name (no dot)' };
  const bad = validAlias(alias);
  if (bad) return { error: bad };
  const xUserId = String(b.x_user_id ?? b.xUserId ?? '').trim();
  if (!X_ID_RE.test(xUserId)) return { error: 'x_user_id must be the numeric X user id' };
  const warning = xHandle && alias !== xHandle ? `alias differs from the X handle @${xHandle}` : null;
  const days = b.days === undefined || b.days === null ? DEFAULT_HOLD_DAYS : Number(b.days);
  // 0 = no end.
  if (!Number.isInteger(days) || days < 0 || days > MAX_HOLD_DAYS)
    return { error: `days must be a whole number from 0 to ${MAX_HOLD_DAYS}` };
  const note = String(b.note || '').slice(0, 200);
  // Near variants on by default; `near: false` for a hold on a common word (mark → marker stays free).
  if (b.near !== undefined && typeof b.near !== 'boolean') return { error: 'near must be true or false' };
  const near = b.near !== false;
  // Who made it (migrations-proposed/20261203_x_reserved_names.sql). Sent only when given, so a hold still saves
  // before that column exists.
  const reservedBy = String(b.reserved_by ?? b.reservedBy ?? '').trim();
  if (reservedBy && !RESERVED_BY_RE.test(reservedBy)) return { error: 'reserved_by must be a short label (a-z, 0-9)' };
  return {
    row: {
      alias,
      x_user_id: xUserId,
      x_handle: xHandle,
      note,
      near,
      expires_at: days ? new Date(now + days * 86_400_000).toISOString() : null,
      ...(reservedBy ? { reserved_by: reservedBy } : {}),
    },
    ...(warning ? { warning } : {}),
  };
}

/** What anyone may read about a hold (the claim page): never the X user id, never the claiming key. */
function publicHold(alias, hold, nowMs = Date.now()) {
  if (!hold) return { alias, status: 'none' };
  const status = hold.released_at ? 'none' : hold.claimed_at ? 'claimed' : holdActive(hold, nowMs) ? 'held' : 'expired';
  if (status === 'none') return { alias, status };
  return {
    alias,
    status,
    xHandle: X_HANDLE_RE.test(String(hold.x_handle || '')) ? hold.x_handle : null,
    expiresAt: status === 'held' ? hold.expires_at || null : null,
  };
}

module.exports = {
  DEFAULT_HOLD_DAYS,
  MAX_HOLD_DAYS,
  ATTEST_MAX_AGE_MS,
  X_OWNER_ONLY,
  xAccountHash,
  attestationProves,
  holdActive,
  holdMessage,
  holderMessage,
  ownHoldMessage,
  linkedHolds,
  nearMessage,
  nearHold,
  holdFold,
  holdGuardsNear,
  proveHold,
  keyHoldsIt,
  holdRow,
  publicHold,
};
