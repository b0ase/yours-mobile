// bWallet paymail (bsvalias) core. Pure logic + an injectable store, so it's unit-testable.
//
// The server holds NO private keys, of users or of its own:
//   - Users register alias → identity public key (+ ordinal receive address, profile), proving
//     ownership with a BRC-42/43 signature (protocol [2,'bwallet paymail'], keyID '1',
//     counterparty 'anyone') over a canonical message with a timestamp.
//   - P2P destinations use BRC-29 derivation with the "anyone" key (private key 1) as the
//     sender: child = identityKey.deriveChild(anyone, "2-3241645161d8-<prefix> <suffix>").
//     Only the identity private key can spend it; the wallet internalizes the output as a
//     "wallet payment" with senderIdentityKey = anyone's public key.
//   - Received transactions are verified against the reference's outputs and parked in an
//     inbox (beef + derivation) that the wallet collects with a signed request.
'use strict';
const { Beef, KeyDeriver, P2PKH, PrivateKey, PublicKey, ProtoWallet, Random, Transaction, Utils } = require('@bsv/sdk');

/** An offer receipt's status when it paid the offer in full. */
const FULL = 'received_pending_allotment';
const BRC29 = [2, '3241645161d8'];
const SIGN_PROTOCOL = [2, 'bwallet paymail'];
const SIGN_KEY_ID = '1';
const ANYONE_PUB = new PrivateKey(1).toPublicKey().toString();

/** One payment row as the wallet sees it (inbox and history). */
const paymentOut = (r) => ({
  reference: r.reference,
  txid: r.txid,
  beef: r.beef,
  rawTx: r.raw_tx,
  sender: r.sender_handle,
  note: r.note,
  status: r.status,
  outputs: r.outputs.map((o) => ({
    vout: o.vout,
    satoshis: o.satoshis,
    derivationPrefix: o.derivationPrefix,
    derivationSuffix: o.derivationSuffix,
  })),
});
const SIG_WINDOW_MS = 5 * 60 * 1000;
const MAX_SATS = 21e14;
/** The most an inbox read, or a delete, waits on the network for deliveries it wasn't sure of (promoteSeen, lookAtHeld). */
const PROMOTE_BUDGET_MS = 3000;
/** ARC answers that refuse a received payment outright (as paymailStore.js ARC_REFUSED). Anything else unclear is held. */
const PAYMENT_REFUSED = /REJECTED|DOUBLE_SPEND/i;
const ALIAS_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
/**
 * Verified social names (bWalletX "Continue with X / Google", owner 4 Oct 2026): `b0asex.x`,
 * `theirname.gmail`. Registering one needs bit-sign to confirm the caller's key belongs to the
 * account that proved that X username / Gmail address (socialCheck), so nobody else can take it.
 */
/** The social suffixes a proven name may carry. reservedBase strips exactly these, so adding one here keeps both in step. */
const SOCIAL_SUFFIXES = ['x', 'gmail', 'github', 'linkedin'];
const SOCIAL_RE = new RegExp(`^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?\\.(${SOCIAL_SUFFIXES.join('|')})$`);
const SOCIAL_SUFFIX_RE = new RegExp(`\\.(${SOCIAL_SUFFIXES.join('|')})$`);
const aliasOk = (a) => ALIAS_RE.test(a) || SOCIAL_RE.test(a);
/**
 * Social names are bWalletX's own record (lib/social.js): `<name>.x` / `<name>.gmail` registers only
 * with a Continue with X / Google ticket + secret proving that name. Aliases are unique, so one X
 * name or Gmail address = one wallet.
 */
const { openTicket, socialAliasFor } = require('./social');
const nameProof = require('./nameProof');
const { makeOpnsResolver } = require('./opnsResolve');
const { cleanDisplayName, defaultDisplayName, shownDisplayName } = require('./displayName');
const { lookalike, lookalikeReserved, brandInDisplayName, DISPLAY_NAME_MSG } = require('./brandGuard');
const reserve = require('./paymailReserve');
/** Which sign-in proves a social suffix. */
const SUFFIX_PROVIDER = { x: 'x', gmail: 'google', github: 'github', linkedin: 'linkedin' };
const suffixOf = (alias) => String(alias).split('.').pop();
/**
 * A social name needs a sign-in ticket from its provider for exactly that account (owner, 28 Oct 2026):
 * `.x` the X @name, `.gmail` the verified Gmail address, `.github` the GitHub login. `.linkedin` has no public @name,
 * so the ticket must carry a LinkedIn-signed ID token for this wallet's key; register then binds the name to that
 * LinkedIn account (sub) as its proof. Returns an error message, or null.
 */
async function ticketSocialCheck(alias, proof, env = process.env, identityKey = '') {
  if (!proof || !proof.ticket || !proof.secret) return 'Sign in with the account this name comes from first';
  const p = openTicket(proof.ticket, proof.secret, env);
  if (!p) return 'That sign-in has expired. Please sign in again.';
  const suffix = suffixOf(alias);
  if (p.provider !== SUFFIX_PROVIDER[suffix]) return 'That name does not match your sign-in';
  if (suffix === 'linkedin') {
    if (!p.id_token || !identityKey || p.proof_key !== identityKey)
      return 'Sign in with LinkedIn again from this wallet to claim this name';
    return null;
  }
  return socialAliasFor(p.provider, p.name) === alias ? null : 'That name does not match your sign-in';
}
/** What a handed-over social name asks of its recipient: "Sign in with X as @b0asex to accept this name". */
function socialAcceptHint(alias) {
  const suffix = suffixOf(alias);
  const base = String(alias).slice(0, -(suffix.length + 1));
  const who =
    suffix === 'x'
      ? `X as @${base.replace(/-/g, '_')}`
      : suffix === 'gmail'
        ? `Google as ${base}@gmail.com`
        : suffix === 'github'
          ? `GitHub as ${base}`
          : 'the account this name comes from';
  return `Sign in with ${who} to accept this name`;
}
/** A renamed name keeps forwarding to the new one this long, then is released (owner, 9 Oct 2026). */
const FORWARD_MS = 90 * 24 * 60 * 60 * 1000;
const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;
/**
 * A name's version goes up by one each time it is signed or sent; wallets send the last one plus one. A step this big is
 * never a wallet's, and would use up the numbers the name's next owners need.
 */
const MAX_SEQ_STEP = 1000;
const SEQ_TOO_HIGH = 'seq is too far ahead: use the last one plus one';
const tooFarAhead = (seq, prev) => seq > (Number(prev?.seq) || 0) + MAX_SEQ_STEP;
/** Anti-squatting (owner, 10 Oct 2026): one name change per 30 days per wallet (the first claim is free
 * of it), and at most NAME_IP_DAILY new names per client IP per day (env PAYMAIL_NAMES_PER_IP_DAY). */
const CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const NAME_IP_DAILY = 3;
/** At most this many new names per identity key per 24h (owner, 28 Oct 2026), counted from name events. */
const NAME_KEY_DAILY = 3;
const nameFee = require('./nameFee');
const xHolds = require('./xHolds');
const offers = require('./offerReceipts');
const paymailNotify = require('./paymailNotify');
const crypto = require('crypto');
const hashIp = (ip, env = process.env) =>
  ip
    ? crypto
        .createHash('sha256')
        .update(`bwallet-paymail|${env.PAYMAIL_IP_SALT || ''}|${ip}`)
        .digest('hex')
        .slice(0, 32)
    : null;
const dayText = (ms) =>
  new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
/** Premium names held for The Bitcoin Corporation Ltd; only bCorp's key may claim them (owner, 27 Oct 2026). */
/** bCorp's function agents (owner, 28 Oct 2026): blog writer, feature pages, Hodl my b, share cards, bAds director, … */
const AGENT_HANDLES = [
  'blog',
  'features',
  'hodlmyb',
  'og',
  'bads',
  'releases',
  'support',
  'ops',
  'bugs',
  'partners',
  'kintsugi',
  'agents',
  'swarm',
  'ideas',
];
const PREMIUM_BCORP = [
  'money',
  'cash',
  'gold',
  'news',
  'shop',
  'store',
  'market',
  'exchange',
  'token',
  'tokens',
  'ai',
  'crypto',
  'nft',
  'dex',
  'bsvex',
];
const BCORP_KEY = '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880';
const BWALLETX_KEY = '029c1abd9470d485719c512c0d704e6ccf6c1533461eb5884a5d09a6dc3dca55b7';
/**
 * Our own accounts, exempt from the anti-impersonation rules (owner, 28 Oct 2026): they may use the brand in
 * a display name and claim names held by the guard (2-char, look-alikes, brand + role word).
 * The Bitcoin Corporation Ltd (bcorp@) and the bWalletX brand account (bwalletx@).
 */
const BRAND_KEYS = Object.freeze([BCORP_KEY, BWALLETX_KEY]);

const RESERVED = new Set([
  // Kept for a named person: see RESERVED_OWNERS.
  'touman',
  // Impersonation and technical names.
  'admin',
  'administrator',
  'root',
  'support',
  'help',
  'helpdesk',
  'security',
  'system',
  'staff',
  'team',
  'official',
  'billing',
  'payments',
  'legal',
  'abuse',
  'moderator',
  'mod',
  'postmaster',
  'webmaster',
  'noreply',
  'no-reply',
  'notifications',
  'paymail',
  'api',
  'www',
  'info',
  // Our companies and products (owner, 9 Oct 2026). Kept in step with bit-sign's reserved handles.
  'bwallet',
  'bwalletx',
  'bcorp',
  'bitcoincorp',
  'bitcoin-corp',
  'thebitcoincorp',
  'bitsign',
  'bit-sign',
  'bchat',
  'bchatx',
  'bspaces',
  'bmail',
  'bmovies',
  'bvault',
  'btrust',
  'bapps',
  'bitcoinos',
  'npg',
  'ninjapunkgirls',
  'kintsugi',
  'moneybutton',
  'divvy',
  'path401',
  'path402',
  'path403',
  // Bitcoin itself, its people and companies: full names only, so a real Craig keeps `craig`.
  'bitcoin',
  'bsv',
  'btc',
  'bitcoinsv',
  'bitcoin-sv',
  'satoshi',
  'satoshinakamoto',
  'nakamoto',
  'craigwright',
  'drcraigwright',
  'csw',
  'nchain',
  'bsvassociation',
  'bsva',
  'metanet',
  'teranode',
  'handcash',
  'relayx',
  'twetch',
  'centbee',
  // Held for the owner (10 Oct 2026); assign it to his wallet by hand when he wants it.
  'richard',
  // ArtechEx (owner, 8 Nov 2026): artechex@ for the ArtechEx chat agent; the partners' first names.
  // Held by bCorp's key until each is assigned to its owner's wallet by hand (richard is above).
  'artechex',
  'henry',
  'admir',
  'andres',
  'oleg',
  // Messaging, names and terminal products (owner, 27 Oct 2026: bitchatX.com, bMessageX.com, bNamesX).
  'bnet',
  'bms',
  'bmessage',
  'bmessagex',
  'bitchat',
  'bitchatx',
  'bterminal',
  'bterminalx',
  'bname',
  'bnamex',
  'bnames',
  'bnamesx',
  // The b*X services.
  'bmarketx',
  'bmintx',
  'bmusicx',
  'bmoviesx',
  'bmailx',
  'bdrivex',
  'bvaultx',
  'bwriterx',
  'bsharesx',
  'bjobsx',
  'bnewsx',
  'bcalx',
  'bphonex',
  'bpicsx',
  'bstorex',
  'bvideox',
  'badvertisingx',
  'bofficex',
  'bsheetsx',
  'bmoneyx',
  'bfriendsx',
  'bsignx',
  'bgitx',
  'bwebx',
  'bsocialx',
  'bdnsx',
  'bidentityx',
  'bvouchersx',
  'bgamesx',
  'bgoldx',
  'blotteryx',
  'benergyx',
  'bdatabasex',
  'bmodelx',
  'brecordx',
  'bmarketingx',
  'bdojox',
  'bslidesx',
  'bcontactsx',
  'btrustx',
  'bvoucherx',
  'bsearchx',
  'bradiox',
  'bphotosx',
  'bcomputex',
  'bcorpx',
  'b3dx',
  'terrornode',
  // Ecosystem names and public figures (held, never sold).
  'faketoshi',
  'coingeek',
  'calvinayre',
  'bitcoinassociation',
  'gorillapool',
  'whatsonchain',
  'halfinney',
  'szabo',
  'jackdorsey',
  'elonmusk',
  'jesus',
  'god',
  'trump',
  'biden',
  'president',
  'king',
  'queen',
  // Big brands (a verified owner can be given the name later, like bwalletx).
  'apple',
  'google',
  'amazon',
  'microsoft',
  'tesla',
  'twitter',
  'meta',
  'facebook',
  'openai',
  'anthropic',
  'claude',
  'chatgpt',
  'gpt',
  // Money words people would trust blindly in a payee field.
  'bch',
  'wallet',
  'pay',
  'bank',
  // Every one-character name (look-alike risk; owner, 27 Oct 2026). `x` was taken before this list.
  ...'abcdefghijklmnopqrstuvwxyz0123456789'.split(''),
  // Premium names held for The Bitcoin Corporation Ltd (owner, 27 Oct 2026): see PREMIUM_BCORP.
  ...PREMIUM_BCORP,
  // Identity providers and big platforms (owner, 28 Oct 2026): reserved as plain aliases AND as social bases.
  // Already listed above: google, x, twitter, facebook, meta, apple, microsoft, amazon, handcash, twetch, relayx, centbee.
  'gmail',
  'github',
  'gitlab',
  'bitbucket',
  'linkedin',
  'reddit',
  'instagram',
  'threads',
  'tiktok',
  'youtube',
  'discord',
  'telegram',
  'whatsapp',
  'signal',
  'bluesky',
  'nostr',
  'icloud',
  'outlook',
  'hotmail',
  'live',
  'yahoo',
  'proton',
  'protonmail',
  'ebay',
  'paypal',
  'stripe',
  'coinbase',
  'binance',
  'metamask',
  'phantom',
  'treechat',
  'yours',
  'simply-cash',
  // Example names shown in our ads (owner, 10 Dec 2026), so a viewer copying one never pays a stranger.
  'sam',
  'you',
  'yourname',
]);
/**
 * ⚠ A SOCIAL ALIAS IS RESERVED BY ITS BASE NAME. `bcorp.x` is proven by whoever holds X @bcorp,
 * which need not be us, so the suffix must not let a reserved name back in: `bcorp.x`,
 * `bcorp.gmail` and `bcorp` all refuse. Existing records are untouched (this runs at register).
 */
const reservedPlain = (alias) => RESERVED.has(String(alias).replace(SOCIAL_SUFFIX_RE, ''));
/**
 * Names held by the anti-impersonation rules (owner, 28 Oct 2026), on top of RESERVED. Only bCorp's key
 * may claim these (one- and two-character names are kept for bCorp and staff):
 *  - every two-character name, 00-99 included, and anything that folds to two characters or fewer;
 *  - look-alikes of a reserved name (lib/brandGuard.js: 0→o, 1→l, 3→e, 5→s, 4→a, rn→m, vv→w, - and _ dropped);
 *  - a brand (bwallet, bcorp, bchat, kintsugi, …) alone or with a role word (support, help, official, …).
 * Social suffixes count the same (`bcorpsupport.x`). Existing holders keep theirs (register lets an owner update).
 */
const heldByGuard = (alias) => {
  const base = String(alias).replace(SOCIAL_SUFFIX_RE, '');
  if (RESERVED.has(base)) return false;
  return base.length === 2 || lookalike(base).length <= 2 || lookalikeReserved(base, GUARD_TARGETS);
};
const reservedBase = (alias) => reservedPlain(alias) || heldByGuard(alias);

