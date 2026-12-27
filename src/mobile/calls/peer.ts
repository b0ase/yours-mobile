import {
  identityKeyOf,
  parseRecipient,
  resolveRecipient,
  ResolveError,
  type Fetch,
  type Resolved,
} from '../names/names';
import { shortKey, type Peer } from './machine';

/**
 * "Call a name": $handle, paymail or OpNS name → the callee's IDENTITY KEY, via the same
 * resolution the Send screen uses (paymail pki / OpNS idKey). A bare address has no key, and an OpNS idKey counts
 * only when it is a binding its key signed on the owner output, checked on chain. A name Send refuses (a bad, changed
 * or unproven binding) is refused here too (names.ts identityKeyOf).
 */
export async function resolveCallee(f: Fetch, raw: string): Promise<Peer> {
  const p = parseRecipient(raw);
  if (p.kind === 'address') throw new ResolveError('Call a $handle, paymail or name, not an address');
  const r = await resolveRecipient(f, p);
  return peerOf(r);
}

/** A resolved name as someone to call, pay a wage or a door ticket, mail or make an offer to. */
export const peerOf = (r: Parameters<typeof identityKeyOf>[0] & Pick<Resolved, 'input'>): Peer => {
  // Refuses what Send refuses, so such a key is also never proof of who is calling (verifyCaller).
  const key = identityKeyOf(r);
  if (!key) throw new ResolveError(`${r.input} has no identity key to call`);
  return { key, label: r.input, verified: true };
};

/**
 * Who is calling. The server stores the label the CALLER asserted; anyone could claim
 * "$boase". So it is shown as verified only if resolving that label yields the caller's key;
 * otherwise the short key is shown with the claim alongside.
 */
export async function verifyCaller(f: Fetch, key: string, label: string | null): Promise<Peer> {
  if (!label) return { key, label: shortKey(key), verified: false };
  try {
    const resolved = await resolveCallee(f, label);
    if (resolved.key === key) return { key, label, verified: true };
  } catch {
    /* fall through */
  }
  return { key, label: `${shortKey(key)} (says ${label})`, verified: false };
}
