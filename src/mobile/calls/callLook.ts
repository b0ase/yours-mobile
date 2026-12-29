/** How the call screen lies over the wallet, and its words over a video. Pure, but for the names it is given to look up. */
import { termsSheetNeeded } from '../ugc/ugc';
import { shortKey, type Peer } from './machine';

/** The words under a button: readable over any picture, white included. */
export const BUTTON_WORDS = { color: '#ffffff', background: 'rgba(0, 0, 0, 0.65)' } as const;

/**
 * An incoming call lies over everything the wallet draws. Once it is answered, or while the terms are asked first, it
 * takes its usual place, under the terms sheet (ugc/UgcSheets.tsx).
 */
export const CALL_LAYER = 200;
export const RINGING_LAYER = 2147483001;
export const callLayer = (phase: string, termsFirst: boolean): number =>
  phase === 'incoming' && !termsFirst ? RINGING_LAYER : CALL_LAYER;

/** Calls are never reachable before the terms are agreed (ugc.ts): Accept then shows them, and answers after Continue. */
export const termsBeforeAnswer = (accepted: boolean, pathname: string): boolean =>
  termsSheetNeeded({ accepted, hasWallet: true, locked: false, pathname });

/**
 * Who a price is for. A name that was checked stays. Otherwise what the person calls them in their own contacts, or the
 * first of `claims` that `check` finds to be that key's; with none of them the short key, never a name nobody checked.
 */
export const whoCharges = async (
  peer: Peer,
  claims: readonly (string | null | undefined)[],
  mine: (key: string) => string | undefined,
  check: (key: string, claim: string) => Promise<Peer>,
): Promise<Peer> => {
  if (peer.verified) return peer;
  const own = mine(peer.key)?.trim();
  if (own) return { key: peer.key, label: own, verified: true };
  for (const claim of new Set(claims)) {
    if (!claim) continue;
    const found = await check(peer.key, claim).catch(() => null);
    if (found?.verified && found.key.toLowerCase() === peer.key.toLowerCase()) return found;
  }
  return { key: peer.key, label: shortKey(peer.key), verified: false };
};
