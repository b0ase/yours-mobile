import { X_FRONT_SERVER } from '../auth/xLink';

/**
 * Claim a name reserved for an X account (owner, 3 Dec 2026: hooligan@ for @fthooligan; server: site/lib/xHolds.js).
 *
 *   web.bwalletx.com/claim/<alias>   → router /m/claim/<alias> (url/publicUrl.ts maps it)
 *   "Continue with X"                → auth.bwalletx.com/x?client=bwalletx&return=<that page>&nonce=<fresh>
 *                                      (X login, then the web wallet signs the link: docs/CONTINUE-WITH-X.md)
 *   back at /claim/<alias>#bwx_x=…   → takeXClaimReturn() (index.tsx, at start-up) keeps the attestation for this
 *                                      tab and clears the address bar; the page sends it with the signed register.
 *
 * The server decides: the attestation must be ours, for the reserved X id AND this wallet's identity key, fresh, and
 * the X link must not have moved to another key since. Nothing here is trusted beyond showing the right words.
 */
export const X_CLAIM_CLIENT = 'bwalletx';
const ALIAS_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
const NONCE_KEY = 'bwx:xclaim-nonce';
const RESULT_KEY = 'bwx:xclaim-result';

/** The router path for a claim link, or null. */
export const claimRoute = (alias: string) => (ALIAS_RE.test(alias) ? `/m/claim/${alias}` : null);

/** The alias in an address-bar path /claim/<alias> (or the router's /m/claim/<alias>), or null. */
export const claimAliasFromPath = (pathname: string): string | null => {
  const m = /^(?:\/m)?\/claim\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  const a = decodeURIComponent(m[1]).toLowerCase();
  return ALIAS_RE.test(a) ? a : null;
};

/** Where "Continue with X" goes for this alias. `origin` is the web wallet's (the return must be a registered origin). */
export const xClaimStartUrl = (alias: string, origin: string, nonce: string, server = X_FRONT_SERVER) => {
  const q = new URLSearchParams({ client: X_CLAIM_CLIENT, return: `${origin}/claim/${alias}`, nonce });
  return `${server}/x?${q.toString()}`;
};

/** A fresh nonce (the attestation carries it back; [A-Za-z0-9._~-], 8-128 chars). */
export const newNonce = (rand: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))) =>
  Array.from(rand(18), (b) => b.toString(16).padStart(2, '0')).join('');

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const session = (): Store | null => {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
};

/** Remember the nonce for this alias in this tab, then go to X. */
export const startXClaim = (
  alias: string,
  s: Store | null = session(),
  go = (u: string) => location.assign(u),
  origin: string = location.origin,
) => {
  const nonce = newNonce();
  s?.setItem(NONCE_KEY, JSON.stringify({ alias, nonce }));
  go(xClaimStartUrl(alias, origin, nonce));
};

export type XClaimReturn = { alias: string; attestation: string; xUsername: string } | { alias: string; error: string };

const ERRORS: Record<string, string> = {
  cancelled: 'You cancelled the X sign-in.',
  unavailable: 'Continue with X isn’t open yet. Link X in Settings › Link your accounts, then come back here.',
  rate_limited: 'Too many sign-ins from this network. Try again in a while.',
  x_error: 'X didn’t answer. Try again.',
  bad_request: 'That sign-in didn’t work. Try again.',
};

/**
 * Pure: the result of the X sign-in for a claim page's fragment. Checks only what the page can (it came back to the
 * claim it was started for, with this tab's nonce); the server checks the signature and the rest.
 */
export const parseXClaimReturn = (
  pathname: string,
  hash: string,
  started: { alias: string; nonce: string } | null,
): XClaimReturn | null => {
  const alias = claimAliasFromPath(pathname);
  if (!alias) return null;
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const err = p.get('bwx_x_error');
  if (err) return { alias, error: ERRORS[err] ?? ERRORS.bad_request };
  const raw = p.get('bwx_x');
  if (!raw) return null;
  if (!started || started.alias !== alias) return { alias, error: 'That sign-in was for another page. Try again.' };
  try {
    const bin = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    const a = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) as {
      type?: unknown;
      nonce?: unknown;
      x?: { username?: unknown };
    };
    if (a?.type !== 'x-link' || a.nonce !== started.nonce)
      return { alias, error: 'That sign-in was for another page. Try again.' };
    return { alias, attestation: raw, xUsername: String(a.x?.username ?? '') };
  } catch {
    return { alias, error: ERRORS.bad_request };
  }
};

/** Start-up: back from X on /claim/<alias>#bwx_x=… → keep the result for this tab and clear the fragment. */
export const takeXClaimReturn = (s: Store | null = session()) => {
  if (typeof location === 'undefined' || !/bwx_x(_error)?=/.test(location.hash)) return;
  let started: { alias: string; nonce: string } | null = null;
  try {
    started = JSON.parse(s?.getItem(NONCE_KEY) ?? 'null');
  } catch {
    started = null;
  }
  const r = parseXClaimReturn(location.pathname, location.hash, started);
  if (!r) return;
  s?.removeItem(NONCE_KEY);
  s?.setItem(RESULT_KEY, JSON.stringify(r));
  try {
    history.replaceState(null, '', location.pathname + location.search);
  } catch {
    /* ignore */
  }
};

/** The kept result for this alias (once: it is removed when read). */
export const takeXClaimResult = (alias: string, s: Store | null = session()): XClaimReturn | null => {
  try {
    const r = JSON.parse(s?.getItem(RESULT_KEY) ?? 'null') as XClaimReturn | null;
    if (!r || r.alias !== alias) return null;
    s?.removeItem(RESULT_KEY);
    return r;
  } catch {
    return null;
  }
};

/** What the server says about the reservation (site/lib/paymail.js `x-hold`): never the X id or a key. */
export type XHoldStatus = {
  alias: string;
  status: 'none' | 'held' | 'claimed' | 'expired' | 'taken';
  xHandle?: string | null;
};

export type ClaimView =
  | { kind: 'not-reserved' }
  | { kind: 'mine' }
  | { kind: 'taken' }
  | { kind: 'ready'; xHandle: string | null } // this wallet already proves the X account: Claim
  | { kind: 'sign-in'; xHandle: string | null }; // Continue with X first

/** Pure: which screen. `available` = the paymail server's `available` answer for this wallet's key. */
export const claimView = (
  hold: XHoldStatus | null,
  available: { status?: string; available?: boolean } | null,
): ClaimView => {
  if (available?.status === 'mine') return { kind: 'mine' };
  if (!hold || hold.status === 'none' || hold.status === 'expired') return { kind: 'not-reserved' };
  if (hold.status === 'claimed' || hold.status === 'taken') return { kind: 'taken' };
  const xHandle = hold.xHandle ?? null;
  return available?.available ? { kind: 'ready', xHandle } : { kind: 'sign-in', xHandle };
};