const cleanDomain = (d) =>
  String(d || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
/** Primary paymail domain: PAYMAIL_DOMAIN, else the first of PAYMAIL_DOMAINS. */
const domain = (env = process.env) => domains(env)[0];
/**
 * Every domain we answer for: PAYMAIL_DOMAIN (primary) + the comma-separated PAYMAIL_DOMAINS.
 * An alias is one record whatever the domain, so switching the primary keeps old addresses working.
 */
function domains(env = process.env) {
  const list = [env.PAYMAIL_DOMAIN, ...String(env.PAYMAIL_DOMAINS || '').split(',')].map(cleanDomain).filter(Boolean);
  const out = [...new Set(list)];
  return out.length ? out : ['bwallet-nine.vercel.app'];
}
/** Public base URL for capability endpoints (defaults to https://<primary domain>). */
const baseUrl = (env = process.env) => String(env.PAYMAIL_BASE_URL || `https://${domain(env)}`).replace(/\/$/, '');

function capabilities(env = process.env) {
  const b = `${baseUrl(env)}/api/paymail`;
  return {
    bsvalias: '1.0',
    capabilities: {
      pki: `${b}/id/{alias}@{domain.tld}`,
      f12f968c92d6: `${b}/profile/{alias}@{domain.tld}`,
      a9f510c16bde: `${b}/verify/{alias}@{domain.tld}/{pubkey}`,
      '2a40af698840': `${b}/p2p-destination/{alias}@{domain.tld}`,
      '5f1323cddf31': `${b}/receive-tx/{alias}@{domain.tld}`,
      '5c55a7fdb7bb': `${b}/receive-beef/{alias}@{domain.tld}`,
      ordAddress: `${b}/ord/{alias}@{domain.tld}`,
    },
  };
}

/** "alice@domain" → { alias, domain } when the domain is one of ours and the alias is well-formed. */
function parseHandleParts(handle, env = process.env) {
  const s = decodeURIComponent(String(handle || ''))
    .trim()
    .toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 1) return null;
  const alias = s.slice(0, at);
  const d = s.slice(at + 1);
  if (!domains(env).includes(d) || !aliasOk(alias)) return null;
  return { alias, domain: d };
}

/** "alice@domain" → "alice" when the domain is one of ours and the alias is well-formed. */
function parseHandle(handle, env = process.env) {
  const p = parseHandleParts(handle, env);
  return p ? p.alias : null;
}

const RESERVED_MSG = 'That alias is reserved';
/** A name reserved for a Google account with no wallet yet (lib/paymailReserve.js): no key, nothing payable. */
const NOT_ACTIVE = Object.freeze({
  error: 'not-active',
  status: 'reserved',
  message: "This bWalletX name is reserved and not set up yet. It can't receive payments.",
});
/**
 * A reserved plain alias that one designated identity key may claim (owner, 25 Oct 2026). The claim still
 * needs the normal signed register from that key; nobody else can take the name. Identity keys are public.
 */
/** One-time P2P destinations per alias per hour. Business accounts that take game revenue get more (owner, 27 Oct
 * 2026: TERRORNODE splits 50/50 to npg and bcorp; 200/h capped paid sessions). Everyone else keeps 200. */
const P2P_HOURLY_DEFAULT = 200;
const P2P_HOURLY_LIMITS = Object.freeze({ npg: 20000, bcorp: 20000, scammers: 20000 });
const p2pHourlyLimit = (alias) => P2P_HOURLY_LIMITS[alias] ?? P2P_HOURLY_DEFAULT;

const RESERVED_OWNERS = Object.freeze({
  // The bWalletX brand account.
  bwalletx: BWALLETX_KEY,
  // The Bitcoin Corporation Ltd's company account (owner, 27 Oct 2026).
  bcorp: BCORP_KEY,
  // b is our AI agent (owner, 28 Oct 2026); the earlier squatted b@ was renamed b-0282c9 under the terms'
  // impersonation clause.
  b: BCORP_KEY,
  // TERRORNODE (NPG game; its handle owns the $TERRORNODE room): held by bchatx@ until the owner releases it
  // (owner, 27 Oct 2026).
  terrornode: '030dd811f969987f2f6ec023535cb8839c496fccf4feb7799293ec13ff09d263b7',
  // bitchat / bitchatx held for bchatx@ (owner, 27 Oct 2026); bitchatx@ takes BSV for the bitchatx.com domain sale.
  bitchat: '030dd811f969987f2f6ec023535cb8839c496fccf4feb7799293ec13ff09d263b7',
  bitchatx: '030dd811f969987f2f6ec023535cb8839c496fccf4feb7799293ec13ff09d263b7',
  ...Object.fromEntries(PREMIUM_BCORP.map((n) => [n, BCORP_KEY])),
  // bCorp's function agents (owner, 28 Oct 2026): each will get its own capped agent key; held by bCorp until then.
  ...Object.fromEntries(AGENT_HANDLES.map((n) => [n, BCORP_KEY])),
  // Touman, our first Play beta tester (owner, 27 Oct 2026).
  touman: '030f8d4f47ae853abf8adc939520d360213193709fc846989a436add16d0b946e7',
});
/** What a look-alike is checked against: every reserved name and every designated name. */
const GUARD_TARGETS = [...new Set([...RESERVED, ...Object.keys(RESERVED_OWNERS)])];
/** A held name the designated key (or, for anti-impersonation holds, bCorp's key) may claim. */
const mayClaimReserved = (alias, key, owners = RESERVED_OWNERS) =>
  owners[alias] === key || (BRAND_KEYS.includes(key) && heldByGuard(alias));
const RESERVED_EXPLAIN = 'This name is kept for the bWalletX team, so it can’t be claimed.';
const HELD_EXPLAIN = 'This name is held for The Bitcoin Corporation, so it can’t be claimed.';
/** Constant-time check of the admin header against PAYMAIL_ADMIN_SECRET (unset = always refused). */
function adminOk(given, env = process.env) {
  const want = String(env.PAYMAIL_ADMIN_SECRET || '');
  const got = String(given || '');
  if (want.length < 16 || !got) return false;
  const a = crypto.createHash('sha256').update(want).digest();
  const b = crypto.createHash('sha256').update(got).digest();
  return crypto.timingSafeEqual(a, b);
}
/** The paid-name receipts CSV. Columns: created_at,txid,alias,identity_key,kind,usd,satoshis,rate_usd_per_bsv. */
const NAME_FEES_COLUMNS = [
  'created_at',
  'txid',
  'alias',
  'identity_key',
  'kind',
  'usd',
  'satoshis',
  'rate_usd_per_bsv',
];
function nameFeesCsv(rows) {
  const cell = (v) => {
    const t = v === null || v === undefined ? '' : String(v);
    // Quote anything with a comma, quote or newline; neutralise spreadsheet formulas.
    const safe = /^[=+\-@]/.test(t) ? `'${t}` : t;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [NAME_FEES_COLUMNS.join(',')];
  for (const r of rows || [])
    lines.push([r.created_at, r.txid, r.alias, r.identity_key, r.kind, r.usd, r.satoshis, r.rate].map(cell).join(','));
  return lines.join('\n') + '\n';
}
/**
 * Everything after a dot is the system's (owner, 12 Oct 2026; same rule as bit-sign lib/handle-tld.ts).
 * A person never claims a dotted name. The only dotted aliases here are `.x` / `.gmail`, issued by the
 * Continue with X / Google path (ticket-gated below). `.agent` (token agents) and `.bot` (system bots)
 * are never issued by this registry. Unicode dot look-alikes and zero-width characters count.
 */
const SYSTEM_TLDS = ['agent', 'bot', ...SOCIAL_SUFFIXES];
const DOT_LIKE = /[.\u00B7\u0387\u2024\u2027\u2219\u22C5\u30FB\u3002\uFE52\uFF0E\uFF61\uFF65\u02D9\u0701\u0702\u2E33]/;
const DOT_MSG = "Names can't contain a dot. Names after a dot are kept for agents and system accounts.";
const foldAlias = (a) =>
  String(a || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .toLowerCase();
function dotRefusal(alias) {
  const f = foldAlias(alias);
  if (!DOT_LIKE.test(f)) return null;
  // The one system path that issues dotted names here: a proven X / Gmail name.
  return SOCIAL_RE.test(f) ? null : DOT_MSG;
}
/** A removed extra name is renamed to this (it keeps its payment history; never resolvable or claimable). */
const TOMB_RE = /^rm-[0-9a-f]{28}$/;
function validAlias(alias) {
  if (TOMB_RE.test(String(alias))) return 'That name is not available';
  const dot = dotRefusal(alias);
  if (dot) return dot;
  if (!aliasOk(alias)) return 'Alias must be 1-32 chars: a-z, 0-9, - or _ (not at the ends)';
  if (reservedBase(alias)) return RESERVED_MSG;
  return null;
}

/**
 * The owner's standing signature "this identity key receives ordinals at ordAddress" (action 'ord'; fields
 * ordAddress, identityKey, timestamp). No time window: it is served later so payers can check it.
 * Returns the proof to store, or false if it doesn't verify.
 */
async function checkOrdProof(identityKey, ordAddress, proof) {
  const ts = String((proof && proof.timestamp) || '');
  const sig = String((proof && proof.signature) || '');
  if (!/^\d{1,16}$/.test(ts) || !/^[0-9a-f]{16,200}$/i.test(sig)) return false;
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(signedMessage('ord', { ordAddress: String(ordAddress), identityKey, timestamp: ts }), 'utf8'),
      signature: Utils.toArray(sig, 'hex'),
      protocolID: SIGN_PROTOCOL,
      keyID: SIGN_KEY_ID,
      counterparty: identityKey,
    });
    return valid ? { ordAddress: String(ordAddress), timestamp: ts, signature: sig } : false;
  } catch {
    return false;
  }
}

/** Canonical message the wallet signs. Field order is fixed; values are stringified. */
function signedMessage(action, fields) {
  const keys = Object.keys(fields).sort();
  return ['bwallet-paymail', 'v1', action, ...keys.map((k) => `${k}=${fields[k] ?? ''}`)].join('|');
}

const NONCE_RE = /^[0-9a-f]{32}$/;

/** Verify a BRC-43 signature by `identityKey` (counterparty 'anyone' on the signer side). */
async function verifySigned(body, action, now = Date.now()) {
  const identityKey = String(body.identityKey || '').toLowerCase();
  if (!PUBKEY_RE.test(identityKey)) return 'Invalid identity key';
  const ts = Number(body.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > SIG_WINDOW_MS) return 'Signature expired; check your clock';
  if (!/^[0-9a-f]{16,200}$/i.test(String(body.signature || ''))) return 'Missing signature';
  const fields = { ...(body.fields || {}), identityKey, timestamp: String(ts) };
  if (fields.nonce !== undefined && !NONCE_RE.test(String(fields.nonce))) return 'Bad nonce';
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(signedMessage(action, fields), 'utf8'),
      signature: Utils.toArray(body.signature, 'hex'),
      protocolID: SIGN_PROTOCOL,
      keyID: SIGN_KEY_ID,
      counterparty: identityKey,
    });
    if (!valid) return 'Bad signature';
  } catch {
    return 'Bad signature';
  }
  return null;
}

/**
 * verifySigned that also refuses a request already accepted inside the time window (b-Aware 26 Oct 2026, N3-6). Keyed
 * by action, identity key and the request's nonce (fields.nonce, sent by wallets since 26 Oct 2026) or, for older
 * wallets and actions without one, the signature itself; kept for twice the window. One guard per makeHandlers, in
 * memory: each server process keeps its own (one process serves pay.bwallet.space). Other services that import
 * verifySigned keep their own rules (the library keeps its own replay list).
 */
function makeReplayGuard({ max = 100_000 } = {}) {
  const seen = new Map();
  const firstUse = (key, now) => {
    if (seen.size > max / 2) for (const [k, until] of seen) if (until <= now) seen.delete(k);
    const until = seen.get(key);
    if (until !== undefined && until > now) return false;
    if (seen.size >= max) seen.delete(seen.keys().next().value);
    seen.set(key, now + 2 * SIG_WINDOW_MS);
    return true;
  };
  return async function verifySignedOnce(body, action, now = Date.now()) {
    const err = await verifySigned(body, action, now);
    if (err) return err;
    const identityKey = String(body.identityKey || '').toLowerCase();
    const nonce = body.fields && body.fields.nonce;
    const once = nonce ? `n:${nonce}` : `s:${String(body.signature).toLowerCase()}`;
    return firstUse(`${action}|${identityKey}|${once}`, now) ? null : 'This request was already used; try again';
  };
}

/** A binding as served publicly: everything a verifier needs to rebuild the signed message. */
const bindingOut = (b) => ({
  alias: b.alias,
  identityKey: b.identity_key,
  seq: Number(b.seq),
  timestamp: String(Date.parse(b.signed_at)),
  signature: b.signature,
  ...(b.from_key
    ? { handover: { from: b.from_key, releaseSignature: b.release_sig, releaseTimestamp: String(b.release_ts) } }
    : {}),
  scheme: 'bwallet-paymail/v1 bind; BRC-43 protocol [2,"bwallet paymail"] keyID "1", counterparty anyone',
});

const deriver = new KeyDeriver(new PrivateKey(1));
/** BRC-29 P2PKH destination for `identityKey`; returns script + derivation the wallet needs. */
function deriveDestination(
  identityKey,
  satoshis,
  derivationPrefix = Utils.toBase64(Random(16)),
  derivationSuffix = Utils.toBase64(Random(16)),
) {
  const pub = deriver.derivePublicKey(BRC29, `${derivationPrefix} ${derivationSuffix}`, identityKey, false);
  const script = new P2PKH().lock(pub.toAddress()).toHex();
  return { script, satoshis, derivationPrefix, derivationSuffix };
}

/**
 * A destination that isn't stored, for a name that has had its share of stored ones this hour: anybody may ask for a
 * destination, so a limit on asking would let one caller stop a name from being paid. Everything needed to recognise
 * the payment later is in the reference itself: the time, eight random characters, and a code only this server can
 * make. Null without the server's key (then the caller is told to wait, as before).
 */
const UNSTORED_FOR_S = 7 * 24 * 3600;
const unstoredCode = (env, label, identityKey, head) =>
  crypto
    .createHmac('sha256', `paymail unstored destination ${env.SUPABASE_SERVICE_ROLE_KEY}`)
    .update(`${label} ${identityKey} ${head}`)
    .digest();
function unstoredDestination(env, identityKey, satoshis, nowMs, head) {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const h =
    head ||
    Math.floor(nowMs / 1000)
      .toString(16)
      .padStart(8, '0') + Utils.toHex(Random(4));
  const part = (label) => unstoredCode(env, label, identityKey, h).subarray(0, 16);
  return {
    reference: h + part('reference').toString('hex').slice(0, 16),
    out: deriveDestination(identityKey, satoshis, part('prefix').toString('base64'), part('suffix').toString('base64')),
  };
}
/** The pending row for a reference made above, from the payment itself; null when we didn't make it or it is too old. */
function unstoredPayment(env, row, reference, tx, nowMs) {
  if (!/^[0-9a-f]{32}$/.test(reference)) return null;
  const age = nowMs / 1000 - parseInt(reference.slice(0, 8), 16);
  if (age < -60 || age > UNSTORED_FOR_S) return null;
  const made = unstoredDestination(env, row.identity_key, 1, nowMs, reference.slice(0, 16));
  if (!made || !crypto.timingSafeEqual(Buffer.from(made.reference), Buffer.from(reference))) return null;
  const paid = tx.outputs.find((o) => o.lockingScript.toHex() === made.out.script);
  const satoshis = Number(paid && paid.satoshis);
  if (!Number.isSafeInteger(satoshis) || satoshis < 1) return null;
  return {
    reference,
    alias: row.alias,
    identity_key: row.identity_key,
    satoshis,
    outputs: [{ ...made.out, satoshis }],
    status: 'pending',
  };
}

/** Parse a raw tx hex or BEEF hex. Returns { tx, beefHex|null }. */
function parseIncoming(hexOrBeef) {
  const hex = String(hexOrBeef || '').trim();
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length < 20) throw new Error('Not hex');
  try {
    const beef = Beef.fromString(hex, 'hex');
    const last = beef.txs[beef.txs.length - 1];
    const tx = last && beef.findAtomicTransaction(last.txid);
    if (tx) return { tx, beefHex: hex };
  } catch {
    /* not BEEF */
  }
  return { tx: Transaction.fromHex(hex), beefHex: null };
}

/** Each expected output must appear in the tx with the same script and ≥ satoshis. Returns vouts or null. */
function matchOutputs(tx, expected) {
  const used = new Set();
  const vouts = [];
  for (const e of expected) {
    const i = tx.outputs.findIndex(
      (o, idx) => !used.has(idx) && o.lockingScript.toHex() === e.script && Number(o.satoshis) >= Number(e.satoshis),
    );
    if (i < 0) return null;
    used.add(i);
    vouts.push(i);
  }
  return vouts;
}

/** The most payments one "delete anyway" can name; with more waiting there is nothing to agree to yet (the SQL too). */
const MAX_AGREED = 500;
/**
 * "Delete anyway": exactly the payments the owner was shown (a payments_waiting answer) and gives up, only from the signed
 * fields, as `<satoshis>;<references>` (comma-separated). The database deletes only what is within it. Resolves null for
 * anything else.
 */
const agreedLoss = (fields) => {
  const s = fields && fields.deleteAnyway;
  if (s === undefined || s === null || s === '') return {};
  const m = /^(0|[1-9]\d{0,15});([0-9a-f,]+)$/.exec(String(s));
  const references = m ? m[2].split(',') : [];
  if (!m || references.length > MAX_AGREED || !references.every((r) => /^[0-9a-f]{32}$/.test(r))) return null;
  return { agreed: { satoshis: Number(m[1]), references } };
};
const BAD_AGREED_LOSS = [400, { error: 'deleteAnyway must name the payments shown and their total' }];

