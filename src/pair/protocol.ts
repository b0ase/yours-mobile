/**
 * Phone pairing protocol (tokenblaster.lol docs/wallet-connect.md §4), shared by the site side and
 * bWallet. Kept dependency-light (@bsv/sdk + WebCrypto) so the same file can be copied into sites
 * until it ships as @b0ase/wallet.
 *
 *   QR:     https://www.bwallet.space/pair?v=1&r=<relay host>&c=<channel>&k=<site pubkey>&o=<origin>&e=<expiry>
 *   key:    ECDH(secp256k1) → HKDF-SHA256(salt = channel bytes, info = "bwallet-pair-v1") → AES-256-GCM
 *   frame:  { s: seq, n: nonce b64, d: ciphertext b64 }, AAD = "<sender role>|<s>", s strictly increasing
 *   code:   shown on both screens. Links with `cd=8` (BRC-185): 8 digits from 5 bytes of a separate HKDF output
 *           (info "bwallet-pair-code-v2"). Links without it (older sites and CLIs): the legacy 4 digits, first 2 bytes
 *           of SHA-256(key bits).
 */
import { Hash, PrivateKey, PublicKey, Signature, Utils } from '@bsv/sdk';
import { APP_NAME } from '../mobile/storeBuild';

export const PAIR_VERSION = '1';
export const PAIR_INFO = 'bwallet-pair-v1';
export const PAIR_NUMBER_INFO = 'bwallet pair number v1';
/** The wallet's close when a number was typed that isn't the page's: that pairing is over, and its code with it. */
export const WRONG_NUMBER = 'wrong number';
// www: the bare domain redirects there, and app-link checks (Apple's AASA) don't follow redirects.
export const PAIR_HOST = 'www.bwallet.space';
const PAIR_HOSTS = new Set([PAIR_HOST, 'bwallet.space']);
export const DEFAULT_RELAY = 'relay.bwallet.space';
export const QR_LIFETIME_S = 120;
/** The furthest ahead a code may say it ends: our own last two minutes, the rest is for a clock that is off. */
export const MAX_CODE_AHEAD_S = 15 * 60;

/**
 * The only relay a wallet will use (security audit 19 Oct 2026, H1). A pairing link names its relay, and the relay
 * reports the site's origin, so a link pointing at someone else's relay could claim to be any site. Loopback is
 * accepted only when the caller allows it (development builds).
 */
export const isAllowedRelay = (relay: string, allowLocal = false) =>
  relay === DEFAULT_RELAY || (allowLocal && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(relay));

export type Role = 'site' | 'wallet';
export type WalletInfo = { name: string; icon?: string; rdns: string };

/** Browser hints a v2 link may carry (`b`): which browser the wallet should return the user to. */
export const BROWSER_HINTS = ['safari', 'chrome', 'firefox', 'samsung', 'edge', 'brave', 'opera', 'other'] as const;
export type BrowserHint = (typeof BROWSER_HINTS)[number];

/**
 * `s` (optional): the site's v1 origin proof, a DER signature (hex) over pairProofMessage by a key in its well-known
 * file. v2 return fields (docs/PAIRING-ORIGIN-PROOF.md, all optional, ignored by older wallets): `ret` the https URL to
 * send the user back to, `rid` a one-time request id, `b` a browser hint, `s2` the v2 proof binding them.
 */
export type PairLink = {
  v: string;
  r: string;
  c: string;
  k: string;
  o: string;
  e: number;
  s?: string;
  ret?: string;
  rid?: string;
  b?: BrowserHint;
  s2?: string;
  /** Comparison-code length the site will show (BRC-185 alignment). Absent = legacy 4 digits. */
  cd?: CodeDigits;
  /**
   * Same-phone sign-in (@bwalletx/connect 0.9.0, P0 22 Nov 2026): the site's sign-in challenge nonce and expiry (ISO).
   * Connect then signs in too, on the same card, and the signature goes back with `ready` (and in the return), so the
   * user isn't sent back to the wallet a second time. The wallet signs only pairLogin.ts loginMessage for the
   * relay-verified origin; these fields choose nothing else.
   */
  ln?: string;
  lx?: string;
  /** The page shows the pairing's two digits (derivePairNumber) and the person types them here. Never with a return. */
  nm?: 1;
};

