import { BAPPS, type BApp } from '../bapps';
import { storeBannedWord } from '../storeBuild';

/** The apps, and the line under each, that Market › bApps shows a UK visitor (UkApps.tsx). */
export const ukApps = (apps: readonly BApp[] = BAPPS): BApp[] =>
  apps.filter((a) => a.status === 'live' && !a.privateOnly && !a.restricted);

export const ukAppLine = (a: Pick<BApp, 'verb'>): string => (storeBannedWord(a.verb) ? 'Open the app' : a.verb);