/**
 * The answer when a delete changed nothing (store.deleteNames). `what`: 'this wallet' or 'this name'. Wallets already
 * installed show `error` as it is and then stop, so it says what to do next.
 */
const deleteRefused = ({ reason, waiting = 0, satoshis = 0, references = null }, what) => {
  if (reason === 'waiting') {
    const [who, them] = waiting > 1 ? [`${waiting} payments are`, 'them'] : ['1 payment is', 'it'];
    const error = `${who} still waiting for ${what}, so nothing was deleted here. Keep the wallet open for a few minutes to receive ${them}, then try again.`;
    return [409, { error, code: 'payments_waiting', waiting, satoshis: Number(satoshis), references }];
  }
  if (reason === 'blocked')
    return [
      409,
      {
        error: `${what === 'this name' ? 'This name' : 'One of your names'} still has payment records from a previous owner. Ask support to release it.`,
        code: 'name_blocked',
      },
    ];
  if (reason === 'gone') return [409, { error: 'That name is not on this wallet any more' }];
  return [503, { error: "Deleting isn't available right now. Please try again later.", code: 'delete_unavailable' }];
};

/**
 * Request handlers. `store` implements:
 *   getAlias(alias) → row|null            getAliasByKey(identityKey) → row|null
 *   insertAlias(row) → row|null (taken)   updateOwnAlias(alias, key, patch) → row|null (not theirs)
 *   renameAlias(from, to, key) → 'ok'|'taken'|'gone'
 *   (never an upsert on names: b-Aware #F-237)
 *   insertPayment(row)                    getPayment(reference) → row|null
 *   updatePayment(reference, patch) (throws when the payment is gone)
 *   listInbox(identityKey) → rows (status 'received')
 *   firstReceived(identityKey, txids) → Map(txid → ISO), the earliest over all their rows (optional; throws when unsure)
 *   listUnseen(identityKey) → rows (optional: 'pending' with a txid the network didn't have yet; receive)
 *   countRecentPayments(alias, sinceIso) → number
 *   listHeld(identityKey, alias?) → newest 'pending' payments with a txid; receiveHeld(reference, txid, iso) → true when
 *     this call made it received
 *   deleteNames(identityKey, { alias, agreed: { satoshis, references } }) → { deleted: true, aliases, payments } (counts),
 *     or { deleted: false, reason: 'waiting' (+ waiting, satoshis, references) | 'blocked' | 'gone' | 'unavailable' }
 *   deleteBinding(alias, key), deleteBindingsByKey(identityKey) (signed name bindings of released names)
 * `broadcast(tx, beefHex)` is optional: lib/paymailStore.js arcSubmit, resolving { txStatus, accepted, refused, … }.
 * Only `accepted: true` (or networkStatus 'seen') counts a payment or a name fee as on the network.
 */
/**
 * A renamed handle (bit-sign self-serve rename, PR #102): bit-sign's public profile API answers an old
 * name with the current handle for 90 days, so `$old@ourdomain` keeps receiving for the new name.
 * Public, read-only, no credentials. Env: BITSIGN_PUBLIC_URL (optional, default https://www.bchatx.com).
 * Returns the new alias, or null (unknown, not renamed, or bit-sign unreachable).
 */