export const LOGIN_NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const LOGIN_EXPIRY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Code lengths a link may ask for. 8 is the BRC-185 length; 4 is kept for sites on older @bwalletx/connect. */
export type CodeDigits = 4 | 8;
export const CODE_DIGITS_NEW: CodeDigits = 8;
const PAIR_CODE_INFO = 'bwallet-pair-code-v2';

/** A failed request. `class`, `fault` and `retry` are BRC-326's (docs/BRC-100.md); an older wallet sends none. */
export type PairError = {
  code: string;
  message: string;
  class?: string;
  fault?: string;
  retry?: string;
  parameter?: string;
};

/** Plaintext messages inside encrypted frames. */
export type PairMessage =
  /**
   * `forAccount` (an identity key) and `until` (unix seconds) go with, and are read on, the two payment calls for one
   * named account only (services/forAccount.ts), which a wallet that doesn't know them refuses. On any other: ignored.
   */
  | { t: 'req'; id: string; action: string; params: unknown; forAccount?: string; until?: number }
  | { t: 'res'; id: string; result?: unknown; error?: PairError }
  /**
   * `wcv: 2` + `nc` (wallet claim v2): the wallet's session claim digest. A site stores that the pairing is v2 (after
   * checking `nc` against its own derivation) and sends it as `wc` on its next connects, re-binding the wallet role to
   * it; that is also how a pairing that started as v1 upgrades. Older sites ignore both.
   * `forAccount: 1`: this wallet knows the payment calls for one named account (above). Said in every `ready`, sealed,
   * so the relay can neither add nor remove it. Older sites ignore it.
   * `nm: 1`: the person typed the page's number for this pairing (derivePairNumber).
   */
  | { t: 'ready'; wcv?: 2; nc?: string; login?: { k: string; sig: string }; ls?: 1; forAccount?: 1; nm?: 1 }
  | { t: 'ping' }
  | { t: 'close'; reason: string };

/** Unencrypted frames: from the relay, and the phone's hello (its key isn't shared yet). */
export type RelayFrame = {
  t: 'relay';
  verifiedOrigin?: string;
  peer?: 'joined' | 'left';
  role?: Role;
  error?: string;
  /** 2: the relay bound the wallet role to this wallet's session claim (wallet claim v2). Older relays never send it. */
  wcv?: number;
};
/**
 * `cd`: the code length this wallet is showing. Sent (as 8) only when the link asked for `cd=8`, so a site knows the
 * wallet understood it; a hello without it comes from an older wallet showing 4 digits.
 */
