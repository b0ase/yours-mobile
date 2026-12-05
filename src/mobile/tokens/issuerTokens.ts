import { PublicKey } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { REGISTRY } from '../issuer/bindingLookup';
import type { Fetch } from '../names/names';
import { OWN_TOKENS_EVENT, type OwnToken } from './indexFund';

/**
 * Own tokens from any device (RB, 5 Dec 2026: $BWXTEST minted on web.bwalletx.com never showed on the phone or in
 * the extension, because "own tokens" were only the ones minted on this device). bChatX's issuer registry lists the
 * tokens proven issued by a handle: GET {REGISTRY}?handle=<handle> →
 * `{ handle, issuers: [{ token_id, identity_key, ticker, kind, verified, … }] }`. Only rows that are verified and
 * whose identity_key is THIS account's identity key count, so a row someone registers against our handle (or an
 * unverified claim on our key) never makes the wallet ask us to pay for their token.
 *
 * Kept per account on this device and refreshed at most every 10 minutes. Reading it never waits on the network;
 * a failed fetch leaves the last good list exactly as it was.
 */
export const ISSUER_TOKENS_TTL_MS = 10 * 60_000;
/** After a failed fetch, don't ask again for a minute (every Wallet mount would otherwise retry). */
const RETRY_MS = 60_000;
const KEY = (identityAddress: string) => `bwallet.issuerTokens.${identityAddress}`;
const TOKEN_ID_RE = /^[0-9a-f]{64}[_.]\d{1,10}$/i;

type Cached = { at: number; key: string; tokens: OwnToken[] };

const sameKey = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/** The registry rows this identity key really issued (verified, BSV-21), as own tokens. Anything malformed: skipped. */
export function issuerTokensFrom(body: unknown, identityKey: string): OwnToken[] {
  if (!identityKey) return [];
  const rows = (body as { issuers?: unknown } | null | undefined)?.issuers;
  if (!Array.isArray(rows)) return [];
  const out: OwnToken[] = [];
  for (const x of rows) {
    if (!x || typeof x !== 'object') continue;
    // Today's rows are flat; an `{ issuer: {…} }` wrapper (the per-token route's shape) is read the same way.
    const outer = x as Record<string, unknown>;
    const r = (outer.issuer && typeof outer.issuer === 'object' ? outer.issuer : outer) as Record<string, unknown>;
    const tokenId = r.token_id ?? outer.token_id;
    const ticker = r.ticker ?? outer.ticker;
    if (r.verified !== true || !sameKey(r.identity_key, identityKey)) continue;
    if (r.kind !== undefined && r.kind !== null && r.kind !== 'bsv21') continue;
    if (typeof tokenId !== 'string' || !TOKEN_ID_RE.test(tokenId.trim())) continue;
    if (typeof ticker !== 'string' || !ticker.trim()) continue;
    const id = tokenId.trim().toLowerCase().replace('.', '_');
    if (out.some((t) => t.tokenId === id)) continue;
    out.push({ tokenId: id, ticker: ticker.trim().replace(/^\$/, '') });
  }
  return out;
}

/** Handles to ask the registry about: the paymail's name and the personal $NAME, without "$" or "@domain". */
export function registryHandles(...names: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const h = (n ?? '').trim().replace(/^\$/, '').split('@')[0].toLowerCase();
    if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(h) && !out.includes(h)) out.push(h);
  }
  return out.slice(0, 2);
}

/** Every handle's tokens for this key, or null when any lookup failed (the caller then keeps what it had). */
export async function fetchIssuerTokens(f: Fetch, handles: string[], identityKey: string): Promise<OwnToken[] | null> {
  if (!handles.length || !identityKey) return null;
  try {
    const lists = await Promise.all(
      handles.map(async (h) => {
        const r = await f(`${REGISTRY}?handle=${encodeURIComponent(h)}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`issuers ${r.status}`);
        return issuerTokensFrom(await r.json(), identityKey);
      }),
    );
    const out: OwnToken[] = [];
    for (const t of lists.flat()) if (!out.some((x) => x.tokenId === t.tokenId)) out.push(t);
    return out;
  } catch {
    return null;
  }
}

const readCache = (identityAddress: string): Cached | null => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(identityAddress)) ?? 'null') as Cached | null;
    if (!v || typeof v.at !== 'number' || typeof v.key !== 'string' || !Array.isArray(v.tokens)) return null;
    const tokens = v.tokens.filter((t) => !!t && typeof t.tokenId === 'string' && typeof t.ticker === 'string');
    return { at: v.at, key: v.key, tokens };
  } catch {
    return null;
  }
};

/** This account's registry tokens as last fetched (never waits; [] before the first good answer). */
export const cachedIssuerTokens = (identityAddress?: string): OwnToken[] =>
  identityAddress ? (readCache(identityAddress)?.tokens ?? []) : [];

const flights = new Map<string, Promise<void>>();
const failedAt = new Map<string, number>();

export type RefreshDeps = {
  f?: Fetch;
  now?: () => number;
  /** This account's identity public key, or null when the wallet can't say (locked, switching accounts). */
  identityKey?: () => Promise<string | null>;
  handles?: () => string[];
};

const ctxIdentityKey = (ctx: OneSatContext, identityAddress: string) => async (): Promise<string | null> => {
  try {
    const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
    // Right after an account switch the context can still be the previous account's wallet: skip, don't mix.
    return PublicKey.fromString(publicKey).toAddress() === identityAddress ? publicKey : null;
  } catch {
    return null;
  }
};

/**
 * Refresh this account's registry tokens when the cached list is older than 10 minutes. A changed list fires
 * OWN_TOKENS_EVENT (the pending-indexing check runs again). Never throws; a failure changes nothing.
 */
export function refreshIssuerTokens(
  ctx: OneSatContext | undefined,
  identityAddress: string | undefined,
  handles: () => string[],
  deps: RefreshDeps = {},
): Promise<void> {
  if (!identityAddress || (!ctx && !deps.identityKey)) return Promise.resolve();
  const now = deps.now ?? Date.now;
  const cached = readCache(identityAddress);
  if (cached && now() - cached.at < ISSUER_TOKENS_TTL_MS) return Promise.resolve();
  if (now() - (failedAt.get(identityAddress) ?? -Infinity) < RETRY_MS) return Promise.resolve();
  const running = flights.get(identityAddress);
  if (running) return running;
  const run = (async () => {
    const key = await (deps.identityKey ?? ctxIdentityKey(ctx as OneSatContext, identityAddress))();
    const hs = (deps.handles ?? handles)();
    if (!key || !hs.length) return;
    const tokens = await fetchIssuerTokens(deps.f ?? ((u, i) => fetch(u, i)), hs, key);
    if (!tokens) {
      failedAt.set(identityAddress, now());
      return;
    }
    failedAt.delete(identityAddress);
    const before = cached && sameKey(cached.key, key) ? cached.tokens : [];
    try {
      localStorage.setItem(KEY(identityAddress), JSON.stringify({ at: now(), key, tokens } satisfies Cached));
    } catch {
      return;
    }
    const changed = JSON.stringify(before) !== JSON.stringify(tokens);
    if (changed) {
      try {
        window.dispatchEvent(new Event(OWN_TOKENS_EVENT));
      } catch {
        /* no window in tests */
      }
    }
  })()
    .catch(() => undefined)
    .finally(() => flights.delete(identityAddress));
  flights.set(identityAddress, run);
  return run;
}

/** Tests: forget in-flight and failure state. */
export const resetIssuerTokensState = () => {
  flights.clear();
  failedAt.clear();
};