async function bitsignRenamed(alias, env = process.env, f = fetch) {
  if (!ALIAS_RE.test(alias)) return null;
  const base = String(env.BITSIGN_PUBLIC_URL || 'https://www.bchatx.com').replace(/\/$/, '');
  try {
    const r = await f(`${base}/api/public/profile/${encodeURIComponent(alias)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const to = String((await r.json())?.handle || '')
      .replace(/^\$/, '')
      .toLowerCase();
    return to && to !== alias && ALIAS_RE.test(to) ? to : null;
  } catch {
    return null;
  }
}

const MAX_PLAIN_NAMES = 5;
/**
 * Does `identityKey` own the bit-sign name `alias`? Public GET
 * /api/public/handles/owner?handle=<name>&key=<pubkey> → {handle, matches, active, primary}; it never
 * returns the key. Env: BITSIGN_PUBLIC_URL (optional, default https://www.bchatx.com).
 * Returns { matches, active } (both false for a JSON 404 = no such name). Throws on anything else
 * (unreachable, 400, 5xx, an HTML 404 while the route isn't shipped, a wrong answer): callers fail closed.
 */
async function bitsignHandleOwner(alias, identityKey, env = process.env, f = fetch) {
  const base = String(env.BITSIGN_PUBLIC_URL || 'https://www.bchatx.com').replace(/\/$/, '');
  const r = await f(
    `${base}/api/public/handles/owner?handle=${encodeURIComponent(alias)}&key=${encodeURIComponent(identityKey)}`,
    { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) },
  );
  if (r.status === 404) {
    const j404 = await r.json().catch(() => null);
    if (j404 && typeof j404 === 'object') return { matches: false, active: false };
    throw new Error('bit-sign: owner lookup unavailable');
  }
  if (!r.ok) throw new Error(`bit-sign ${r.status}`);
  const j = await r.json();
  const handle = String(j?.handle || '')
    .replace(/^\$/, '')
    .toLowerCase();
  if (handle !== alias || typeof j?.matches !== 'boolean') throw new Error('bit-sign: bad owner answer');
  return { matches: j.matches === true, active: j.active === true };
}

function makeHandlers({
  store,
  env = process.env,
  broadcast,
  now = () => Date.now(),
  socialCheck = ticketSocialCheck,
  reservedOwners = RESERVED_OWNERS,
  // OpNS names (lib/opnsResolve.js) for pki / profile / verify only. Off under tests unless injected.
  opns = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => null
    : makeOpnsResolver({
        // Our own mint record first (migrations/20261028_name_token_locations.sql), never an indexer's.
        originOf: async (name) => (store.nameTokenOrigin ? (await store.nameTokenOrigin(name))?.origin : null),
      }),
  // Chain access for the 1 cent name fee (lib/nameFee.js); tests inject a mock.
  feeChain = nameFee.chain,
  // Owner of a bit-sign name (lib: bitsignHandleOwner). Tests inject their own. No handler reads it today;
  // the option is still accepted, bound as _handleOwner so lint passes.
  handleOwner: _handleOwner = (alias, identityKey) => bitsignHandleOwner(alias, identityKey, env),
  // Company offers (lib/offerReceipts.js): USD/BSV at receipt and the director's push. Off under tests unless injected.
  offerRate = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => null
    : () => offers.coingeckoRate(),
  notifyOffer = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => false
    : (handle, receipt) => offers.notifyDirector(handle, receipt, env),
  // Instant receipts (lib/paymailNotify.js): the recipient's open wallets and phones hear of a stored payment at once.
  // Off under tests unless injected.
  notifyPaid = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => ({ live: false, push: false })
    : (p) => paymailNotify.notifyPaymailReceived(p, { env, rate: () => offerRate(), handleOwner: _handleOwner }),
  // A GitHub gist proof check (lib/nameProof.js checkGist). Off under tests unless injected.
  gistCheck = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => ({ ok: false, error: 'gist checks are off in tests' })
    : (gist, alias, identityKey) => nameProof.checkGist(gist, alias, identityKey),
  // The provider's published signing keys (lib/nameProof.js). Off under tests unless injected.
  providerJwks = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => []
    : (provider) => nameProof.fetchJwks(provider),
  // Does the network have a txid? 'seen' | 'out' | 'missing' | 'unclear' (lib/paymailStore.js networkStatus: ARC, then
  // WhatsOnChain), asked when ARC's answer to a received payment wasn't a clear accept. Off under tests unless injected.
  network = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
    ? async () => 'unclear'
    : require('./paymailStore').networkStatus(env),
}) {
  const verifySignedOnce = makeReplayGuard();
  // Company paymails (PAYMAIL_COMPANIES): the alias row (identity key) is provisioned in the DB by the owner;
  // the env only says which aliases are companies, their registered name + number, and their directors.
  const companyOf = (alias) => offers.companies(env).get(String(alias || '').toLowerCase()) || null;
  const companyOut = (c) => ({ name: c.name, number: c.number, directors: c.directors });
  // Aliases are unique across all our domains (the store is keyed by alias alone).
  const handleOf = (alias, d = domain(env)) => `${alias}@${d}`;
  // A live forward (rename within 90 days, or a permanent extra name). Expired ones are released.
  const liveForward = async (alias) => {
    const fw = store.getForward ? await store.getForward(alias).catch(() => null) : null;
    if (!fw) return null;
    if (fw.expires_at && Date.parse(fw.expires_at) <= now()) {
      await store.deleteForward?.(alias).catch(() => {});
      return null;
    }
    return fw;
  };
  // A name reserved for a Google account that has no wallet yet (lib/paymailReserve.js): keyless until claimed.
  const liveReservation = reserve.makeReservationReader(store, now);
  // A name held for an X account (lib/xHolds.js), or null. A store without holds (or before the migration) has none.
  // Any other read error throws: register / names-add then fail closed rather than hand out a held name.
  // A hold never expires while its name has a row (security review, 11 Nov 2026), and a claimed-mark that was lost
  // is put back when the row's key proves the hold's X account.
  const holdLive = async (h) => {
    if (!h || h.released_at) return false;
    const row = h.claimed_at ? null : await store.getAlias(h.alias);
    if (row) await backfillClaimed(h, row);
    return xHolds.holdActive(h, now(), { registered: !!row });
  };
  const liveXHold = async (alias) => {
    if (!store.getXHold || !ALIAS_RE.test(alias)) return null;
    const h = await store.getXHold(alias);
    return (await holdLive(h)) ? h : null;
  };
  // The hold that governs `alias`: its own, or (security review: look-alikes) a live hold it reads as
  // (lib/xHolds.js nearHold). { hold, near } or null. Read errors throw: callers fail closed.
  const governingHold = async (alias) => {
    const exact = await liveXHold(alias);
    if (exact) return { hold: exact, near: false };
    if (!store.listXHolds || !ALIAS_RE.test(alias)) return null;
    for (const h of await store.listXHolds())
      if (h.alias !== alias && xHolds.holdGuardsNear(h) && xHolds.nearHold(alias, h.alias) && (await holdLive(h)))
        return { hold: h, near: true };
    return null;
  };
  // An X sign-in that was offered for the held name itself but is not its X account gets the plain refusal.
  const holdRefusal = (gate, body) =>
    gate.near
      ? xHolds.nearMessage(gate.hold)
      : body && body.xAttestation
        ? xHolds.X_OWNER_ONLY
        : xHolds.holdMessage(gate.hold);
  // The same refusal, but when the requester's key is proven linked (a stored X link: lib/xHolds.js linkedHolds) to an
  // X account that holds a DIFFERENT live name, say so (owner, 11 Dec 2026: @bethebroadcast held casey@, tried another
  // name and read "reserved" as a failed X link). Only the requester's own hold is named, never another account's;
  // anything unreadable falls back to the plain refusal. Signed requests only (register, names-add): `available` is an
  // unsigned GET whose ?key= anyone can type, so it keeps the plain refusal and never names a key's hold.
  const holdRefusalFor = async (gate, body, key) => {
    const plain = holdRefusal(gate, body);
    const k = String(key || '').toLowerCase();
    if (!PUBKEY_RE.test(k) || !store.listXHolds) return plain;
    try {
      const other = String(gate.hold.x_user_id || '');
      const candidates = (await store.listXHolds()).filter(
        (h) => h && !h.released_at && h.alias !== gate.hold.alias && String(h.x_user_id || '') !== other,
      );
      const own = [];
      for (const h of await xHolds.linkedHolds(candidates, k, store)) if (await holdLive(h)) own.push(h);
      return xHolds.ownHoldMessage(own, gate) || plain;
    } catch {
      return plain;
    }
  };
  // Record the first claim under a hold. A failure is logged and retried; holdLive also keeps the hold alive while the
  // name has a row and re-marks it from there, so a lost mark can never let the hold lapse under its holder.
  const markHeldClaimed = async (hold, alias, key) => {
    if (!hold || !store.markXHoldClaimed) return;
    for (let i = 0; i < 3; i++) {
      try {
        await store.markXHoldClaimed(alias, key, new Date(now()).toISOString());
        hold.claimed_at = hold.claimed_at || new Date(now()).toISOString();
        return;
      } catch (e) {
        console.error('x-hold claimed-mark failed', alias, i + 1, String(e && e.message ? e.message : e).slice(0, 120));
      }
    }
  };
  const backfillClaimed = async (h, row) => {
    if (h.claimed_at || !row || !(await xHolds.keyHoldsIt(h, row.identity_key, store))) return;
    await markHeldClaimed(h, h.alias, String(row.identity_key).toLowerCase());
  };
  const publicAlias = async (handle) => {
    const p = parseHandleParts(handle, env);
    if (!p || TOMB_RE.test(p.alias)) return [404, { error: 'not-found' }];
    let row = await store.getAlias(p.alias);
    let forward = null;
    // An old (or extra) name forwards to the wallet's name (one hop), so payments to it still arrive. The forward
    // is a logged row the owner's own wallet created (rename / remove-extra-name), and pki says so out loud
    // (`forward`) so the payer's wallet shows "old@ forwards to new@" instead of silently swapping names.
    if (!row) {
      const fw = await liveForward(p.alias);
      if (fw) {
        row = await store.getAlias(fw.to_alias);
        if (row && row.identity_key !== fw.identity_key) row = null;
        if (row) forward = { from: p.alias, to: row.alias, expiresAt: fw.expires_at || null };
      }
    }
    // ⚠ No bit-sign fallback (owner, 28 Oct 2026). bit-sign's public profile answers ANY handle on an account with
    // that account's active handle (an inactive bChatX handle, a merge, a rename), so `boase@` was silently served
    // as `b0asex@`. A name resolves only to its own row or an explicit forward row; anything else is "no such name".
    // A reserved name (quiet wallet, not claimed yet) has no key: it answers "not set up yet" and nothing else. No
    // key, no outputs, no OpNS or other fallback (publicIdentity stops on `not-active`).
    if (!row && (await liveReservation(p.alias))) return [404, NOT_ACTIVE];
    if (!row) return [404, { error: 'not-found' }];
    return [200, { ...row, _domain: p.domain, ...(forward && { _forward: forward }) }];
  };
  // A claimed alias (or its forward / rename) always wins; only then is the handle tried as an OpNS
  // name bound on chain to an identity key. Read-only answers: no payments, inbox or ord address.
  const publicIdentity = async (handle) => {
    const [s, row] = await publicAlias(handle);
    if (s === 200 || (row && row.error === NOT_ACTIVE.error)) return [s, row];
    const p = parseHandleParts(handle, env);
    if (!p) return [s, row];
    const o = await opns(p.alias, domains(env)).catch(() => null);
    if (!o) return [s, row];
    return [
      200,
      { alias: p.alias, identity_key: o.identityKey, display_name: o.displayName, _domain: p.domain, _opns: true },
    ];
  };

  /**
   * Two full payments for one offer recorded at the same moment: neither saw the other before it was written. Looked at
   * again right after, the first one stands and the others are marked as extra, whoever looks.
   */
  const settleTwins = async (ref, receipt, txid) => {
    if (receipt.status !== FULL || !store.listReceiptsByRef || !store.markDuplicateReceipt) return;
    try {
      const full = ((await store.listReceiptsByRef(ref)) || []).filter((r) => r.status === FULL);
      for (const extra of full.slice(1)) {
        const kept = extra.txid === txid ? receipt : (await store.getReceipt(extra.txid))?.record;
        if (!kept) continue;
        const record = { ...kept, status: 'received_duplicate', duplicateOf: full[0].txid };
        await store.markDuplicateReceipt(extra.txid, record);
        if (extra.txid === txid) Object.assign(receipt, record);
      }
    } catch (e) {
      console.error('offer receipt: twins not checked', txid, ref, String(e?.message || e).slice(0, 120));
    }
  };

  // Receipt for a payment to a company paymail carrying the offer OP_RETURN (template §B). allotment: null, always.
  const recordOfferReceipt = async (co, row, tx, txid, vouts, body) => {
    if (!store.getOffer || !store.insertReceipt) return null;
    const op = offers.parseOfferOpReturn(tx);
    if (!op) return null;
    const offer = await store.getOffer(op.ref);
    if (!offer || offer.alias !== row.alias) return null;
    if (store.getReceipt && (await store.getReceipt(txid))) return null;
    const meta = (body && body.metadata && body.metadata.offer) || {};
    const subscriberKey = String(meta.identityKey || '').toLowerCase();
    const subscriberSig = /^[0-9a-f]{16,200}$/i.test(String(meta.signature || '')) ? String(meta.signature) : null;
    const sigOk = subscriberSig
      ? await offers.verifyOfferSig({
          key: subscriberKey,
          ref: op.ref,
          role: 'subscriber',
          hash: op.completedHash,
          sig: subscriberSig,
        })
      : false;
    const sats = vouts.reduce((a, v) => a + Number(tx.outputs[v].satoshis), 0);
    const picked = offers.pickRate(meta.rateUsdPerBsv, await offerRate().catch(() => null));
    const firstSeen = new Date(now()).toISOString();
    // Already paid in full by another payment? Then this one is extra (refund it), never a second allotment.
    // Unreadable = treated as paid already: held as a duplicate rather than risk allotting twice.
    let paidBy = null;
    if (store.listReceiptsByRef) {
      try {
        const earlier = (await store.listReceiptsByRef(op.ref)) || [];
        paidBy = earlier.find((r) => r.txid !== txid && r.status === FULL)?.txid ?? null;
      } catch (e) {
        console.error(
          'offer receipt: earlier receipts unreadable, held as duplicate',
          txid,
          op.ref,
          String(e?.message || e).slice(0, 120),
        );
        paidBy = true;
      }
    }
    const receipt = offers.buildReceipt({
      company: co,
      offer,
      payment: {
        txid,
        vout: vouts,
        satoshis: sats,
        rate: picked ? picked.rate : 0,
        rateSource: picked ? picked.source : offers.RATE_UNAVAILABLE,
        rateAt:
          picked && picked.source.startsWith('payer') && meta.rateAt ? String(meta.rateAt).slice(0, 40) : firstSeen,
        usdValue: picked ? offers.usdValueOf(sats, picked.rate) : '0.00',
        firstSeen,
      },
      completedHash: op.completedHash,
      subscriberSig,
      checks: {
        offereeKeyMatches: subscriberKey === offer.offeree_key,
        subscriberSigValid: sigOk && subscriberKey === offer.offeree_key,
        completedHashFromChain: true,
      },
      alias: row.alias,
      domain: row._domain || domain(env),
      now: now(),
      paidBy,
    });
    await store.insertReceipt({ txid, ref: op.ref, alias: row.alias, status: receipt.status, record: receipt });
    await settleTwins(op.ref, receipt, txid);
    await notifyOffer(offer.director_handle, receipt).catch(() => false);
    return receipt;
  };

  /**
   * Deliveries `receive` kept 'pending' with a txid because the network didn't have them yet: each one the network has
   * now becomes 'received' and is collected like any other. A few at most, checked together within a short budget, so a
   * delivery that never lands (or a forged one) can't hold the inbox up. No push: the wallet asking is collecting.
   */
  const promoteSeen = async (identityKey) => {
    if (!store.listUnseen) return;
    const rows = (await store.listUnseen(identityKey).catch(() => [])).slice(0, 5);
    if (!rows.length) return;
    const work = Promise.all(
      rows.map(async (p) => {
        if (!p.txid || (await Promise.resolve(network(p.txid)).catch(() => 'unclear')) !== 'seen') return;
        await store.updatePayment(p.reference, { status: 'received', received_at: new Date(now()).toISOString() });
      }),
    ).catch(() => undefined);
    let timer;
    await Promise.race([work, new Promise((r) => (timer = setTimeout(r, PROMOTE_BUDGET_MS)))]);
    clearTimeout(timer);
  };

  /**
   * The owner is deleting a name: one quick look at the deliveries to it that weren't confirmed. One the network has now
   * is received, with the receipt and the notice an ordinary delivery gets, and so waits to be collected. Anything else,
   * a failure or no time left included, changes nothing: the database sets those aside.
   */
  const lookAtHeld = async (key, alias) => {
    if (!store.listHeld) return;
    const look = async ({ reference, txid }) => {
      if ((await network(txid)) !== 'seen') return;
      const pay = await store.getPayment(reference);
      if (!pay || !(await store.receiveHeld(reference, txid, new Date(now()).toISOString()))) return;
      const main = store.getAliasByKey ? await store.getAliasByKey(key).catch(() => null) : null;
      await paymailNotify.inBackground(
        notifyPaid({
          identityKey: key,
          aliases: [pay.alias, main && main.alias].filter(Boolean),
          satoshis: pay.satoshis,
          sender: String(pay.sender_handle || ''),
        }),
      );
      const co = companyOf(pay.alias);
      if (!co) return;
      const { tx } = parseIncoming(pay.beef || pay.raw_tx);
      const vouts = pay.outputs.map((o) => o.vout);
      await recordOfferReceipt(co, { alias: pay.alias }, tx, txid, vouts, {});
    };
    const failed = (e) =>
      console.error('paymail held look failed', String(e && e.message ? e.message : e).slice(0, 200));
    const rows = await store.listHeld(key, alias).catch((e) => (failed(e), []));
    const all = Promise.all(rows.map((p) => look(p).catch(failed)));
    let timer;
    await Promise.race([all, new Promise((r) => (timer = setTimeout(r, PROMOTE_BUDGET_MS)))]);
    clearTimeout(timer);
  };

  /**
   * Check and record the payment for a priced name. Resolves { fee } (null for a free name, else the receipt row
   * just written) or { error: [status, body] } to send. One fee txid pays for one name.
   * The receipt is written BEFORE the name (it fails closed, and the atomic txid insert stops one payment
   * racing for two names). If the name write then loses a race (#F-237), releaseNameFee puts the payment back.
   */
  const payForName = async ({ alias, key, body, kind, free = false }) => {
    // A reserved name's designated owner (e.g. bCorp's held names) takes it without paying, and so does the X account
    // a name is held for (lib/xHolds.js: `free` is only set after that proof).
    if (free || mayClaimReserved(alias, key, reservedOwners)) return { fee: null };
    const usd = nameFee.namePriceUsd(alias);
    const address = nameFee.feeAddress(env);
    if (!usd || !address) return { fee: null };
    const priceOut = { address, usd };
    const chk = await nameFee.checkFeeTx({
      txid: String(body.fields?.feeTxid || '').toLowerCase(),
      key,
      alias,
      usd,
      txHex: body.feeTx,
      address,
      c: feeChain,
      broadcast,
      parse: parseIncoming,
      seen: store.getFeeSeen && { get: store.getFeeSeen, put: store.putFeeSeen },
    });
    if (!chk.ok) return { error: [402, { error: chk.error, namePrice: priceOut }] };
    if (!store.useFeeTx) return { error: [503, { error: 'Name payments are not available right now' }] };
    const fee = {
      txid: String(body.fields.feeTxid).toLowerCase(),
      identity_key: key,
      alias,
      satoshis: chk.satoshis,
      usd: chk.usd,
      rate: chk.rate,
      kind,
    };
    const fresh = await store.useFeeTx(fee);
    return fresh ? { fee } : { error: [409, { error: 'That payment already paid for a name' }] };
  };
  /**
   * The name was just taken by another wallet after this request's fee was recorded (#F-237). The receipt row is
   * deleted again so the payment is NOT consumed: the fee tx commits to this name + this wallet, so it can pay for
   * this name if it is ever free, and it is the proof for a refund. If the release itself fails, the receipt stays
   * and the log line names the txid for a manual refund. Resolves the 409 body.
   */
  const NAME_TAKEN_MSG = 'That name was just taken';
  const releaseNameFee = async (fee) => {
    if (!fee) return { error: NAME_TAKEN_MSG };
    let released = false;
    try {
      if (store.releaseFeeTx) {
        await store.releaseFeeTx(fee);
        released = true;
      }
    } catch (e) {
      console.error('name fee release failed', fee.txid, String(e && e.message ? e.message : e).slice(0, 200));
    }
    // No key material here: txid, alias and the public identity key only.
    console.error(
      'name fee unused: the name write lost (taken or changed meanwhile)',
      fee.txid,
      fee.alias,
      fee.identity_key,
      released,
    );
    return {
      error: `${NAME_TAKEN_MSG}. Your payment was not used${released ? ' and can still pay for this name if it becomes free' : ''}. Contact support for a refund.`,
      feeTxid: fee.txid,
      feeUnused: true,
    };
  };

  /**
   * Hold `from` for this wallet while it is renamed away (#F-237): a forward to `to`, written BEFORE the rename,
   * so the name always answers (its row, then the forward) and is never free to claim. Never written over an
   * existing forward: if one is there it is another request of this same wallet (a double submit, a second device)
   * and is pointed at this request's new name instead. Each request stamps the hold's expiry (exactly 90 days, to
   * the millisecond) with random microsecond digits, a request mark: a hold this request made is recognised only
   * while nobody else has touched it (two requests of one wallet in the same millisecond share a mark 1 in 1000
   * times). Resolves { created, expiresAt } or null.
   */
  const holdName = async (from, to, key) => {
    const micro = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
    const expiresAt = new Date(now() + FORWARD_MS).toISOString().replace(/Z$/, `${micro}Z`);
    const row = { from_alias: from, to_alias: to, identity_key: key, expires_at: expiresAt };
    for (let i = 0; i < 2; i++) {
      if (await store.holdForward(row)) return { created: true, expiresAt };
      if (await store.repointOwnForward(from, key, to, { expiresAt })) return { created: false, expiresAt };
      // A forward of ANOTHER key from a name whose row is ours is stale, expired or not: a leftover from before a
      // handover (or a database edit). Re-check the row, drop exactly that forward and try once more. If the row is
      // not ours (any more), refuse.
      const fw = await store.getForward(from).catch(() => null);
      if (!fw) continue;
      if (String(fw.identity_key).toLowerCase() === key) continue;
      const owned = await store.getAlias(from).catch(() => null);
      if (!owned || String(owned.identity_key).toLowerCase() !== key) break;
      await store.deleteOwnForward(from, fw.identity_key, { to: fw.to_alias, expiresAt: fw.expires_at });
    }
    return null;
  };
  /**
   * After a rename that did NOT happen. The hold is removed only when THIS request created it and nobody has touched
   * it since (same target, same expiry stamp), and the old name is still a live row of this wallet (its row answers
   * again). If the old name is now ANOTHER key's live row (handed over while this request ran), this wallet's hold
   * from it is stale by definition: the one this request wrote (its mark) is removed. If the old name has gone
   * (another request of this wallet renamed or removed it), the hold stays and is pointed at the wallet's current
   * name if it still points at this request's failed target.
   */
  const dropHold = async (hold, from, to, key) => {
    if (!hold) return;
    const still = await store.getAlias(from).catch(() => null);
    if (still && String(still.identity_key).toLowerCase() === key) {
      if (hold.created) await store.deleteOwnForward(from, key, { to, expiresAt: hold.expiresAt });
      return;
    }
    if (still) {
      await store.deleteOwnForward(from, key, { to, expiresAt: hold.expiresAt });
      return;
    }
    const main = await store.getAliasByKey(key).catch(() => null);
    if (main && main.alias !== to) await store.repointOwnForward(from, key, main.alias, { onlyIfTo: to });
  };

  // Provable names (docs/PROVABLE-NAMES.md): the provider keys archived in the public name log, oldest first.
  const archivedKeys = async (provider) =>
    ((store.providerKeys && (await store.providerKeys(nameProof.jwksAlias(provider)).catch(() => []))) || [])
      .map((r) => {
        try {
          const n = JSON.parse(r.note);
          return n && n.kid && n.jwk ? { kid: n.kid, jwk: n.jwk, firstSeen: r.created_at } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  // Archive every key the provider publishes now that the log hasn't seen (first-seen date = the log entry's).
  const archiveKeys = async (provider, live) => {
    const known = new Set((await archivedKeys(provider)).map((k) => k.kid));
    for (const k of live) {
      if (known.has(k.kid)) continue;
      await store.logName({
        alias: nameProof.jwksAlias(provider),
        action: 'jwks',
        actor: 'server',
        note: JSON.stringify({ provider, kid: k.kid, jwk: k.jwk }),
      });
      known.add(k.kid);
    }
  };
  /** Keep a proof and log it publicly (the raw token / gist evidence goes in the log note). */
  const storeProof = async (p, kid, signature, live) => {
    if (live) await archiveKeys(p.provider, live);
    await store.putProof(p);
    await store.logName({
      alias: p.alias,
      identity_key: p.identity_key,
      action: 'prove',
      actor: 'owner',
      signature: String(signature || '').toLowerCase(),
      note: JSON.stringify({ provider: p.provider, sub: p.sub, kid: kid || null, idToken: p.id_token }),
    });
  };
  /**
   * Claiming `slug.linkedin`: the ticket's LinkedIn-signed ID token must prove this wallet's key, and that LinkedIn
   * account (sub) must not already hold another `.linkedin` name. Returns {proof, kid, live} or {error, status}.
   */
  const linkedinBinding = async (alias, identityKey, social) => {
    if (!store.putProof) return { error: 'LinkedIn names are not available right now', status: 503 };
    const t = social && openTicket(social.ticket, social.secret, env);
    if (!t || t.provider !== 'linkedin' || !t.id_token) return { error: 'Sign in with LinkedIn first' };
    const live = await providerJwks('linkedin').catch(() => []);
    const v = nameProof.verifyIdToken(t.id_token, {
      provider: 'linkedin',
      aud: env.LINKEDIN_CLIENT_ID,
      identityKey,
      keys: live,
      now: now(),
    });
    if (!v.ok) return { error: v.error, status: 400 };
    const sub = String(v.claims.sub);
    const other = store.getProofBySub ? await store.getProofBySub('linkedin', sub) : null;
    if (other && other.alias !== alias)
      return { error: `This LinkedIn account already has ${other.alias}`, status: 409 };
    return {
      kid: v.kid,
      live,
      proof: {
        alias,
        provider: 'linkedin',
        sub,
        identity_key: identityKey,
        id_token: t.id_token,
        created_at: new Date(now()).toISOString(),
      },
    };
  };
  /** A name's stored proof as served publicly, with the archived key it was signed by. */
  const proofOut = async (p) => {
    if (p.provider === 'github') return nameProof.gistProofOut(p);
    const kid = nameProof.decode(p.id_token)?.header?.kid;
    const keys = (await archivedKeys(p.provider)).filter((k) => k.kid === kid);
    return {
      provider: p.provider,
      sub: p.sub,
      identityKey: p.identity_key,
      idToken: p.id_token,
      provenAt: p.created_at,
      keys,
      scheme: 'OpenID Connect ID token; nonce = sha256("bwalletx-name-proof|v1|" + identityKey) hex',
    };
  };
  // A name no one has: no row, no live forward, no X hold (exact or look-alike) and no live reservation.
  const nameFree = async (alias) =>
    !(await store.getAlias(alias)) &&
    !(await liveForward(alias)) &&
    !(await governingHold(alias)) &&
    !(await liveReservation(alias));
  // Quiet-wallet reservations (lib/paymailReserve.js): reserve / reserve-touch / reserve-resolve (services),
  // reserve-mine / reserve-claim (the wallet), reserve-sweep (admin).
  const reserveHandlers = reserve.makeReserveHandlers({
    store,
    env,
    now,
    handleOf: (alias) => handleOf(alias),
    validAlias,
    priceUsd: (alias) => nameFee.namePriceUsd(alias),
    isSocial: (alias) => SOCIAL_RE.test(alias),
    nameFree,
    liveReservation,
    liveForward,
    governingHold,
    verifySignedOnce,
    openTicket,
    verifyIdToken: nameProof.verifyIdToken,
    providerJwks,
    cleanDisplayName,
    defaultDisplayName,
    brandBlocked: (identityKey, name) =>
      !BRAND_KEYS.includes(identityKey) && brandInDisplayName(cleanDisplayName(name)),
    displayNameMsg: DISPLAY_NAME_MSG,
    maxPlainNames: MAX_PLAIN_NAMES,
    hashIp: (ip) => hashIp(ip, env),
    adminOk: (given) => adminOk(given, env),
  });

  return {
    ...reserveHandlers,
    caps: async () => [200, capabilities(env)],

    // What the app needs before claiming a name (owner pricing, 27 Oct 2026): names of 5+ characters are free;
    // shorter ones cost namePrices.tiers[length] USD, paid to namePrices.address. nameFee (the old flat 1 cent)
    // is null, so older apps claim free names without paying. namePrices null = all names free (fee off).
    config: async () => {
      const address = nameFee.feeAddress(env);
      return [
        200,
        {
          nameFee: null,
          namePrices: address ? { address, tiers: nameFee.PRICE_TIERS } : null,
          nameChangeDays: CHANGE_COOLDOWN_MS / 86_400_000,
        },
      ];
    },

    pki: async ({ handle }) => {
      const [s, row] = await publicIdentity(handle);
      if (s !== 200) return [s, row];
      const out = { bsvalias: '1.0', handle: handleOf(row.alias, row._domain), pubkey: row.identity_key };
      // A company paymail says whose it is (name, number, directors); the payer's wallet checks the seal against it.
      const co = !row._opns && companyOf(row.alias);
      if (co) out.company = companyOut(co);
      // The owner's signed binding (docs/NAME-BINDINGS.md): lets any wallet check, without trusting us, that the
      // key's holder put this name on this key. Only a binding signed by the key now served is returned.
      const b = row.alias && store.getBinding ? await store.getBinding(row.alias).catch(() => null) : null;
      if (b && String(b.identity_key).toLowerCase() === String(row.identity_key).toLowerCase())
        out.binding = bindingOut(b);
      // Provable names: the provider-signed proof, so the payer's wallet checks it without trusting us.
      const pr =
        row.alias && store.getProof && (nameProof.providerForAlias(row.alias) || /\.github$/.test(row.alias))
          ? await store.getProof(row.alias).catch(() => null)
          : null;
      if (pr && String(pr.identity_key).toLowerCase() === String(row.identity_key).toLowerCase())
        out.proof = await proofOut(pr);
      // Asked for a forwarded name: say so. `handle` and `binding` are the target's; the wallet checks the
      // binding against `forward.to` and tells the payer "from@ forwards to to@ (same owner)".
      if (row._forward)
        out.forward = {
          from: handleOf(row._forward.from, row._domain),
          to: handleOf(row._forward.to, row._domain),
          expiresAt: row._forward.expiresAt,
        };
      return [200, out];
    },

    // Signed name binding: the name's current owner signs "alias -> my key, version seq" (seq must go up).
    bind: async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'bind', now());
      if (sigErr) return [401, { error: sigErr }];
      const identityKey = String(body.identityKey).toLowerCase();
      const f = body.fields || {};
      const alias = String(f.alias || '').toLowerCase();
      const seq = Number(f.seq);
      if (!alias || !Number.isInteger(seq) || seq < 1) return [400, { error: 'alias and seq' }];
      const row = await store.getAlias(alias);
      if (!row || String(row.identity_key).toLowerCase() !== identityKey)
        return [403, { error: 'Only the wallet the name points to can sign its binding' }];
      const prev = await store.getBinding(alias);
      // Once another key has signed this name, only a two-party handover (its release + this key's accept) can
      // rebind it: a name moved any other way stays unsigned for its new key, and payers see that.
      if (prev && String(prev.identity_key).toLowerCase() !== identityKey)
        return [409, { error: 'This name was signed by another wallet; it can only move by a signed handover' }];
      if (prev && Number(prev.seq) >= seq) return [409, { error: 'seq must go up', seq: Number(prev.seq) }];
      if (tooFarAhead(seq, prev)) return [400, { error: SEQ_TOO_HIGH, seq: Number(prev?.seq) || 0 }];
      const b = {
        alias,
        identity_key: identityKey,
        seq,
        signature: String(body.signature).toLowerCase(),
        signed_at: new Date(Number(body.timestamp)).toISOString(),
      };
      await store.putBinding(b);
      await store.logName({
        alias,
        identity_key: identityKey,
        action: 'bind',
        actor: 'owner',
        seq,
        signature: b.signature,
        note: String(body.timestamp),
      });
      return [200, { binding: bindingOut(b) }];
    },

    // Two-party handover, step 1: the name's current owner signs "alias -> key B, version seq". Nothing moves yet.
    'handover-release': async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'release', now());
      if (sigErr) return [401, { error: sigErr }];
      const from = String(body.identityKey).toLowerCase();
      const f = body.fields || {};
      const alias = String(f.alias || '').toLowerCase();
      const to = String(f.to || '').toLowerCase();
      const seq = Number(f.seq);
      if (!alias || !PUBKEY_RE.test(to) || to === from || !Number.isInteger(seq) || seq < 1)
        return [400, { error: 'alias, to and seq' }];
      const row = await store.getAlias(alias);
      if (!row || String(row.identity_key).toLowerCase() !== from)
        return [403, { error: 'Only the wallet the name points to can hand it over' }];
      const b = await store.getBinding(alias);
      // Whoever signed it: accepting checks the release against the newest version there is, so one below it could
      // never be accepted. That is the case for a name moved here with the last owner's signature still on it.
      const floor = Number(b?.seq) || 0;
      if (seq <= floor) return [409, { error: 'seq must go up', seq: floor }];
      if (tooFarAhead(seq, b)) return [400, { error: SEQ_TOO_HIGH, seq: Number(b?.seq) || 0 }];
      await store.putHandover({
        alias,
        from_key: from,
        to_key: to,
        seq,
        release_sig: String(body.signature).toLowerCase(),
        release_ts: Number(body.timestamp),
      });
      return [200, { pending: { alias, to, seq } }];
    },

    // The owner takes back a release that hasn't been accepted.
    'handover-cancel': async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'release-cancel', now());
      if (sigErr) return [401, { error: sigErr }];
      const alias = String(body.fields?.alias || '').toLowerCase();
      // One atomic DELETE by alias + releasing key: an accept racing it either got the row first or finds none.
      const h = await store.cancelHandover(alias, String(body.identityKey).toLowerCase());
      if (!h) return [404, { error: 'No handover to cancel' }];
      return [200, { cancelled: alias }];
    },

    // Names offered to this key, waiting for it to accept (public: keys and names are public).
    'handovers-for': async (q) => {
      const key = String(q.key || '').toLowerCase();
      if (!PUBKEY_RE.test(key)) return [400, { error: 'key' }];
      return [200, { handovers: await store.handoversFor(key) }];
    },

    // Step 2: the new owner signs the binding for the same seq. Only then does the name move. The release travels
    // with the binding, so any wallet can check both signatures.
    'handover-accept': async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'bind', now());
      if (sigErr) return [401, { error: sigErr }];
      const to = String(body.identityKey).toLowerCase();
      const alias = String(body.fields?.alias || '').toLowerCase();
      const seq = Number(body.fields?.seq);
      if (!Number.isInteger(seq) || seq < 1) return [404, { error: 'No handover of that name to you' }];
      // A social name (b0asex.x) moves only to a wallet that has just signed in as that exact account (owner,
      // 13 Dec 2026), the same check register makes. Checked BEFORE the claim, so a refusal leaves the offer
      // waiting. LinkedIn names have no public @name to match (only a key-bound ID token), so they can't move yet.
      if (SOCIAL_RE.test(alias)) {
        if (suffixOf(alias) === 'linkedin') return [403, { error: "LinkedIn names can't be sent yet" }];
        if (await socialCheck(alias, body.social, env, to)) return [403, { error: socialAcceptHint(alias) }];
      }
      // Claimed (deleted) first, atomically: a cancel or a second accept racing this one finds nothing. Once claimed
      // it is spent, even if the move below is refused (the release no longer matches the name).
      const h = await store.claimHandover(alias, to, seq);
      if (!h) return [404, { error: 'No handover of that name to you' }];
      const row = await store.getAlias(alias);
      if (!row || String(row.identity_key).toLowerCase() !== h.from_key)
        return [409, { error: 'The name changed hands since the release' }];
      // Its owner may have signed a newer version since the release, and payers go by the highest they have seen: the
      // older one never replaces it. Nor does one so far ahead that little is left above it. The name stays where it is.
      const cur = await store.getBinding(alias);
      if ((cur && Number(cur.seq) >= seq) || tooFarAhead(seq, cur))
        return [409, { error: 'The name changed since it was sent. Ask for it to be sent again' }];
      // Explicit: moves only while the name still points at the releasing key (no blind PATCH by alias). A refused
      // move spends the handover (the release no longer matches the name); a move that FAILED (an error) puts the
      // claimed handover back, unless a new one was written meanwhile, so the recipient can accept again.
      let moved;
      try {
        moved = await store.moveAlias(alias, to, h.from_key);
      } catch (e) {
        await store.restoreHandover?.(h).catch(() => {});
        throw e;
      }
      if (!moved) return [409, { error: 'The name changed hands since the release' }];
      const b = {
        alias,
        identity_key: to,
        seq,
        signature: String(body.signature).toLowerCase(),
        signed_at: new Date(Number(body.timestamp)).toISOString(),
        from_key: h.from_key,
        release_sig: h.release_sig,
        release_ts: Number(h.release_ts),
      };
      // The new owner's binding first: if anything after the move failed before it, the old owner's binding would
      // stay and `bind` would refuse the new owner for good (the handover is already spent).
      await store.putBinding(b);
      // The name now belongs to `to`: forwards the old owner still held from it (rename holds, removed-name
      // forwards) are dropped, or they would block the new owner's own rename and outlive an unlink. Best effort:
      // holdName and unlink also treat another key's forward from a row the caller owns as stale.
      await Promise.resolve(store.deleteForward?.(alias)).catch((e) =>
        console.error('handover: forward cleanup failed', alias, String(e && e.message ? e.message : e).slice(0, 200)),
      );
      await store.logName({
        alias,
        identity_key: to,
        prev_identity_key: h.from_key,
        action: 'bind',
        actor: 'owner',
        seq,
        signature: b.signature,
        note: `handover: release ${h.release_sig} at ${h.release_ts}; accept at ${body.timestamp}`,
      });
      return [200, { binding: bindingOut(b) }];
    },

    // Provable names, step 1 (docs/PROVABLE-NAMES.md): the owner of `name.gmail` signs in with Google with
    // proof_key = their identity key, and sends the ticket here signed by that key. We check the ID token as any
    // wallet will (signature by Google's published key, iss, aud = our client id, nonce = this key, the email gives
    // this name), refuse a different Google account (sub) for a name that already has a proof, archive Google's keys
    // in the name log, and keep the raw ID token as the name's proof. Nothing else from the sign-in is kept.
    prove: async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'prove', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!store.putProof) return [503, { error: 'Name proofs are not available right now' }];
      const identityKey = String(body.identityKey).toLowerCase();
      const alias = String(body.fields?.alias || '').toLowerCase();
      const provider = nameProof.providerForAlias(alias);
      if (!provider) return [400, { error: 'Only source-tagged names (like name.gmail) can be proven' }];
      const t = openTicket(body.ticket, body.secret, env);
      if (!t) return [401, { error: 'That sign-in has expired. Please sign in again.' }];
      if (t.provider !== provider || !t.id_token)
        return [400, { error: `Sign in with ${nameProof.PROVIDERS[provider].label} for this wallet first` }];
      const live = await providerJwks(provider).catch(() => []);
      const v = nameProof.verifyIdToken(t.id_token, {
        provider,
        aud: env[nameProof.PROVIDERS[provider].aud],
        identityKey,
        keys: live,
        now: now(),
      });
      if (!v.ok) return [400, { error: v.error }];
      // Google: the email gives the name. LinkedIn: no name in the token, so the account (sub) the name was bound to
      // at claim must match.
      if (provider !== 'linkedin' && nameProof.aliasForClaims(provider, v.claims) !== alias)
        return [403, { error: 'That sign-in is for a different name' }];
      const row = await store.getAlias(alias);
      if (!row || String(row.identity_key).toLowerCase() !== identityKey)
        return [403, { error: 'Only the wallet the name points to can prove it' }];
      const prev = await store.getProof(alias);
      if (prev && prev.sub !== String(v.claims.sub))
        return [409, { error: 'This name was proven by a different account' }];
      if (!prev && provider === 'linkedin') return [403, { error: 'This name was not claimed with LinkedIn' }];
      const p = {
        alias,
        provider,
        sub: String(v.claims.sub),
        identity_key: identityKey,
        id_token: t.id_token,
        created_at: new Date(now()).toISOString(),
      };
      await storeProof(p, v.kid, body.signature, live);
      return [200, { proof: await proofOut(p) }];
    },

    // GitHub has no signed ID token (PROVABLE-NAMES.md step 2). The owner of `login.github` posts a public gist whose
    // text is the statement "bwalletx-name-proof|v1|<alias>|<identity key>" and, on the next line, their wallet's
    // signature of it. We check the gist's owner is that GitHub login and the signature is this key's, then keep the
    // gist id as the proof. Any wallet can repeat the check against api.github.com itself.
    'prove-gist': async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'prove-gist', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!store.putProof) return [503, { error: 'Name proofs are not available right now' }];
      const identityKey = String(body.identityKey).toLowerCase();
      const alias = String(body.fields?.alias || '').toLowerCase();
      if (!alias.endsWith('.github') || !SOCIAL_RE.test(alias)) return [400, { error: 'Only name.github names' }];
      const row = await store.getAlias(alias);
      if (!row || String(row.identity_key).toLowerCase() !== identityKey)
        return [403, { error: 'Only the wallet the name points to can prove it' }];
      const g = await gistCheck(String(body.fields?.gist || ''), alias, identityKey);
      if (!g.ok) return [400, { error: g.error }];
      const prev = await store.getProof(alias);
      if (prev && prev.sub !== g.sub) return [409, { error: 'This name was proven by a different account' }];
      const p = {
        alias,
        provider: 'github',
        sub: g.sub,
        identity_key: identityKey,
        id_token: nameProof.gistEvidence(g),
        created_at: new Date(now()).toISOString(),
      };
      await storeProof(p, null, body.signature);
      return [200, { proof: await proofOut(p) }];
    },

    // Public: a name's provider-signed proof (GET /api/paymail/name-proof/<handle>).
    'name-proof': async ({ handle }) => {
      const parts = parseHandleParts(handle, env);
      if (!parts || !store.getProof) return [404, { error: 'not-found' }];
      const p = await store.getProof(parts.alias);
      if (!p) return [404, { error: 'No proof for that name' }];
      return [200, { alias: parts.alias, ...(await proofOut(p)) }];
    },

    // Public: every provider key archived in the name log (kid -> key, first seen), so old proofs stay checkable.
    'provider-keys': async (q) => {
      const provider = String(q.provider || 'google');
      if (!nameProof.PROVIDERS[provider]) return [400, { error: 'provider' }];
      return [200, { provider, keys: await archivedKeys(provider) }];
    },

    // The public name log, newest first: every change of who a name points to, hash-chained.
    'name-log': async (q) => {
      const alias = String(q.alias || '').toLowerCase();
      const rows = await store.nameLog(alias || null, Math.min(Number(q.limit) || 200, 1000));
      return [200, { log: rows }];
    },

    profile: async ({ handle }) => {
      const [s, row] = await publicIdentity(handle);
      if (s !== 200) return [s, row];
      // No picture of their own: their generated bAvatar, drawn from the identity key (bChatX
      // /api/bavatar, the same picture the wallet draws), so other BSV apps show one too. BAVATAR_HOST swaps the host
      // (e.g. www.bitcoinchat.online, the same app) while bchatx.com is unreachable.
      const avatar =
        row.avatar ||
        (/^0[23][0-9a-f]{64}$/.test(row.identity_key || '')
          ? `${String(env.BAVATAR_HOST || process.env.BAVATAR_HOST || 'https://www.bchatx.com').replace(/\/$/, '')}/api/bavatar/${row.identity_key}.png`
          : '');
      const co = !row._opns && companyOf(row.alias);
      if (co) return [200, { name: co.name, avatar, company: companyOut(co) }];
      return [200, { name: shownDisplayName(row.display_name, row.alias), avatar }];
    },

    verify: async ({ handle, pubkey }) => {
      const [s, row] = await publicIdentity(handle);
      if (s !== 200) return [s, row];
      const pk = String(pubkey || '').toLowerCase();
      return [
        200,
        { bsvalias: '1.0', handle: handleOf(row.alias, row._domain), pubkey: pk, match: pk === row.identity_key },
      ];
    },

    ord: async ({ handle }) => {
      const [s, row] = await publicAlias(handle);
      if (s !== 200) return [s, row];
      if (!row.ord_address) return [404, { error: 'no-ord-address' }];
      // The owner's signature tying this ordinal address to their identity key, when they sent one. Only a proof
      // for the address served now is returned; the paying wallet checks it against the key it already trusts.
      const p = row.ord_proof;
      const proof = p && p.ordAddress === row.ord_address ? { timestamp: p.timestamp, signature: p.signature } : null;
      return [200, { address: row.ord_address, ...(proof ? { ordProof: proof } : {}) }];
    },

    p2pDestination: async ({ handle }, body) => {
      const [s, row] = await publicAlias(handle);
      if (s !== 200) return [s, row];
      const satoshis = Math.floor(Number(body && body.satoshis));
      if (!Number.isFinite(satoshis) || satoshis < 1 || satoshis > MAX_SATS)
        return [400, { error: 'invalid-satoshis' }];
      const since = new Date(now() - 60 * 60 * 1000).toISOString();
      // Over the hour's limit the destination isn't stored, but the name can still be paid (unstoredDestination).
      const full = (await store.countRecentPayments(row.alias, since)) > p2pHourlyLimit(row.alias);
      const unstored = full ? unstoredDestination(env, row.identity_key, satoshis, now()) : null;
      if (full && !unstored) return [429, { error: 'rate-limited' }];
      const out = unstored ? unstored.out : deriveDestination(row.identity_key, satoshis);
      const reference = unstored ? unstored.reference : Utils.toHex(Random(16));
      if (!unstored)
        await store.insertPayment({
          reference,
          alias: row.alias,
          identity_key: row.identity_key,
          satoshis,
          outputs: [out],
          status: 'pending',
        });
      // The derivation inputs go back with the script (b_feedback 67) so the paying wallet can re-derive the
      // script from the payee's identity key and refuse a script we didn't derive. Old clients ignore them.
      const { derivationPrefix, derivationSuffix } = out;
      const output = {
        script: out.script,
        satoshis,
        derivationPrefix,
        derivationSuffix,
        senderIdentityKey: ANYONE_PUB,
      };
      return [200, { outputs: [output], reference }];
    },

    receive: async ({ handle }, body) => {
      const [s, row] = await publicAlias(handle);
      if (s !== 200) return [s, row];
      const reference = String((body && body.reference) || '');
      const stored = reference && (await store.getPayment(reference));
      let parsed;
      try {
        parsed = parseIncoming(body.beef || body.hex);
      } catch {
        parsed = null;
      }
      const pay = stored || (parsed && unstoredPayment(env, row, reference, parsed.tx, now()));
      if (!pay || pay.alias !== row.alias) return [404, { error: 'unknown-reference' }];
      if (!parsed) return [400, { error: 'invalid-transaction' }];
      const txid = parsed.tx.id('hex');
      if (pay.status !== 'pending') {
        if (pay.txid === txid) return [200, { txid, note: 'already received' }];
        return [409, { error: 'reference-already-used' }];
      }
      // A delivery the network didn't have yet keeps its txid (below): only that same transaction may come again.
      if (pay.txid && pay.txid !== txid) return [409, { error: 'reference-already-used' }];
      const vouts = matchOutputs(parsed.tx, pay.outputs);
      if (!vouts) return [400, { error: 'outputs-do-not-match-reference' }];
      // 'received' (the inbox, the push, an offer receipt) only once the network has the transaction, as Store claims
      // check (lib/storeClaim.js): ARC answered our post with a status that means the network has it (arcSubmit's
      // `accepted`: SEEN_ON_NETWORK, MINED…), or else ARC or WhatsOnChain already have it (networkStatus 'seen'). The
      // sender normally broadcasts first (1Sat sendBsv does). ANNOUNCED_TO_NETWORK, a timeout or an unclear answer is
      // held below, never received; REJECTED / DOUBLE_SPEND is refused. A transaction that never reaches the network
      // must not show as a payment (b-Aware 8 Dec 2026).
      let onNetwork = true; // no broadcaster (tests that don't inject one): nothing to check against
      if (broadcast) {
        // arcSubmit never throws; a broadcaster that does counts as no answer.
        const sent = await Promise.resolve(broadcast(parsed.tx, parsed.beefHex)).catch((e) => ({
          accepted: false,
          error: String(e && e.message ? e.message : e).slice(0, 200),
        }));
        const st =
          sent && sent.accepted === true ? 'seen' : await Promise.resolve(network(txid)).catch(() => 'unclear');
        onNetwork = st === 'seen';
        if (!onNetwork) {
          const status = String((sent && sent.txStatus) || '');
          console.error('paymail delivery not on the network', txid, status || (sent && sent.error) || '', st);
          if (sent && sent.refused === true && PAYMENT_REFUSED.test(status)) {
            // ARC refused this transaction and nobody has it: no payment. A txid held from an earlier delivery is
            // let go, so the payer can send a good transaction for the same reference.
            if (pay.txid) await store.updatePayment(reference, { txid: null, beef: null, raw_tx: null });
            return [400, { error: 'transaction-refused', status }];
          }
        }
      }
      const outputs = pay.outputs.map((o, i) => ({ ...o, vout: vouts[i] }));
      const delivered = {
        txid,
        beef: parsed.beefHex,
        raw_tx: parsed.beefHex ? null : parsed.tx.toHex(),
        outputs,
        sender_handle: String((body.metadata && body.metadata.sender) || '').slice(0, 128) || null,
        note: String((body.metadata && body.metadata.note) || '').slice(0, 256) || null,
      };
      // Not stored until now. One the network has always goes in; others only while there is room for them.
      if (!stored) {
        const hour = new Date(now() - 60 * 60 * 1000).toISOString();
        if (!onNetwork && (await store.countRecentPayments(row.alias, hour)) > 5 * p2pHourlyLimit(row.alias))
          return [
            503,
            {
              error: 'not-seen-yet',
              message: 'The network does not have this payment yet. Send it again in a minute.',
            },
          ];
        await store.insertPayment(pay);
      }
      if (!onNetwork) {
        // Kept 'pending' with its txid (the table has no other state for it; no migration) and nobody is told. The
        // inbox moves it to 'received' once the network has it (promoteSeen), and so does a repeat delivery.
        await store.updatePayment(reference, delivered);
        return [202, { txid, note: 'Not seen on the network yet: it will be received once the network has it' }];
      }
      await store.updatePayment(reference, {
        ...delivered,
        status: 'received',
        received_at: new Date(now()).toISOString(),
      });
      // Tell the recipient's open wallets (they collect at once) and phones. Only after the payment is stored, never
      // for a repeat delivery (answered above), and it can't fail or hold up the receive (Vercel waitUntil, else ≤0.8 s).
      const sender = String((body.metadata && body.metadata.sender) || '').slice(0, 128);
      await paymailNotify.inBackground(
        (async () => {
          const main = store.getAliasByKey ? await store.getAliasByKey(row.identity_key).catch(() => null) : null;
          return notifyPaid({
            identityKey: row.identity_key,
            aliases: [row.alias, main && main.alias].filter(Boolean),
            satoshis: pay.satoshis,
            sender,
          });
        })(),
      );
      // A company offer payment: write the subscription receipt. Never fails the receive (the payment is in).
      const co = companyOf(row.alias);
      if (co)
        await recordOfferReceipt(co, row, parsed.tx, txid, vouts, body).catch((e) => {
          console.error('offer receipt failed', String(e && e.message ? e.message : e).slice(0, 200));
        });
      return [200, { txid, note: `Received by ${handleOf(row.alias, row._domain)}` }];
    },

    // ---- company offers (lib/offerReceipts.js) --------------------------------
    // The company account registers a sealed offer so its payment can be matched. Signed by the company key.
    'offer-register': async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'offer-register', now());
      if (sigErr) return [401, { error: sigErr }];
      const key = String(body.identityKey).toLowerCase();
      const alias = String(body.fields?.alias || '').toLowerCase();
      const co = companyOf(alias);
      const row = co && (await store.getAlias(alias));
      if (!co || !row || String(row.identity_key).toLowerCase() !== key)
        return [403, { error: "Only the company paymail's own key can register its offers" }];
      if (!store.putOffer) return [501, { error: 'offers not available' }];
      const o = offers.offerRow(body.fields, key, co);
      if (typeof o === 'string') return [400, { error: `Bad offer: ${o}` }];
      const prev = await store.getOffer(o.ref);
      if (prev && prev.seal_hash !== o.seal_hash)
        return [409, { error: 'That reference is already a different offer' }];
      await store.putOffer({ ...o, alias });
      return [200, { ref: o.ref }];
    },

    // Receipts for the director (or the company key): newest first. Signed.
    'offer-receipts': async (_q, body) => {
      body = body || {};
      const sigErr = await verifySignedOnce(body, 'offer-receipts', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!store.listReceipts) return [501, { error: 'offers not available' }];
      const key = String(body.identityKey).toLowerCase();
      const alias = String(body.fields?.alias || '').toLowerCase();
      const co = companyOf(alias);
      const row = co && (await store.getAlias(alias));
      const isCompany = !!row && String(row.identity_key).toLowerCase() === key;
      if (!co || !(isCompany || co.directors.includes(key))) return [403, { error: 'Directors only' }];
      const rows = await store.listReceipts(alias);
      return [200, { receipts: rows.map((r) => r.record) }];
    },

    // ---- wallet-authenticated ------------------------------------------------
    register: async (_q, body, ctx = {}) => {
      body = body || {};
      const f = body.fields || {};
      const alias = String(f.alias || '').toLowerCase();
      const bad = validAlias(alias);
      // Reserved names refuse NEW claims only: whoever already holds one (us) can still update it.
      if (bad && bad !== RESERVED_MSG) return [400, { error: bad }];
      if (f.ordAddress && !/^1[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(String(f.ordAddress)))
        return [400, { error: 'Invalid ordAddress' }];
      const sigErr = await verifySignedOnce(body, 'register', now());
      if (sigErr) return [401, { error: sigErr }];
      const identityKey = String(body.identityKey).toLowerCase();
      const ordProof =
        f.ordAddress && body.ordProof ? await checkOrdProof(identityKey, f.ordAddress, body.ordProof) : null;
      if (ordProof === false) return [400, { error: 'Bad ordAddress proof' }];
      const taken = await store.getAlias(alias);
      const designated = mayClaimReserved(alias, identityKey, reservedOwners);
      // A display name that poses as bWalletX / bCorp is refused (bCorp's own names excepted).
      if (f.name && !BRAND_KEYS.includes(identityKey) && brandInDisplayName(cleanDisplayName(f.name)))
        return [400, { error: DISPLAY_NAME_MSG }];
      if (bad === RESERVED_MSG && !designated && !(taken && String(taken.identity_key).toLowerCase() === identityKey))
        return [400, { error: bad }];
      // A verified name needs proof only to claim it; its owner can update the profile without signing in again.
      const ownsIt = taken && String(taken.identity_key).toLowerCase() === identityKey;
      if (SOCIAL_RE.test(alias) && !ownsIt) {
        const refused = await socialCheck(alias, body.social, env, identityKey);
        if (refused) return [403, { error: refused }];
      }
      if (taken && taken.identity_key !== identityKey) return [409, { error: 'That name is taken' }];
      // A name still forwarding (renamed < 90 days ago, or an extra name) belongs to its wallet.
      const fwd = taken ? null : await liveForward(alias);
      if (fwd && fwd.identity_key !== identityKey) return [409, { error: 'That name is taken' }];
      // A name reserved for someone's Google account is theirs to claim (reserve-claim); the database refuses it too.
      if (!taken && !fwd && (await liveReservation(alias))) return [409, { error: 'That name is taken' }];
      // A name held for an X account (owner, 11 Nov 2026; lib/xHolds.js): only a wallet that proves that X account
      // (by its numeric id: a verified X link on this key, a fresh X sign-in ticket, or, owner 3 Dec 2026, Continue
      // with X on auth.bwalletx.com: its current link or the signed attestation in `xAttestation`) takes it, free.
      // A name that reads as a held one (kurtt, kurtjr…) needs the same proof, at the normal price.
      const gate = ownsIt ? null : await governingHold(alias);
      if (gate) {
        const proved = await xHolds.proveHold({
          hold: gate.hold,
          identityKey,
          social: body.social,
          xAttestation: body.xAttestation,
          store,
          env,
          now: now(),
        });
        if (!proved.ok) return [403, { error: await holdRefusalFor(gate, body, identityKey), reason: 'x-hold' }];
      }
      const xHold = gate && !gate.near ? gate.hold : null;
      // Verified social names sit beside the plain name (one of each kind per wallet): b0asex.x is
      // added, boase stays. A plain name still renames, keeping the inbox.
      const kind = SOCIAL_RE.test(alias) ? suffixOf(alias) : 'plain';
      // One identity per wallet (owner, 4 Oct 2026): a verified X / Google name always wins, so a
      // wallet that has one can't also take a plain name. Plain-name identities are separate accounts.
      // Owner, 9 Oct 2026 (handle rule): users choose their handle. A wallet with a verified .x / .gmail
      // name may take ONE plain handle of its choosing (it becomes the main name); the social name keeps
      // receiving. New .gmail names are no longer issued (they published the address); existing ones work.
      // Owner, 28 Oct 2026 (provable names): `name.gmail` is issued again. Onboarding says on screen that it shows
      // the Gmail address; the user chooses it over a plain name.
      // A LinkedIn account claims one `.linkedin` name; its signed ID token becomes the name's proof below.
      let liProof = null;
      if (kind === 'linkedin' && !ownsIt) {
        liProof = await linkedinBinding(alias, identityKey, body.social);
        if (liProof.error) return [liProof.status || 403, { error: liProof.error }];
      }
      const mine =
        kind === 'plain' ? await store.getAliasByKey(identityKey) : await store.getAliasByKeyKind?.(identityKey, kind);
      // A new plain name for this wallet (first claim or rename; not a profile update of its own name).
      const newName = kind === 'plain' && !ownsIt;
      const isRename = newName && !!mine && (mine.kind ?? 'plain') === 'plain' && mine.alias !== alias;
      const ipHash = hashIp(ctx.ip, env);
      let fee = null;
      if (newName) {
        store.deleteExpiredForwards?.(new Date(now()).toISOString()).catch(() => {});
        if (isRename && store.lastRename) {
          const last = await store.lastRename(identityKey);
          const next = last ? Date.parse(last) + CHANGE_COOLDOWN_MS : 0;
          if (next > now())
            return [
              429,
              { error: `You can change your name again on ${dayText(next)}.`, retryAt: new Date(next).toISOString() },
            ];
        }
        if (ipHash && store.countIpClaims) {
          const max = Number(env.PAYMAIL_NAMES_PER_IP_DAY) || NAME_IP_DAILY;
          const since = new Date(now() - 86_400_000).toISOString();
          if ((await store.countIpClaims(ipHash, since)) >= max)
            return [429, { error: 'Too many new names from this network today. Try again tomorrow.' }];
        }
        if (store.countKeyClaims) {
          const max = Number(env.PAYMAIL_NAMES_PER_KEY_DAY) || NAME_KEY_DAILY;
          const since = new Date(now() - 86_400_000).toISOString();
          if ((await store.countKeyClaims(identityKey, since)) >= max)
            return [429, { error: `This wallet has taken ${max} new names today. Try again tomorrow.` }];
        }
        // Short names cost money (owner, 27 Oct 2026), first claim or rename alike; 5+ characters are free.
        const paid = await payForName({
          alias,
          key: identityKey,
          body,
          kind: isRename ? 'rename' : 'claim',
          free: !!xHold,
        });
        if (paid.error) return paid.error;
        fee = paid.fee;
      }
      // From here a paid fee is recorded: any failure before the name is written puts the payment back (it can only
      // ever pay for this alias + this wallet, so releasing it is safe).
      let row;
      let written = false; // the name write itself committed (a later error must not put the fee back)
      let hold = null;
      let holdFrom = null;
      try {
        const profile = {
          ord_address: f.ordAddress || null,
          // Keep what's there when an update leaves a field out.
          // A display name is never blank (owner, 15 Oct 2026): what they typed, else the wallet's
          // current name (every name on one key shares it), else the alias as typed ("mike" → "Mike").
          display_name:
            cleanDisplayName(f.name) ||
            cleanDisplayName(ownsIt ? taken.display_name : '') ||
            cleanDisplayName((await store.getAliasByKey(identityKey))?.display_name) ||
            defaultDisplayName(alias),
          avatar: String(f.avatar || '').slice(0, 512) || (ownsIt ? taken.avatar : null) || null,
        };
        // b-Aware #F-237: everything above is a READ, and other requests run in between (rate limits, the fee
        // check's chain lookups). So the write itself decides: never an upsert that could land on a row another
        // wallet wrote meanwhile.
        //  - their own name: a PATCH filtered by alias AND this identity key (0 rows: it isn't theirs any more);
        //  - a rename: the old name's hold (a forward) is written FIRST, never over an existing one, then the row is
        //    renamed (filtered by this key), so the old name always answers (row, then forward) and is never free to
        //    claim; a failed rename removes only a hold this request made while the old row is still this wallet's;
        //  - a new name: a plain INSERT; a clash on the alias primary key means someone just took it.
        if (ownsIt) {
          row = await store.updateOwnAlias(alias, identityKey, profile);
          if (!row) return [409, { error: 'That name is no longer on this wallet' }];
        } else if (mine && mine.alias !== alias && (mine.kind ?? 'plain') === kind) {
          // The old name keeps receiving for 90 days, then is released. A name that is now reserved
          // (anti-impersonation, 28 Oct 2026) gets no forward: it stops resolving at once (only its designated
          // owner may claim a reserved name, so there is no window). Old forwards stay.
          const holdOld = !!store.holdForward && !reservedBase(mine.alias);
          holdFrom = mine.alias;
          hold = holdOld ? await holdName(mine.alias, alias, identityKey) : null;
          if (holdOld && !hold) {
            await releaseNameFee(fee);
            return [409, { error: 'Your old name is busy. Try again in a moment.' }];
          }
          const renamed = await store.renameAlias(mine.alias, alias, identityKey);
          if (renamed !== 'ok') {
            const h0 = hold;
            hold = null;
            await dropHold(h0, mine.alias, alias, identityKey);
            if (renamed === 'taken') return [409, await releaseNameFee(fee)];
            await releaseNameFee(fee);
            return [409, { error: 'Your name changed on another device. Reload and try again.' }];
          }
          written = true;
          // This request won: the old name's hold points at this new name, whoever created it.
          if (holdOld) await store.repointOwnForward(mine.alias, identityKey, alias);
          // A name taken fresh carries no signed binding of another wallet (darkasep112).
          await store.deleteForeignBindings?.(alias, identityKey);
          if (store.putForward) {
            if (fwd) await store.deleteForward(alias);
            await store.retargetForwards?.(mine.alias, alias);
          }
          row = await store.updateOwnAlias(alias, identityKey, profile);
          if (!row) return [409, { error: 'That name is no longer on this wallet' }];
        } else {
          row = await store.insertAlias({ kind, alias, identity_key: identityKey, ...profile });
          if (!row) return [409, await releaseNameFee(fee)];
          written = true;
          // A name taken fresh carries no signed binding of another wallet (darkasep112).
          await store.deleteForeignBindings?.(alias, identityKey);
          // A held name of this wallet's own (renamed / removed < 90 days ago) is a live row again.
          if (fwd) await store.deleteForward?.(alias);
        }
      } catch (e) {
        // Only while nothing was written: once the name is theirs, the fee paid for it.
        if (!written) {
          if (hold) await dropHold(hold, holdFrom, alias, identityKey).catch(() => {});
          if (fee) await releaseNameFee(fee);
        }
        throw e;
      }
      // Before migrations/20261024_paymail_ord_proof.sql runs there is no column: the name still registers, unproven.
      if (ordProof && store.setOrdProof) await store.setOrdProof(alias, identityKey, ordProof).catch(() => {});
      // A name they typed is the wallet's name on every one of its paymails.
      if (cleanDisplayName(f.name) && store.setDisplayNameByKey)
        await store.setDisplayNameByKey(identityKey, row.display_name);
      if (newName) {
        // Legacy .gmail names published the owner's email: once the wallet has a plain name, the
        // .gmail one forwards to it for 90 days, then is released (migrations/20261010_retire_gmail_names.sql).
        // Owner, 28 Oct 2026: a .gmail name may again be the account's own name, so it is no longer retired here.
        await store.recordNameEvent?.({
          identity_key: identityKey,
          alias,
          kind: isRename ? 'rename' : 'claim',
          ip_hash: ipHash,
        });
      }
      if (liProof && liProof.proof) await storeProof(liProof.proof, liProof.kid, body.signature, liProof.live);
      await markHeldClaimed(xHold, alias, identityKey);
      return [200, { paymail: handleOf(row.alias), pubkey: identityKey }];
    },

    // Settings › Identity › Your name: one display name per wallet, written to every name on the key.
    'set-name': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'set-name', now());
      if (sigErr) return [401, { error: sigErr }];
      const key = String(body.identityKey).toLowerCase();
      const row = await store.getAliasByKey(key);
      if (!row) return [404, { error: 'Claim a name first' }];
      if (!BRAND_KEYS.includes(key) && brandInDisplayName(cleanDisplayName(body.fields?.name)))
        return [400, { error: DISPLAY_NAME_MSG }];
      const name = cleanDisplayName(body.fields?.name) || defaultDisplayName(row.alias);
      await store.setDisplayNameByKey(key, name);
      return [200, { name }];
    },

    // Market › Social: names whose owners may have a personal token. provider=all → every kind.
    social: async (q) => {
      const kinds = q.provider === 'all' ? ['x', 'gmail', 'plain'] : [q.provider === 'google' ? 'gmail' : 'x'];
      const rows = [];
      for (const k of kinds)
        for (const r of store.listSocial ? await store.listSocial(k) : []) rows.push({ ...r, kind: k });
      return [200, { accounts: rows.map((r) => ({ alias: r.alias, name: r.display_name || null, kind: r.kind })) }];
    },

    // Same rules as register: what the claim screen shows. `key` (optional) is the asking wallet.
    // Same rules as register, plus the price (owner, 27 Oct 2026) for the claim screen and bwalletx.com/names.
    // status: free | priced | mine | taken | reserved | held (for The Bitcoin Corporation) | invalid.
    // priceUsd: 0 for free, the USD price for priced, null when it can't be had.
    available: async (q) => {
      const alias = String(q.alias || '').toLowerCase();
      const key = String(q.key || '').toLowerCase();
      const out = (status, priceUsd, rest) => [200, { alias, ...rest, status, priceUsd }];
      const bad = validAlias(alias);
      const taken = aliasOk(alias) ? await store.getAlias(alias) : null;
      const mine = !!taken && String(taken.identity_key).toLowerCase() === key;
      if (mine) return out('mine', 0, { available: true, reason: 'mine' });
      if (bad === RESERVED_MSG) {
        if (!(PUBKEY_RE.test(key) && mayClaimReserved(alias, key, reservedOwners))) {
          const held = PREMIUM_BCORP.includes(alias);
          return out(held ? 'held' : 'reserved', null, {
            available: false,
            reason: 'reserved',
            message: held ? HELD_EXPLAIN : RESERVED_EXPLAIN,
          });
        }
      } else if (bad) return out('invalid', null, { available: false, reason: 'invalid', message: bad });
      if (taken) return out('taken', null, { available: false, reason: 'taken' });
      if (aliasOk(alias) && (await liveReservation(alias)))
        return out('taken', null, { available: false, reason: 'taken' });
      // Held for an X account (lib/xHolds.js): free to the wallet whose key has that X account linked, reserved to
      // everyone else. (A fresh X ticket can't ride on a GET; register still accepts one.)
      const gate = await governingHold(alias);
      if (gate) {
        const xHandle = xHolds.publicHold(gate.hold.alias, gate.hold, now()).xHandle;
        if (!(PUBKEY_RE.test(key) && (await xHolds.keyHoldsIt(gate.hold, key, store))))
          return out('held-x', null, { available: false, reason: 'reserved', message: holdRefusal(gate), xHandle });
        // The holder: the held name itself is free; a near variant costs what any name of its length costs.
        if (!gate.near)
          return out('free', 0, { available: true, reason: null, message: xHolds.holderMessage(gate.hold), xHandle });
      }
      // A live forward (rename / removed extra name) is taken to everyone but the key it belongs to. That key sees
      // it as its own forward and may claim it back as a name (names-add / register drop the forward).
      const fwd = await liveForward(alias);
      if (fwd) {
        if (!PUBKEY_RE.test(key) || String(fwd.identity_key).toLowerCase() !== key)
          return out('taken', null, { available: false, reason: 'taken' });
      }
      // The designated owner of a reserved name claims it free; everyone else pays by length.
      const usd =
        nameFee.feeAddress(env) && !mayClaimReserved(alias, key, reservedOwners) ? nameFee.namePriceUsd(alias) : 0;
      // Claiming your own forward back costs what names-add charges for it (the same price rule).
      if (fwd)
        return out('mine-forward', usd, {
          available: true,
          reason: 'forward',
          message: `Yours (forwards to ${handleOf(fwd.to_alias)})`,
        });
      return out(usd ? 'priced' : 'free', usd, { available: true, reason: null });
    },

    // Read-only receipts for paid names, as CSV (owner's books). Server-to-server only: needs the
    // PAYMAIL_ADMIN_SECRET env value in the x-admin-secret header; refused when the env var is unset.
    'name-fees-export': async (q, _body, ctx = {}) => {
      if (!adminOk(ctx.adminSecret, env)) return [401, { error: 'unauthorized' }];
      if (!store.listNameFees) return [501, { error: 'export not available' }];
      const rows = await store.listNameFees({ since: q.since || null });
      return [200, nameFeesCsv(rows), { 'Content-Type': 'text/csv; charset=utf-8' }];
    },

    // Names held for an X account (owner, 11 Nov 2026; lib/xHolds.js). Public read for the claim page: the status and
    // the @name it is held for, never the X user id or the claiming key.
    'x-hold': async (q) => {
      const alias = String(q.alias || '')
        .trim()
        .toLowerCase();
      if (!ALIAS_RE.test(alias)) return [400, { error: 'invalid alias' }];
      const hold = store.getXHold ? await store.getXHold(alias) : null;
      const row = hold && !hold.released_at && !hold.claimed_at ? await store.getAlias(alias) : null;
      // A registered name whose claimed-mark was lost: re-marked here when its key proves the hold.
      if (row) await backfillClaimed(hold, row);
      const out = xHolds.publicHold(alias, hold, now());
      // Registered, but not (provably) by the holder: say taken, never "claimed".
      if (row && !hold.claimed_at && out.status !== 'none') return [200, { ...out, status: 'taken', expiresAt: null }];
      return [200, out];
    },
    // Admin only (x-admin-secret = PAYMAIL_ADMIN_SECRET): hold a FREE plain name for an X account by its numeric id.
    // Body { alias? (default: the x_handle, lower case), x_user_id, x_handle?, days? (default 90, 0 = no end), note?,
    // near? (default true: near variants such as kurtt / kurtjr are held too; false for a common word), reserved_by?
    // (operator label, e.g. 'rb') }. An alias that differs from the x_handle is saved (nickname holds are deliberate)
    // with a `warning` in the 200 answer. Never overwrites a hold or a name. scripts/reserve-x-name.mjs prints this
    // call (and the SQL) for an X @name.
    'x-hold-put': async (_q, body, ctx = {}) => {
      if (!adminOk(ctx.adminSecret, env)) return [401, { error: 'unauthorized' }];
      if (!store.insertXHold || !store.getXHold) return [501, { error: 'holds not available' }];
      const { row, error, warning } = xHolds.holdRow(body, { validAlias, now: now() });
      if (error) return [400, { error }];
      if (await store.getAlias(row.alias)) return [409, { error: 'That name is already registered' }];
      if (await liveForward(row.alias)) return [409, { error: 'That name is still forwarding for its old owner' }];
      if (await liveReservation(row.alias)) return [409, { error: 'That name is reserved for a Google account' }];
      const existing = await store.getXHold(row.alias);
      if (existing)
        return [409, { error: 'That name already has a hold', hold: xHolds.publicHold(row.alias, existing, now()) }];
      let saved;
      try {
        saved = await store.insertXHold(row);
      } catch (e) {
        if (e && e.status === 409) return [409, { error: 'That name already has a hold' }];
        throw e;
      }
      if (!saved) return [500, { error: 'server-error' }];
      return [
        200,
        {
          ok: true,
          hold: { ...xHolds.publicHold(row.alias, saved, now()), xUserId: saved.x_user_id },
          ...(warning ? { warning } : {}),
        },
      ];
    },
    // Admin only: let an unclaimed hold go early. A claimed hold stays (the name is registered).
    'x-hold-release': async (_q, body, ctx = {}) => {
      if (!adminOk(ctx.adminSecret, env)) return [401, { error: 'unauthorized' }];
      if (!store.releaseXHold) return [501, { error: 'holds not available' }];
      const alias = String((body && body.alias) || '')
        .trim()
        .toLowerCase();
      if (!ALIAS_RE.test(alias)) return [400, { error: 'invalid alias' }];
      const row = await store.releaseXHold(alias, new Date(now()).toISOString());
      return row ? [200, { ok: true, alias }] : [404, { error: 'No unclaimed hold for that name' }];
    },

    lookup: async (q) => {
      // By name (?alias= or ?handle=): a reserved, keyless name answers "not set up yet" (no key, nothing payable).
      if (!q.key && (q.alias || q.handle)) {
        const h = String(q.handle || q.alias)
          .trim()
          .replace(/^\$/, '');
        const [s, row] = await publicAlias(h.includes('@') ? h : handleOf(h.toLowerCase()));
        if (s !== 200) return [s, row];
        return [200, { paymail: handleOf(row.alias), alias: row.alias }];
      }
      const key = String(q.key || '').toLowerCase();
      if (!PUBKEY_RE.test(key)) return [400, { error: 'invalid-key' }];
      // The wallet's identity: the handle its owner chose (plain) first (owner, 9 Oct 2026), else a
      // verified .x / .gmail name. getAliasByKey already prefers plain and falls back to any kind.
      const row = await store.getAliasByKey(key);
      if (!row) return [404, { error: 'not-found' }];
      // All names that receive for this wallet, so none is invisible (owner, 4 Oct 2026).
      const all = store.listByKey ? await store.listByKey(key) : [row];
      const names = all.map((r) => ({
        paymail: handleOf(r.alias),
        kind: r.kind || 'plain',
        main: r.alias === row.alias,
      }));
      return [200, { paymail: handleOf(row.alias), alias: row.alias, names }];
    },

    inbox: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'inbox', now());
      if (sigErr) return [401, { error: sigErr }];
      await promoteSeen(String(body.identityKey).toLowerCase());
      const key = String(body.identityKey).toLowerCase();
      const rows = await store.listInbox(key);
      // One transaction may pay two references, or be sent in again under a new one: `receivedAt` is the first time this
      // person's inbox had it, over every row. The wallet tells an old payment from a new one by it, so when that can't be
      // looked up nothing is said, never this row's own later time.
      const txids = [...new Set(rows.map((r) => r.txid).filter(Boolean))];
      const first =
        txids.length && store.firstReceived
          ? await store.firstReceived(key, txids).catch((e) => {
              console.error('paymail inbox: first received', e && e.status);
              return new Map();
            })
          : new Map();
      const payments = rows.map((r) => ({
        ...paymentOut(r),
        ...(first.get(r.txid) ? { receivedAt: first.get(r.txid) } : {}),
      }));
      return [200, { senderIdentityKey: ANYONE_PUB, payments }];
    },

    // Restore from seed (incident 14 Oct 2026): every payment ever received for this key, collected ones too,
    // so a new device can re-internalize receipts whose derivation lives only here. Read-only; no ack.
    history: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'history', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!store.listHistory) return [501, { error: 'history not available' }];
      const rows = await store.listHistory(String(body.identityKey).toLowerCase());
      // As the inbox says it: the first time for each transaction. The oldest are read first, so it is among these.
      const first = new Map();
      for (const r of rows) {
        const known = first.get(r.txid);
        if (r.received_at && (!known || Date.parse(r.received_at) < Date.parse(known)))
          first.set(r.txid, r.received_at);
      }
      const payments = rows.map((r) => ({
        ...paymentOut(r),
        ...(first.get(r.txid) ? { receivedAt: first.get(r.txid) } : {}),
      }));
      return [200, { senderIdentityKey: ANYONE_PUB, payments }];
    },

    ack: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'ack', now());
      if (sigErr) return [401, { error: sigErr }];
      const key = String(body.identityKey).toLowerCase();
      const refs = String((body.fields && body.fields.references) || '')
        .split(',')
        .filter(Boolean)
        .slice(0, 100);
      let done = 0;
      for (const ref of refs) {
        const p = await store.getPayment(ref);
        if (p && p.identity_key === key && p.status === 'received') {
          await store.updatePayment(ref, { status: 'collected', collected_at: new Date(now()).toISOString() });
          done++;
        }
      }
      return [200, { collected: done }];
    },

    // Account deletion (Apple 5.1.1(v), Google Play): removes the alias and every inbox row for
    // this identity key (`delete` below). The wallet collects the inbox first, and what isn't settled is set
    // aside (migrations/20261228_paymail_delete_waiting.sql). On-chain payments themselves are unaffected.
    // Apps › Add app (owner, 5 Oct 2026): the wallet's own list, so a 12-word restore brings it back.
    // Signed by the identity key both ways; the list is private to that wallet.
    appsGet: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'apps-get', now());
      if (sigErr) return [401, { error: sigErr }];
      return [200, { apps: (await store.getApps?.(String(body.identityKey).toLowerCase())) ?? [] }];
    },
    appsPut: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'apps-put', now());
      if (sigErr) return [401, { error: sigErr }];
      let apps;
      try {
        apps = JSON.parse(String(body.fields?.apps || '[]'));
      } catch {
        return [400, { error: 'apps must be JSON' }];
      }
      if (!Array.isArray(apps) || apps.length > 200) return [400, { error: 'Up to 200 apps' }];
      const clean = [];
      for (const a of apps) {
        let u;
        try {
          u = new URL(String(a?.url || ''));
        } catch {
          return [400, { error: 'Each app needs a valid https link' }];
        }
        if (u.protocol !== 'https:') return [400, { error: 'Apps must use https' }];
        clean.push({ url: u.href.slice(0, 300), name: String(a?.name || u.hostname).slice(0, 40) });
      }
      await store.setApps(String(body.identityKey).toLowerCase(), clean);
      return [200, { apps: clean }];
    },

    // Unlink one of this wallet's names (Settings › Identity). The name becomes free for anyone.
    unlink: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'unlink', now());
      if (sigErr) return [401, { error: sigErr }];
      const alias = String(body.fields?.alias || '').toLowerCase();
      const key = String(body.identityKey).toLowerCase();
      const row = alias ? await store.getAlias(alias) : null;
      if (!row || String(row.identity_key).toLowerCase() !== key)
        return [404, { error: 'That name is not on this wallet' }];
      const agreed = agreedLoss(body.fields);
      if (!agreed) return BAD_AGREED_LOSS;
      await lookAtHeld(key, alias);
      // While the row is ours, any OTHER key's forward from this name is stale (a leftover from before a handover):
      // dropped first, so the name really is free for anyone afterwards.
      await store.deleteForeignForwards?.(alias, key);
      // Filtered by this key throughout: a name that moved meanwhile is not deleted (#F-237 review).
      const gone = await store.deleteNames(key, { alias, ...agreed });
      if (gone.deleted !== true) return deleteRefused(gone, 'this name');
      // The name is free for anyone now: drop the binding this wallet signed so the next owner can bind it
      // (darkasep112), and any forward it still held from that name.
      await store.deleteBinding?.(alias, key);
      await store.deleteOwnForward?.(alias, key);
      return [200, { unlinked: handleOf(alias) }];
    },

    // ---- several plain names per wallet, one primary (owner, 15 Oct 2026) ---------------------
    // Needs migration STEP A (is_primary + partial unique index). Adding a second plain name also
    // needs STEP B (drop UNIQUE(identity_key, kind)); until then the insert clashes and is refused.
    'names-list': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'names-list', now());
      if (sigErr) return [401, { error: sigErr }];
      const key = String(body.identityKey).toLowerCase();
      const main = await store.getAliasByKey(key);
      const all = main && store.listByKey ? await store.listByKey(key) : main ? [main] : [];
      return [
        200,
        {
          names: all.map((r) => ({
            paymail: handleOf(r.alias),
            kind: r.kind || 'plain',
            main: !!main && r.alias === main.alias,
          })),
        },
      ];
    },

    'names-add': async (_q, body, ctx = {}) => {
      body = body || {};
      const alias = String(body.fields?.alias || '').toLowerCase();
      if (SOCIAL_RE.test(alias)) return [400, { error: 'Extra names are plain names (a-z, 0-9, - or _)' }];
      const bad = validAlias(alias);
      if (bad) return [400, { error: bad }];
      const sigErr = await verifySignedOnce(body, 'names-add', now());
      if (sigErr) return [401, { error: sigErr }];
      const key = String(body.identityKey).toLowerCase();
      const main = await store.getAliasByKeyKind?.(key, 'plain');
      if (!main) return [409, { error: 'Claim your main name first' }];
      if (await store.getAlias(alias)) return [409, { error: 'That name is taken' }];
      // A held name (renamed or removed < 90 days ago) is taken unless it is this wallet's own.
      const fwd = await liveForward(alias);
      if (fwd && fwd.identity_key !== key) return [409, { error: 'That name is taken' }];
      if (!fwd && (await liveReservation(alias))) return [409, { error: 'That name is taken' }];
      // A name held for an X account (lib/xHolds.js): the same proof as register.
      const gate = await governingHold(alias);
      if (gate) {
        const proved = await xHolds.proveHold({
          hold: gate.hold,
          identityKey: key,
          social: body.social,
          xAttestation: body.xAttestation,
          store,
          env,
          now: now(),
        });
        if (!proved.ok) return [403, { error: await holdRefusalFor(gate, body, key), reason: 'x-hold' }];
      }
      const xHold = gate && !gate.near ? gate.hold : null;
      const ipHash = hashIp(ctx.ip, env);
      if (ipHash && store.countIpClaims) {
        const max = Number(env.PAYMAIL_NAMES_PER_IP_DAY) || NAME_IP_DAILY;
        const since = new Date(now() - 86_400_000).toISOString();
        if ((await store.countIpClaims(ipHash, since)) >= max)
          return [429, { error: 'Too many new names from this network today. Try again tomorrow.' }];
      }
      if (store.countKeyClaims) {
        const max = Number(env.PAYMAIL_NAMES_PER_KEY_DAY) || NAME_KEY_DAILY;
        if ((await store.countKeyClaims(key, new Date(now() - 86_400_000).toISOString())) >= max)
          return [429, { error: `This wallet has taken ${max} new names today. Try again tomorrow.` }];
      }
      // Max 5 plain names per wallet (mirrors bit-sign's /me/handles max).
      const plain = (store.listByKey ? await store.listByKey(key) : []).filter((r) => (r.kind ?? 'plain') === 'plain');
      if (plain.length >= MAX_PLAIN_NAMES) return [409, { error: `A wallet can have up to ${MAX_PLAIN_NAMES} names` }];
      // Priced by the name (owner, 27 Oct 2026): 5+ characters free, shorter ones paid and receipted.
      const paid = await payForName({ alias, key, body, kind: 'extra', free: !!xHold });
      if (paid.error) return paid.error;
      let written = false; // the name row committed: from then on the fee paid for it
      try {
        let row;
        try {
          row = await store.insertExtraAlias({ alias, identity_key: key });
        } catch (e) {
          // A plain INSERT: a clash means the name was just taken (or a pre-STEP B per-key index). Not consumed.
          if (/supabase 409/.test(String(e && e.message))) {
            const out = await releaseNameFee(paid.fee);
            return [409, paid.fee ? out : { error: 'Could not add that name yet' }];
          }
          throw e;
        }
        if (!row) {
          if (paid.fee) await releaseNameFee(paid.fee);
          return [500, { error: 'server-error' }];
        }
        written = true;
        // A name taken fresh carries no signed binding of another wallet (darkasep112).
        await store.deleteForeignBindings?.(alias, key);
        if (fwd) await store.deleteForward?.(alias);
        await store.recordNameEvent?.({ identity_key: key, alias, kind: 'claim', ip_hash: ipHash });
      } catch (e) {
        if (!written && paid.fee) await releaseNameFee(paid.fee);
        throw e;
      }
      await markHeldClaimed(xHold, alias, key);
      return [200, { added: handleOf(alias) }];
    },

    'names-primary': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'names-primary', now());
      if (sigErr) return [401, { error: sigErr }];
      const alias = String(body.fields?.alias || '').toLowerCase();
      const key = String(body.identityKey).toLowerCase();
      const row = alias && !TOMB_RE.test(alias) ? await store.getAlias(alias) : null;
      if (!row || String(row.identity_key).toLowerCase() !== key || (row.kind ?? 'plain') !== 'plain')
        return [404, { error: 'That name is not on this wallet' }];
      const main = await store.getAliasByKeyKind?.(key, 'plain');
      if (main && main.alias === alias) return [200, { main: handleOf(alias) }];
      await store.setPrimary(key, main ? main.alias : null, alias);
      return [200, { main: handleOf(alias) }];
    },

    // Remove an extra name. Never a DELETE (payments reference the alias, ON DELETE RESTRICT): the
    // name forwards to the main name for 90 days (the rename hold), and the row is renamed to an
    // rm-… tombstone so its payment history stays with the wallet.
    'names-remove': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'names-remove', now());
      if (sigErr) return [401, { error: sigErr }];
      const alias = String(body.fields?.alias || '').toLowerCase();
      const key = String(body.identityKey).toLowerCase();
      const row = alias && !TOMB_RE.test(alias) ? await store.getAlias(alias) : null;
      if (!row || String(row.identity_key).toLowerCase() !== key || (row.kind ?? 'plain') !== 'plain')
        return [404, { error: 'That name is not on this wallet' }];
      const main = await store.getAliasByKeyKind?.(key, 'plain');
      if (!main || main.alias === alias) return [409, { error: 'Make another name main first' }];
      // Forward first, so there is no moment when the name answers nothing (and never over another request's hold).
      await store.retargetForwards?.(alias, main.alias);
      const hold = await holdName(alias, main.alias, key);
      if (!hold) return [409, { error: 'That name is busy. Try again in a moment.' }];
      const renamed = await store.renameAlias(alias, `rm-${Utils.toHex(Random(14))}`, key);
      if (renamed !== 'ok') {
        await dropHold(hold, alias, main.alias, key);
        return [409, { error: 'That name changed on another device. Reload and try again.' }];
      }
      await store.repointOwnForward(alias, key, main.alias);
      return [200, { removed: handleOf(alias), forwardsTo: handleOf(main.alias) }];
    },

    delete: async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'delete', now());
      if (sigErr) return [401, { error: sigErr }];
      if (!body.fields || body.fields.confirm !== 'DELETE') return [400, { error: 'confirm must be DELETE' }];
      const agreed = agreedLoss(body.fields);
      if (!agreed) return BAD_AGREED_LOSS;
      const key = String(body.identityKey).toLowerCase();
      const row = await store.getAliasByKey(key);
      await lookAtHeld(key);
      const removed = await store.deleteNames(key, agreed);
      if (removed.deleted !== true) return deleteRefused(removed, 'this wallet');
      // Its names are free now: drop the bindings this key signed (b-Aware 25 Oct 2026, darkasep112).
      await store.deleteBindingsByKey?.(key);
      await store.deleteBphone?.(key);
      return [200, { ...removed, alias: row ? row.alias : null }];
    },

    // ---- bPhone: charge to receive calls (docs/BPHONE-PLAN.md) --------------------------------
    // The rate card + listing are public (a caller reads them before dialling); writes are signed.
    // Bookings are between two identity keys; each side reads its own with a signed request.
    'bphone-get': async (q) => {
      const key = String(q.key || '').toLowerCase();
      if (!PUBKEY_RE.test(key)) return [400, { error: 'invalid-key' }];
      const row = await store.getBphone?.(key);
      if (!row) return [404, { error: 'not-found' }];
      return [200, { key, profile: row.profile, ...(await nameOf(key)) }];
    },
    'bphone-put': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'bphone-put', now());
      if (sigErr) return [401, { error: sigErr }];
      let raw;
      try {
        raw = JSON.parse(String(body.fields?.profile || ''));
      } catch {
        return [400, { error: 'profile must be JSON' }];
      }
      const profile = cleanProfile(raw);
      if (typeof profile === 'string') return [400, { error: profile }];
      profile.updatedAt = now();
      const key = String(body.identityKey).toLowerCase();
      await store.setBphone(key, profile);
      return [200, { profile }];
    },
    // Who is listed, newest first; ?category= narrows. Only listed profiles, never the unlisted rate cards.
    'bphone-directory': async (q) => {
      const category = BPHONE_CATEGORIES.includes(q.category) ? q.category : null;
      const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 200);
      const rows = (await store.listBphone?.(category, limit)) ?? [];
      const listings = [];
      for (const r of rows)
        listings.push({ key: r.identity_key, profile: r.profile, ...(await nameOf(r.identity_key)) });
      return [200, { listings }];
    },
    // Ask for a call at a time (the callee's listing must take bookings).
    'bphone-book': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'bphone-book', now());
      if (sigErr) return [401, { error: sigErr }];
      const f = body.fields || {};
      const callee = String(f.calleeKey || '').toLowerCase();
      const caller = String(body.identityKey).toLowerCase();
      if (!PUBKEY_RE.test(callee)) return [400, { error: 'invalid callee' }];
      if (callee === caller) return [400, { error: 'You cannot book yourself' }];
      const prof = await store.getBphone?.(callee);
      if (!prof || prof.profile?.listing?.booking === false)
        return [404, { error: 'This person does not take bookings' }];
      const req = cleanBookingRequest(f, now());
      if (typeof req === 'string') return [400, { error: req }];
      const open = (await store.listBookings(caller)).filter(
        (b) => b.status === 'requested' && b.caller_key === caller,
      );
      if (open.length >= 20) return [429, { error: 'Too many open requests' }];
      const calleeName = await nameOf(callee);
      const row = {
        id: Utils.toHex(Random(16)),
        callee_key: callee,
        caller_key: caller,
        caller_label: req.callerLabel,
        callee_label: calleeName.paymail || '',
        at: req.at,
        minutes: req.minutes,
        note: req.note,
        status: 'requested',
        rate: prof.profile?.rate ?? null,
        created_at: new Date(now()).toISOString(),
        updated_at: new Date(now()).toISOString(),
      };
      await store.insertBooking(row);
      return [200, { booking: bookingOut(row) }];
    },
    // Every booking this identity is part of, soonest first.
    'bphone-bookings': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'bphone-bookings', now());
      if (sigErr) return [401, { error: sigErr }];
      const key = String(body.identityKey).toLowerCase();
      const rows = await store.listBookings(key);
      return [200, { bookings: rows.map(bookingOut).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) }];
    },
    // Callee: confirm / decline / cancel. Caller: cancel. Nothing else moves.
    'bphone-book-act': async (_q, body) => {
      const sigErr = await verifySignedOnce(body || {}, 'bphone-book-act', now());
      if (sigErr) return [401, { error: sigErr }];
      const f = body.fields || {};
      const key = String(body.identityKey).toLowerCase();
      const id = String(f.id || '');
      const action = String(f.action || '');
      if (!/^[0-9a-f]{32}$/.test(id)) return [400, { error: 'invalid booking' }];
      const row = await store.getBooking(id);
      if (!row) return [404, { error: 'not-found' }];
      const isCallee = row.callee_key === key;
      const isCaller = row.caller_key === key;
      if (!isCallee && !isCaller) return [403, { error: 'Not your booking' }];
      let status;
      if (action === 'cancel') status = 'cancelled';
      else if (isCallee && action === 'confirm' && row.status === 'requested') status = 'confirmed';
      else if (isCallee && action === 'decline' && row.status === 'requested') status = 'declined';
      else return [400, { error: `Cannot ${action} a ${row.status} booking` }];
      if (row.status === 'declined' || row.status === 'cancelled') return [400, { error: `Already ${row.status}` }];
      const patch = { status, updated_at: new Date(now()).toISOString() };
      await store.updateBooking(id, patch);
      return [200, { booking: bookingOut({ ...row, ...patch }) }];
    },
  };

  /** The paymail + profile name / avatar for a key, for directory rows and bookings ('' when it has none). */
  async function nameOf(key) {
    const row =
      (await store.getAliasByKeyKind?.(key, 'x')) ||
      (await store.getAliasByKeyKind?.(key, 'gmail')) ||
      (await store.getAliasByKey(key));
    return row
      ? {
          paymail: handleOf(row.alias),
          name: shownDisplayName(row.display_name, row.alias),
          avatar: row.avatar || null,
        }
      : { paymail: null, name: null, avatar: null };
  }
}

const BPHONE_CATEGORIES = require('./bphone').CATEGORIES;
const { cleanProfile, cleanBookingRequest } = require('./bphone');

/** A booking row as the wallet reads it (src/mobile/calls/rateCard.ts parseBooking). */
const bookingOut = (r) => ({
  id: r.id,
  calleeKey: r.callee_key,
  callerKey: r.caller_key,
  callerLabel: r.caller_label || '',
  calleeLabel: r.callee_label || '',
  at: new Date(r.at).toISOString(),
  minutes: r.minutes,
  note: r.note || '',
  status: r.status,
  rate: r.rate ?? null,
  createdAt: new Date(r.created_at).toISOString(),
});

module.exports = {
  BRAND_KEYS,
  P2P_HOURLY_LIMITS,
  FORWARD_MS,
  CHANGE_COOLDOWN_MS,
  hashIp,
  bitsignRenamed,
  socialAliasFor,
  ANYONE_PUB,
  BRC29,
  SIGN_PROTOCOL,
  SIGN_KEY_ID,
  capabilities,
  parseHandle,
  parseHandleParts,
  validAlias,
  RESERVED_OWNERS,
  NAME_FEES_COLUMNS,
  nameFeesCsv,
  adminOk,
  TOMB_RE,
  MAX_PLAIN_NAMES,
  NOT_ACTIVE,
  bitsignHandleOwner,
  dotRefusal,
  SYSTEM_TLDS,
  signedMessage,
  makeReplayGuard,
  verifySigned,
  deriveDestination,
  parseIncoming,
  matchOutputs,
  makeHandlers,
  domain,
  domains,
  baseUrl,
  PublicKey,
};
