/**
 * The last check before something new goes into a copy. Nothing on the saved list holds a key, but a person can type
 * their recovery words into a letter or a label. Such an item stays on the device and is left out of the backup, and the
 * person is told (state.ts `kept`).
 *
 * Public keys and transaction ids often have the look of a private key by chance, so its built-in checksum has to be
 * right too. As plain hex it has none, and looks just like a transaction id: that counts only with a word like "key" or
 * "seed" close by. Without one it can't be told, and is saved.
 */
import { Utils } from '@bsv/sdk';
import { containsPhrase } from '../errors/phraseGuard';

const B58 = '[1-9A-HJ-NP-Za-km-z]';
/** Every place one could start, also right after other letters ("key:K…" and "keyK…" alike). */
const WIF = new RegExp(`(?=([5KL]${B58}{50,51}))`, 'g');
const XPRV = new RegExp(`(?<!${B58})[xt]prv${B58}{100,}`);

const HEX = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi;
/** Said of a secret. Not a public key, and not the name of a field in something the wallet wrote ("key":"…"). */
const SECRET = /priv|secret|seed|\bwif\b|(?<!pub(?:lic)?[ _-]?)\bkeys?\b(?!\\?")/i;
const NEAR = 40;
const hasHexKey = (s: string): boolean => {
  for (const { 0: hex, index } of s.matchAll(HEX)) {
    const end = index + hex.length;
    if (SECRET.test(`${s.slice(Math.max(0, index - NEAR), index)} ${s.slice(end, end + NEAR)}`)) return true;
  }
  return false;
};

const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];

const isWif = (s: string): boolean => {
  try {
    const { prefix, data } = Utils.fromBase58Check(s);
    return prefix[0] === 0x80 && (data.length === 32 || (data.length === 33 && data[32] === 1));
  } catch {
    return false; // the checksum is wrong
  }
};
const hasWif = (s: string): boolean => {
  for (const [, w] of s.matchAll(WIF)) if (isWif(w) || isWif(w.slice(0, 51))) return true;
  return false;
};

export const looksLikeKeys = (v: unknown): boolean =>
  strings(v).some((s) => s.length >= 30 && (hasWif(s) || hasHexKey(s) || XPRV.test(s) || containsPhrase(s)));
