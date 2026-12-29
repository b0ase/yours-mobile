/** How the call screen lies over the wallet, and its words over a video. Pure, but for the names it is given to look up. */
import { isShortKey, shortKey, type Peer } from './machine';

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

/**
 * Calls are never reachable before the terms are agreed (ugc.ts): Accept then shows them, and answers after Continue.
 * `sheetUp`: the terms sheet is there, under the call. Where it isn't asked for (the setup screens) Accept answers.
 */
export const termsBeforeAnswer = (accepted: boolean, sheetUp: boolean): boolean => !accepted && sheetUp;
export const termsSheetUp = (): boolean => !!document.querySelector('[data-testid="terms-sheet"]');

type Check = (key: string, claim: string) => Promise<Peer>;
/** `claim`, when it was looked up just now and is this key's. */
const checkedName = async (key: string, claim: string | null | undefined, check: Check): Promise<Peer | null> => {
  if (!claim || isShortKey(claim)) return null;
  const found = await check(key, claim).catch(() => null);
  return found?.verified && found.key.toLowerCase() === key.toLowerCase() ? found : null;
};

/**
 * Who is being called. A name that was just checked stays. Otherwise what the person calls them in their own contacts,
 * which is theirs and not a checked name; or the first of `claims` that is that key's; with none of them the short key,
 * never a name nobody checked.
 */
export const whoIs = async (
  peer: Peer,
  claims: readonly (string | null | undefined)[],
  mine: (key: string) => string | undefined,
  check: Check,
): Promise<Peer> => {
  if (peer.verified || peer.mine) return peer;
  const own = mine(peer.key)?.trim();
  if (own && !isShortKey(own)) return { key: peer.key, label: own, verified: false, mine: true };
  for (const claim of new Set(claims)) {
    const found = await checkedName(peer.key, claim, check);
    if (found) return found;
  }
  return { key: peer.key, label: shortKey(peer.key), verified: false };
};

/** The name a caller is saved under: theirs when it was checked just now, else the short key, for the person to name. */
export const nameToSave = async (
  key: string,
  claim: string | null | undefined,
  check: Check,
): Promise<{ name: string; checked: boolean }> => {
  const found = await checkedName(key, claim, check);
  return found ? { name: found.label, checked: true } : { name: shortKey(key), checked: false };
};
