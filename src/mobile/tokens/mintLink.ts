/**
 * Mint links: a game or site we trust opens "Mint a token" with the form filled in, and gets the new token id back
 * (owner, 5 Dec 2026: Scam City players mint real tokens from the game). docs/MINT-LINK.md.
 *
 *   https://web.bwalletx.com/mint/coin?ticker=SCAM&name=Scam%20Coin&supply=1000000000&dec=0
 *     &icon=https://scammerscartel.com/icons/scam.png&return=https://scammerscartel.com/city
 *
 * ⚠ A LINK ONLY FILLS THE FORM. The player can change every field, and nothing is minted until they review it and
 * confirm the usual SendConfirmation sheet. Every value is checked with Mint a token's own rules (token.ts) and an
 * invalid one is dropped without a word; a bad link never errors the page.
 *
 * `return` is honoured only for the exact origins in RETURN_ORIGINS (https, default port, no user info, no encoded
 * tricks: the raw text must start with the origin itself). The wallet never redirects by itself: the success screen
 * shows a "Back to <app>" button that opens `<return>?token=<txid>_<vout>&ticker=<T>`, and the form shows one that
 * opens `<return>?cancelled=1`.
 *
 * Pure helpers, except fetchLinkIcon (a cookie-less https fetch). Nothing here signs or broadcasts.
 */
import { isTicker } from '../tickets/tickets';
import { validateSupply } from '../names/personalToken';
import { STANDARD_SUPPLY } from '../curves/curveChoice';
import { MAX_DECIMALS, type TokenForm } from './token';

/** Sites a mint link may send the player back to: exact origin → the button's name. */
export const RETURN_ORIGINS: ReadonlyMap<string, string> = new Map([
  ['https://scammerscartel.com', 'Scam City'],
  ['https://www.scammerscartel.com', 'Scam City'],
]);

/** Link icons: what the form takes from a link (a picked file still goes through iconFile + MAX_ICON_BYTES). */
export const LINK_ICON_MAX_BYTES = 100 * 1024;
export const LINK_ICON_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/webp', 'image/jpeg']);
export const LINK_ICON_TIMEOUT_MS = 8000;
/** Longer URLs are dropped (icon and return). */
const MAX_URL = 2048;
const MAX_NAME = 64;
/** Control characters and bidi overrides, which could make a name read differently from what is minted. */
// eslint-disable-next-line no-control-regex
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const TOKEN_ID = /^[0-9a-f]{64}_\d{1,6}$/;

export type MintLink = {
  /** Valid fields only, ready for TokenMint's `initial`. */
  initial: Partial<TokenForm>;
  /** An https image URL to fetch as the preselected icon, or null. */
  iconUrl: string | null;
  /** The allowed page to send the player back to, or null (then nothing changes). */
  returnUrl: string | null;
};

const EMPTY: MintLink = { initial: {}, iconUrl: null, returnUrl: null };

/** An https URL with no user info, or null. */
const httpsUrl = (raw: string | null): URL | null => {
  if (!raw || raw.length > MAX_URL) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return null;
    return u;
  } catch {
    return null;
  }
};

/**
 * The allowed return page, normalised, or null. Strict: https, an origin in RETURN_ORIGINS, no user info, no port,
 * and the raw text must begin with that origin (so `https://scammerscartel%2Ecom`, `HTTPS://…`, backslashes and
 * other spellings the URL parser would quietly fix up are refused rather than trusted).
 */
