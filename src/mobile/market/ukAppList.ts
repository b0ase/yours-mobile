import { BAPPS, type BApp } from '../bapps';

/** The apps, and the line under each, that Market › bApps shows a UK visitor (UkApps.tsx). */
export const ukApps = (apps: readonly BApp[] = BAPPS): BApp[] =>
  apps.filter((a) => a.status === 'live' && !a.privateOnly && !a.restricted);

/** Lines about trading or backing. Its own short list: importing storeBannedWord would put that list in a store bundle. */
const TRADE_TALK = /\bback\b|\bbuy|\bsell|\btrad(?:e|ing)|\bstak|tokenis|each token|every token/i;
export const ukAppLine = (a: Pick<BApp, 'verb'>): string => (TRADE_TALK.test(a.verb) ? 'Open the app' : a.verb);
