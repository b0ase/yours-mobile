/**
 * The last check before something new goes into a copy. Nothing on the saved list holds a key, but a person can type
 * their recovery words into a letter or a label. Such an item stays on the device and is left out of the backup.
 */
import { containsPhrase } from '../errors/phraseGuard';

const B58 = '[1-9A-HJ-NP-Za-km-z]';
const WIF = new RegExp(`(?<!${B58})[5KL]${B58}{50,51}(?!${B58})`);
const XPRV = new RegExp(`(?<!${B58})[xt]prv${B58}{100,}`);

const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];

export const looksLikeKeys = (v: unknown): boolean =>
  strings(v).some((s) => s.length >= 30 && (WIF.test(s) || XPRV.test(s) || containsPhrase(s)));
