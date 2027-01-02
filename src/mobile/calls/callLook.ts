/** How the call screen lies over the wallet, and its words over a video. Pure, but for the names it is given to look up. */
import { looksLikeName, UNVERIFIED_SUFFIX } from '../chat/contacts';
import { isShortKey, shortKey, type Peer } from './machine';

/** The words under a button, and who and how long over a video: readable over any picture, white included. */
export const BUTTON_WORDS = { color: '#ffffff', background: 'rgba(0, 0, 0, 0.65)' } as const;

/**
 * An incoming call lies over everything the wallet draws: sheets, approvals, the fingerprint sheet (layers.test.ts reads
 * them all). What it lies over takes no press meantime, and is as it was afterwards (pages/requests/ground.ts). Once it is answered, or while the terms are asked first, it
 * takes its usual place, under the terms sheet (ugc/UgcSheets.tsx).
 */
export const CALL_LAYER = 200;
export const RINGING_LAYER = 2147483640;
export const callLayer = (phase: string, termsFirst: boolean): number =>
  phase === 'incoming' && !termsFirst ? RINGING_LAYER : CALL_LAYER;

/**
 * What is on screen, as far as a press goes. When it changes, what lies under a finger does too, so no press counts for a
 * moment (pages/requests/ground.ts): neither on the call nor on what was under it. Ringing out, connecting and talking
 * have their buttons in the same places.
 */
export const callScene = (phase: string, termsFirst: boolean): string => {
  if (phase === 'idle' || phase === 'ended' || phase === 'quote') return phase;
  if (phase !== 'incoming') return 'on';
  return termsFirst ? 'terms' : 'ringing';
};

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

/** What the person has for this key in their contacts, if it is a name. */
const ownName = (peer: Peer, mine: Mine): string | undefined => {
  const own = (peer.mine ? peer.label : mine(peer.key))?.trim().replace(UNVERIFIED_SUFFIX, '');
  return own && !isShortKey(own) ? own : undefined;
};
type Mine = (key: string) => string | undefined;

/**
 * Who it is, before anybody was asked: nothing here waits. A free-form name from the contacts ("Mum") is the person's own
 * and stands as it is. One that reads like a $name or a paymail may only ever have been claimed, so it says it isn't
 * verified. `says`: what a caller calls themselves.
 */
export const atOnce = (peer: Peer, mine: Mine, says?: string | null): Peer => {
  if (peer.verified) return peer;
  const own = ownName(peer, mine);
  if (own)
    return {
      key: peer.key,
      label: looksLikeName(own) ? `${own}${UNVERIFIED_SUFFIX}` : own,
      verified: false,
      mine: true,
    };
  return { key: peer.key, label: says ? `${shortKey(peer.key)} (says ${says})` : shortKey(peer.key), verified: false };
};

/** A call's name in the list: the one in your own book, or else the key with what the caller says it is. */
export const rowName = (key: string, says: string | null | undefined, book: string | undefined, mine: Mine): string =>
  book ?? atOnce({ key, label: shortKey(key), verified: false }, mine, isShortKey(says ?? '') ? null : says).label;

/**
 * The same, once the names were looked up: one that is this key's now is a checked name. The contacts come first, then the
 * first of `claims` that is theirs. Otherwise it stays as it was at once: never a name nobody checked as if it were true.
 */
export const whoIs = async (
  peer: Peer,
  claims: readonly (string | null | undefined)[],
  mine: Mine,
  check: Check,
): Promise<Peer> => {
  if (peer.verified) return peer;
  const own = ownName(peer, mine);
  if (own) return (looksLikeName(own) && (await checkedName(peer.key, own, check))) || atOnce(peer, mine);
  for (const claim of new Set(claims)) {
    const found = await checkedName(peer.key, claim, check);
    if (found) return found;
  }
  return atOnce(peer, mine);
};

/** What a server may be told somebody is called: a name that was just checked, or nothing. Never what is in the contacts. */
export const labelToSend = (peer: Peer): string | undefined => (peer.verified ? peer.label : undefined);

/** The name a caller is saved under: theirs when it was checked just now, else the short key, for the person to name. */
export const nameToSave = async (
  key: string,
  claim: string | null | undefined,
  check: Check,
): Promise<{ name: string; checked: boolean }> => {
  const found = await checkedName(key, claim, check);
  return found ? { name: found.label, checked: true } : { name: shortKey(key), checked: false };
};
