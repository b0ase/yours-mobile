import { BAPPS, type BApp } from '../bapps';
import { STORE_HIDDEN_APPS } from '../storeBuild';

/** The apps that Market › bApps shows a UK visitor (UkApps.tsx): none that is itself an exchange, or restricted. */
export const ukApps = (apps: readonly BApp[] = BAPPS): BApp[] =>
  apps.filter((a) => a.status === 'live' && !a.privateOnly && !a.restricted && !STORE_HIDDEN_APPS.includes(a.name));

/** Lines about trading or backing. Its own short list: importing storeBannedWord would put that list in a store bundle. */
const TRADE_TALK = /\bback\b|\bbuy|\bsell|\btrad(?:e|ing|able)|\bstak|tokenis|each token|every token/i;
export const ukAppLine = (a: Pick<BApp, 'verb'>): string => (TRADE_TALK.test(a.verb) ? 'Open the app' : a.verb);