/** `nm: 1`: this wallet's card asks for the page's two digits, so the page shows them instead of the code. */
/** `wcv: 2`: the relay holds the wallet role for this pairing's session claim; the site re-binds it on reconnects. */
export type HelloFrame = { t: 'hello'; k: string; info: WalletInfo; cd?: CodeDigits; wcv?: 2; nm?: 1 };
export type SealedFrame = { s: number; n: string; d: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

// Chunked: String.fromCharCode(...bytes) overflows the call stack on large frames (signed transactions).
const binary = (bytes: Uint8Array) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
};
export const b64url = (bytes: Uint8Array) =>
  btoa(binary(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromB64url = (s: string) => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
};
const b64 = (bytes: Uint8Array) => btoa(binary(bytes));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

export const newChannel = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

export function pairUrl(link: PairLink): string {
  const q = new URLSearchParams({ v: link.v, r: link.r, c: link.c, k: link.k, o: link.o, e: String(link.e) });
  if (link.s) q.set('s', link.s);
  if (link.ret) q.set('ret', link.ret);
  if (link.rid) q.set('rid', link.rid);
  if (link.b) q.set('b', link.b);
  if (link.s2) q.set('s2', link.s2);
  if (link.cd) q.set('cd', String(link.cd));
  if (link.ln && link.lx) {
    q.set('ln', link.ln);
    q.set('lx', link.lx);
  }
  if (link.nm) q.set('nm', '1');
  return `https://${PAIR_HOST}/pair?${q}`;
}

/**
 * The CLI's compact pairing code (owner, 13 Nov 2026: the full link made a 49-module QR that terminals draw badly).
 * `BWX1:<channel>:<key>`, both RFC 4648 base32 without padding: uppercase only, so the QR uses alphanumeric mode
 * (33 modules instead of 49). Only the CLI shows it, so the rest is implied: the default relay, the CLI origin (a
 * claim, as the full link's `o` is) and the usual lifetime from now (the relay drops the channel at its own expiry).
 */
export const COMPACT_PAIR_PREFIX = 'BWX1:';
const CLI_PAIR_ORIGIN = 'https://cli.bwalletx.com'; // = mobile/pair/agentPairing.ts CLI_ORIGIN
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const base32 = (bytes: Uint8Array) => {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) out += B32[(acc >>> (bits -= 5)) & 31];
  }
  return bits ? out + B32[(acc << (5 - bits)) & 31] : out;
};
export const fromBase32 = (s: string) => {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of s) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error('Bad pairing code');
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) out.push((acc >>> (bits -= 8)) & 255);
  }
  return Uint8Array.from(out);
};
/** `BWX1:…` → the equivalent full pairing link; null for anything else. Throws on a malformed compact code. */
export function expandCompactPair(text: string, nowS = Math.floor(Date.now() / 1000)): string | null {
  const t = text.trim().toUpperCase();
  if (!t.startsWith(COMPACT_PAIR_PREFIX)) return null;
  const [c32, k32, ...rest] = t.slice(COMPACT_PAIR_PREFIX.length).split(':');
  if (!c32 || !k32 || rest.length) throw new Error('Bad pairing code');
  const c = fromBase32(c32);
  const k = fromBase32(k32);
  if (c.length !== 16 || k.length !== 33) throw new Error('Bad pairing code');
  return pairUrl({
    v: PAIR_VERSION,
    r: DEFAULT_RELAY,
    c: b64url(c),
    k: Array.from(k, (x) => x.toString(16).padStart(2, '0')).join(''),
    o: CLI_PAIR_ORIGIN,
    e: nowS + QR_LIFETIME_S,
  });
}

/** Parse a scanned QR (https link or bwallet:// fallback). Throws on anything else. */
export function parsePairUrl(
  text: string,
  nowS = Math.floor(Date.now() / 1000),
  opts: { allowLocalRelay?: boolean } = {},
): PairLink {
  const u = new URL(expandCompactPair(text, nowS) ?? text.trim());
  const ok =
    (u.protocol === 'https:' && PAIR_HOSTS.has(u.host) && u.pathname === '/pair') ||
    (u.protocol === 'bwallet:' && /pair/.test(u.href));
  if (!ok) throw new Error('Not a bWallet pairing code');
  const g = (k: string) => u.searchParams.get(k) ?? '';
  const link: PairLink = { v: g('v'), r: g('r'), c: g('c'), k: g('k'), o: g('o'), e: Number(g('e')) };
  if (link.v !== PAIR_VERSION) throw new Error('This pairing code needs a newer bWallet');
  if (!/^[A-Za-z0-9_-]{22}$/.test(link.c)) throw new Error('Bad pairing code');
  if (!/^0[23][0-9a-f]{64}$/i.test(link.k)) throw new Error('Bad pairing code');
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(link.r)) throw new Error('Bad pairing code');
  if (!isAllowedRelay(link.r, opts.allowLocalRelay))
    throw new Error(`This pairing code uses a pairing service ${APP_NAME} doesn't trust. Don't connect.`);
  const o = new URL(link.o);
  if (o.origin !== link.o) throw new Error('Bad pairing code');
  if (!Number.isFinite(link.e) || link.e < nowS) throw new Error('This code has expired. Ask the site for a new one.');
  if (link.e > nowS + MAX_CODE_AHEAD_S)
    throw new Error(
      "This code lasts longer than a pairing code may. Check this device's clock, or ask the site for a new one.",
    );
  const sig = g('s');
  if (sig && /^30[0-9a-f]{10,150}$/i.test(sig)) link.s = sig.toLowerCase();
  // v2 return fields: malformed ones are dropped (the link still pairs, just without a return), never fatal.
  const ret = g('ret');
  if (ret && ret.length <= RET_MAX_BYTES) link.ret = ret;
  const rid = g('rid');
  if (RID_RE.test(rid)) link.rid = rid;
  const b = g('b').toLowerCase();
  if ((BROWSER_HINTS as readonly string[]).includes(b)) link.b = b as BrowserHint;
  const sig2 = g('s2');
  if (sig2 && /^30[0-9a-f]{10,150}$/i.test(sig2)) link.s2 = sig2.toLowerCase();
  // Code length: only the exact values are honoured; anything else keeps the legacy 4 (never fatal).
  const cd = g('cd');
  if (cd === '8') link.cd = 8;
  else if (cd === '4') link.cd = 4;
  if (LOGIN_NONCE_RE.test(g('ln')) && LOGIN_EXPIRY_RE.test(g('lx'))) {
    link.ln = g('ln');
    link.lx = g('lx');
  }
  if (g('nm') === '1') link.nm = 1;
  return link;
}