export const parseReturnUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const u = httpsUrl(raw);
  if (!u || u.port || !RETURN_ORIGINS.has(u.origin)) return null;
  const rest = raw.slice(u.origin.length);
  if (!raw.startsWith(u.origin) || !(rest === '' || /^[/?#]/.test(rest))) return null;
  return u.toString();
};

/** "Scam City" for an allowed return page. */
export const returnLabel = (returnUrl: string): string => {
  try {
    return RETURN_ORIGINS.get(new URL(returnUrl).origin) ?? 'the app';
  } catch {
    return 'the app';
  }
};

const ticker = (raw: string | null): string | undefined => {
  const t = (raw ?? '').trim().replace(/^\$/, '').toUpperCase();
  return t && isTicker(t) ? t : undefined;
};

const supply = (raw: string | null): string | undefined => {
  const s = (raw ?? '').trim();
  if (!s || s.length > 32 || validateSupply(s)) return undefined;
  return BigInt(s.replace(/[,_\s]/g, '')).toString();
};

const decimals = (raw: string | null): string | undefined => {
  const d = (raw ?? '').trim();
  return /^\d{1,2}$/.test(d) && Number(d) <= MAX_DECIMALS ? String(Number(d)) : undefined;
};

const name = (raw: string | null): string | undefined => {
  const n = (raw ?? '').trim();
  return n && n.length <= MAX_NAME && !HIDDEN_CHARS.test(n) ? n : undefined;
};

/** BSV-21 amounts are u64: supply × 10^decimals must fit (token.ts validateToken). */
const MAX_RAW = 2n ** 64n - 1n;

/** What a /mint/coin link carries. Anything invalid is left out; no link (or a hostile one) gives an empty result. */
export const parseMintLink = (search: string | URLSearchParams | null | undefined): MintLink => {
  if (!search) return EMPTY;
  let q: URLSearchParams;
  try {
    q = typeof search === 'string' ? new URLSearchParams(search) : search;
  } catch {
    return EMPTY;
  }
  const initial: Partial<TokenForm> = {};
  const t = ticker(q.get('ticker'));
  if (t) initial.ticker = t;
  const n = name(q.get('name'));
  if (n) initial.name = n;
  const s = supply(q.get('supply'));
  if (s) initial.supply = s;
  const d = decimals(q.get('dec'));
  // Too many decimals for this supply (or the form's standard one): keep the supply, drop the decimals (0 always fits).
  if (d && BigInt(s ?? STANDARD_SUPPLY) * 10n ** BigInt(d) <= MAX_RAW) initial.decimals = d;
  const icon = httpsUrl(q.get('icon'));
  return { initial, iconUrl: icon ? icon.toString() : null, returnUrl: parseReturnUrl(q.get('return')) };
};

/**
 * Where "Back to <app>" goes: the return page with `token` + `ticker` after a mint, or `cancelled=1` otherwise. The
 * page's own query is kept; our keys replace any it already had. Null if the page (or the token id) is not valid.
 */
export const buildReturnUrl = (
  returnUrl: string | null | undefined,
  result: { tokenId: string; ticker: string } | 'cancelled',
): string | null => {
  const ok = parseReturnUrl(returnUrl);
  if (!ok) return null;
  const u = new URL(ok);
  for (const k of ['token', 'ticker', 'cancelled']) u.searchParams.delete(k);
  if (result === 'cancelled') u.searchParams.set('cancelled', '1');
  else {
    const t = ticker(result.ticker);
    if (!TOKEN_ID.test(result.tokenId) || !t) return null;
    u.searchParams.set('token', result.tokenId);
    u.searchParams.set('ticker', t);
  }
  return u.toString();
};

/** Reads at most `max` bytes of a response body; null if it is longer. */
const readCapped = async (res: Response, max: number): Promise<Uint8Array | null> => {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= max ? buf : null;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
};

/**
 * A link's icon as a File, or null on any problem (never throws). https only, no cookies or referrer, no redirects,
 * PNG / WebP / JPEG only, at most LINK_ICON_MAX_BYTES, given up after LINK_ICON_TIMEOUT_MS.
 */
export const fetchLinkIcon = async (
  url: string | null | undefined,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  timeoutMs = LINK_ICON_TIMEOUT_MS,
): Promise<File | null> => {
  const u = httpsUrl(url ?? null);
  if (!u) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(u.toString(), {
      method: 'GET',
      credentials: 'omit',
      mode: 'cors',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: ctl.signal,
    });
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!LINK_ICON_TYPES.has(type)) return null;
    const len = Number(res.headers.get('content-length') ?? '');
    if (len > LINK_ICON_MAX_BYTES) return null;
    const bytes = await readCapped(res, LINK_ICON_MAX_BYTES);
    if (!bytes || !bytes.byteLength) return null;
    return new File([bytes as BlobPart], `icon.${type.slice(6).replace('jpeg', 'jpg')}`, { type });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};
