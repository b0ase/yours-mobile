/**
 * Opening a texted claim link (https://web.bwalletx.com/claim/t/<code>#k=<WIF>&o=<token>): at start-up (index.tsx),
 * before the router or any report can read the address bar, take the key out of the fragment, keep it in MEMORY only
 * (never storage), and clear the fragment from the address bar and history. The claim page reads it once.
 */
import { parseClaimLink, type ClaimLink } from './textDrops';

let kept: ClaimLink | null = null;

export function takeTextClaimFragment(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'> = location,
  h: Pick<History, 'replaceState'> = history,
) {
  if (!/\/claim\/t\//.test(loc.pathname) || !loc.hash) return;
  const link = parseClaimLink(loc.pathname, loc.hash);
  try {
    h.replaceState(null, '', loc.pathname + loc.search);
  } catch {
    /* ignore */
  }
  if (link) kept = link;
}

/** The kept link for this code (once: it is forgotten when read). */
export function takeTextClaim(code: string): ClaimLink | null {
  if (!kept || kept.code !== code) return null;
  const k = kept;
  kept = null;
  return k;
}