// ---- Origin proof (docs/PAIRING-ORIGIN-PROOF.md; bridge audit 25 Oct 2026, B3) ----
// The relay's origin is only the WebSocket Origin header, which any non-browser client can set. A site proves its
// origin by publishing pairing keys at https://<origin>/.well-known/bwalletx-pair.json ({"keys":["02…"]}), fetched by
// the phone itself over TLS, and putting in the QR a signature by one of them over the channel, its ephemeral key,
// the origin and the expiry. Without a valid proof the wallet shows the host as "claims to be".

/** v2 limits: the return URL is at most 512 bytes; the request id is 16–64 base64url characters (16 random bytes = 22). */
export const RET_MAX_BYTES = 512;
export const RID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const PAIR_INFO_V2 = 'bwallet-pair-v2';

export const PAIR_PROOF_PATH = '/.well-known/bwalletx-pair.json';
const PROOF_MAX_BYTES = 8 * 1024;
const PROOF_TIMEOUT_MS = 5000;

/** What the site signs: binds the proof to this channel and ephemeral key, so it can't be replayed elsewhere. */
export const pairProofMessage = (l: Pick<PairLink, 'c' | 'k' | 'o' | 'e'>) =>
  Utils.toArray(`${PAIR_INFO}|proof|${l.c}|${l.k.toLowerCase()}|${l.o}|${l.e}`, 'utf8');

/** Site side: sign a link with the origin's pairing key (its public key goes in the well-known file). */
export const signPairProof = (l: Pick<PairLink, 'c' | 'k' | 'o' | 'e'>, originKey: PrivateKey) =>
  Utils.toHex(originKey.sign(pairProofMessage(l)).toDER() as number[]);

type V2Fields = Pick<PairLink, 'c' | 'k' | 'o' | 'e'> & { ret: string; rid: string; b?: string; cd?: CodeDigits };
/**
 * v2: also binds the return URL, the request id and the browser hint, so none of them can be swapped on a real
 * site's link. `b` is empty when the link has none. A link with `cd` appends `|cd=<n>`, so the code length can't be
 * downgraded on a proven link; links without `cd` sign exactly the old string.
 */
export const pairProofMessageV2 = (l: V2Fields) =>
  Utils.toArray(
    `${PAIR_INFO_V2}|proof|${l.c}|${l.k.toLowerCase()}|${l.o}|${l.e}|${l.ret}|${l.rid}|${l.b ?? ''}` +
      (l.cd ? `|cd=${l.cd}` : ''),
    'utf8',
  );

/** Site side: the v2 proof (`s2`). Sites send it next to `s`, so older wallets still see the v1 proof. */
export const signPairProofV2 = (l: V2Fields, originKey: PrivateKey) =>
  Utils.toHex(originKey.sign(pairProofMessageV2(l)).toDER() as number[]);

/** True only when the link's v1 signature checks against a key the origin itself publishes. Never throws. */
export async function verifyPairProof(link: PairLink, f: typeof fetch = fetch): Promise<boolean> {
  return (await verifyPairProofs(link, f)).v1;
}

/**
 * Both proofs with one fetch of the well-known file. `v2` is true only when `s2` signs this link's channel, key,
 * origin, expiry, `ret`, `rid` and `b`. Never throws.
 */
