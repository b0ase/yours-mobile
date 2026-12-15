/**
 * A site's on-chain permission tokens (b-Aware 898, 15 Dec 2026).
 *
 * The local permission manager keeps grants in IndexedDB, but a counterparty (pact) grant is still minted on chain by
 * the upstream manager, and every ensure* check falls back to the chain when the local store misses. Its own
 * revokeAllForOriginator and list* only see IndexedDB, so Revoke All / Forget site / Block left the on-chain tokens,
 * and the site kept that access with no prompt. This lists the site's tokens with the upstream (on-chain) methods and
 * spends them.
 */

type Token = { txid: string; outputIndex: number };
type Lister = (this: unknown, args: { originator: string }) => Promise<Token[]>;
type Upstream = {
  listProtocolPermissions: Lister;
  listBasketAccess: Lister;
  listCertificateAccess: Lister;
  listSpendingAuthorizations: Lister;
  revokePermissions: (this: unknown, tokens: Token[]) => Promise<unknown>;
};

const LISTS = [
  'listProtocolPermissions',
  'listBasketAccess',
  'listCertificateAccess',
  'listSpendingAuthorizations',
] as const;

/**
 * The upstream prototype: the second one up the chain that defines listProtocolPermissions itself (the first is the
 * local manager's IndexedDB-only override). Found by shape, not by class name, which a minified build renames.
 */
export function upstreamPermissionMethods(manager: object): Upstream | null {
  let owners = 0;
  for (let p = Object.getPrototypeOf(manager); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    if (!Object.prototype.hasOwnProperty.call(p, 'listProtocolPermissions')) continue;
    if (++owners < 2) continue;
    const u = p as Partial<Upstream>;
    if (LISTS.every((k) => typeof u[k] === 'function') && typeof u.revokePermissions === 'function')
      return u as Upstream;
    return null;
  }
  return null;
}

/** Spends every on-chain permission token the site holds. Returns how many were found. Throws when it cannot look. */
export async function revokeOnChainGrantsFor(manager: object, originator: string): Promise<number> {
  const up = upstreamPermissionMethods(manager);
  if (!up) throw new Error('on-chain permission listing is unavailable');
  const lists = await Promise.all(LISTS.map((k) => up[k].call(manager, { originator })));
  const seen = new Set<string>();
  const tokens = lists.flat().filter((t) => {
    const k = `${t.txid}.${t.outputIndex}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (tokens.length) await up.revokePermissions.call(manager, tokens);
  const clear = (manager as { clearPermissionCache?: () => void }).clearPermissionCache;
  if (typeof clear === 'function') clear.call(manager);
  return tokens.length;
}