export async function verifyPairProofs(link: PairLink, f: typeof fetch = fetch): Promise<{ v1: boolean; v2: boolean }> {
  const no = { v1: false, v2: false };
  const want2 = !!(link.s2 && link.ret && link.rid);
  if (!link.s && !want2) return no;
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), PROOF_TIMEOUT_MS) : null;
  try {
    const o = new URL(link.o);
    if (o.protocol !== 'https:') return no;
    const r = await f(`${o.origin}${PAIR_PROOF_PATH}`, {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      ...(ctl ? { signal: ctl.signal } : {}),
    });
    if (!r.ok || (r.url && new URL(r.url).origin !== o.origin)) return no;
    const text = await r.text();
    if (text.length > PROOF_MAX_BYTES) return no;
    const keys = (JSON.parse(text) as { keys?: unknown }).keys;
    if (!Array.isArray(keys)) return no;
    const pubs = keys
      .slice(0, 8)
      .filter((k): k is string => typeof k === 'string' && /^0[23][0-9a-f]{64}$/i.test(k))
      .map((k) => PublicKey.fromString(k));
    const check = (sigHex: string | undefined, msg: number[]) => {
      if (!sigHex) return false;
      try {
        const sig = Signature.fromDER(sigHex, 'hex');
        return pubs.some((p) => p.verify(msg, sig));
      } catch {
        return false;
      }
    };
    return {
      v1: check(link.s, pairProofMessage(link)),
      v2: want2 && check(link.s2, pairProofMessageV2({ ...link, ret: link.ret!, rid: link.rid! })),
    };
  } catch {
    return no;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A fresh relay role claim (16 random bytes): the relay then admits this role only with the same claim. */
export const newClaim = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

const WALLET_CLAIM_INFO = 'bwallet-pair-wallet-claim-v1';
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * The wallet's relay claim for a fresh QR (b-Aware 26 Oct 2026, N3-2): SHA-256 of the channel and the site's pairing
 * key, both read from the QR. The site sends its digest (`wc`) when it opens the channel; the relay sees only the
 * channel ID, so a stranger who learns that can't produce this claim or lock the phone out.
 */
export function walletClaimFor(channel: string, sitePub: string): string {
  // Synchronous (@bsv/sdk Hash) so a scan opens its socket at once; same bytes as bwalletx-connect's async version.
  return b64url(new Uint8Array(Hash.sha256(Utils.toArray(`${WALLET_CLAIM_INFO}|${channel}|${sitePub}`, 'utf8'))));
}

const SESSION_CLAIM_INFO = 'bwallet-pair-wallet-claim-v2';

/**
 * Wallet claim v2 (12 Nov 2026): the wallet's relay claim for the life of a pairing. HMAC-SHA256 keyed by the ECDH
 * point of the two pairing keys (compressed), over "bwallet-pair-wallet-claim-v2|<channel>". The phone computes it
 * from its own pairing key and the site's key in the QR; the site from its key and the phone's hello. Nothing in the
 * QR or on the relay is enough to compute it, unlike walletClaimFor, which anyone who sees the QR can compute.
 */
export function sessionWalletClaim(mine: PrivateKey, theirs: string, channel: string): string {
  const point = mine.deriveSharedSecret(PublicKey.fromString(theirs)).encode(true) as number[];
  return b64url(new Uint8Array(Hash.sha256hmac(point, Utils.toArray(`${SESSION_CLAIM_INFO}|${channel}`, 'utf8'))));
}

/** claimDigest without WebCrypto (synchronous), for building a socket URL at once. Same output. */
export const claimDigestSync = (claim: string): string => Utils.toHex(Hash.sha256(Utils.toArray(claim, 'utf8')));

/** SHA-256 (hex) of a claim: what the relay stores and what a site sends as `wc`. */
export async function claimDigest(claim: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(claim))));
}

/**
 * The relay socket URL. `claim` binds the role to this client; a site opening a new channel also passes `walletClaimHash`
 * (claimDigest(walletClaimFor(...))) so only the phone that scanned the QR can take the wallet role. A v2 wallet passes
 * `walletClaimHash` too: the digest of its session claim (`nc`), which the relay binds the wallet role to from then on.
 */
export const relaySocketUrl = (
  relay: string,
  channel: string,
  role: Role,
  expiry?: number,
  claim?: string,
  walletClaimHash?: string,
) => {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(relay);
  const q = new URLSearchParams({ role });
  if (expiry) q.set('e', String(expiry));
  if (claim) q.set('claim', claim);
  if (walletClaimHash) q.set(role === 'site' ? 'wc' : 'nc', walletClaimHash);
  return `${local ? 'ws' : 'wss'}://${relay}/v1/c/${channel}?${q}`;
};

/**
 * Shared AES key + comparison code from my private key and their public key. `digits` comes from the link's `cd`
 * (default 4, the legacy code older sites show). The 8-digit code uses independent bytes, so it never starts with the
 * 4-digit one: a stripped `cd` shows a code that doesn't match the site's, rather than a matching prefix.
 */
export async function deriveSession(mine: PrivateKey, theirs: string, channel: string, digits: CodeDigits = 4) {
  const point = mine.deriveSharedSecret(PublicKey.fromString(theirs));
  const ikm = new Uint8Array(point.encode(true) as number[]);
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: fromB64url(channel), info: enc.encode(PAIR_INFO) },
      base,
      256,
    ),
  );
  const key = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
  let code: string;
  if (digits === 8) {
    const c = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: fromB64url(channel), info: enc.encode(PAIR_CODE_INFO) },
        base,
        64,
      ),
    );
    // 5 bytes (2^40) mod 10^8: bias under 0.01%.
    let n = 0n;
    for (let i = 0; i < 5; i++) n = (n << 8n) | BigInt(c[i]);
    code = (n % 100_000_000n).toString().padStart(8, '0');
  } else {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bits));
    code = String(((h[0] << 8) | h[1]) % 10000).padStart(4, '0');
  }
  return { key, code };
}

/**
 * The two digits both sides work out for a new pairing ("07"), from the secret they share (@bwalletx/connect
 * src/protocol.ts has the same). They are never sent. For a new pairing only: never when a stored one reconnects.
 */
export async function derivePairNumber(mine: PrivateKey, theirs: string, channel: string): Promise<string> {
  const ikm = new Uint8Array(mine.deriveSharedSecret(PublicKey.fromString(theirs)).encode(true) as number[]);
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const h = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: fromB64url(channel), info: enc.encode(PAIR_NUMBER_INFO) },
    base,
    32,
  );
  return String(new DataView(h).getUint32(0) % 100).padStart(2, '0');
}

/** How a comparison code is shown: 8 digits in two groups of 4 ("1234 5678"), 4 digits as they are. */
export const formatPairCode = (code: string) => (code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : code);

/** One direction-aware encrypted pipe. `me` is the sender role used in the AAD. */
export class Sealer {
  private sent = 0;
  private lastSeen = 0;
  constructor(
    private key: CryptoKey,
    private me: Role,
  ) {}

  async seal(msg: PairMessage): Promise<SealedFrame> {
    const s = ++this.sent;
    const n = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: n, additionalData: enc.encode(`${this.me}|${s}`) },
        this.key,
        enc.encode(JSON.stringify(msg)),
      ),
    );
    return { s, n: b64(n), d: b64(ct) };
  }

  /** Decrypts a frame from the other side; null for replays, reflections or tampering. */
  async open(f: SealedFrame): Promise<PairMessage | null> {
    if (!Number.isInteger(f.s) || f.s <= this.lastSeen) return null;
    const from: Role = this.me === 'site' ? 'wallet' : 'site';
    try {
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromB64(f.n), additionalData: enc.encode(`${from}|${f.s}`) },
        this.key,
        fromB64(f.d),
      );
      this.lastSeen = f.s;
      return JSON.parse(dec.decode(pt)) as PairMessage;
    } catch {
      return null;
    }
  }

  /** For resuming a session after a reload: continue counters where they were. */
  get counters() {
    return { sent: this.sent, lastSeen: this.lastSeen };
  }
  restore(c: { sent: number; lastSeen: number }) {
    this.sent = c.sent;
    this.lastSeen = c.lastSeen;
  }
}

export const isSealed = (x: unknown): x is SealedFrame =>
  !!x && typeof x === 'object' && 'd' in x && 'n' in x && 's' in x;
