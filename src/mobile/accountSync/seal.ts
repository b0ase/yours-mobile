/**
 * Sealing the copy of the user's accounts (docs/ACCOUNT-SYNC.md). The key comes from the main account's identity key
 * through the wallet's own BRC-42/43 derivation (ACCOUNT_SYNC_PROTOCOL, counterparty 'self'), then HKDF-SHA256 with a
 * fresh salt, then AES-256-GCM:
 *
 *   BRC-42 symmetric key → HKDF(salt = random 16 bytes, info = HKDF_INFO) → AES-256-GCM
 *
 * The header (kind, format, main identity key, copy number, salt) is the additional data, so a copy can't be opened
 * as someone else's, or served again under a newer number. The text is padded so its size says little about how many
 * accounts are inside. The server only ever has the result.
 */
import { KeyDeriver, PrivateKey } from '@bsv/sdk';
import { b64url, fromB64url } from '../passkey/seedBackup';
import { parseBundle, type Bundle } from './bundle';
import { ACCOUNT_SYNC_PROTOCOL, SEAL_KEY_ID, SyncError } from './protocol';

export const SEAL_KIND = 'bwallet-account-sync';
export const SEAL_FORMAT = 1;
const HKDF_INFO = 'bwallet account sync v1 aes-256-gcm';
const PAD_TO = 4096;

type Sealed = { kind: string; v: number; key: string; n: number; salt: string; iv: string; ct: string };

const enc = new TextEncoder();
const aad = (h: Pick<Sealed, 'key' | 'n' | 'salt'>) =>
  enc.encode(JSON.stringify([SEAL_KIND, SEAL_FORMAT, h.key, h.n, h.salt])) as BufferSource;

const aesKey = async (main: PrivateKey, salt: Uint8Array): Promise<CryptoKey> => {
  const shared = new KeyDeriver(main).deriveSymmetricKey(ACCOUNT_SYNC_PROTOCOL, SEAL_KEY_ID, 'self');
  const ikm = await crypto.subtle.importKey('raw', new Uint8Array(shared.toArray('be', 32)), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: enc.encode(HKDF_INFO) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

/** Seal `bundle` as copy number `n` (the number the server will give it). */
export const sealBundle = async (bundle: Bundle, main: PrivateKey, n: number): Promise<string> => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const head = { key: main.toPublicKey().toString(), n, salt: b64url(salt) };
  // JSON ignores trailing spaces, so the padding needs no format of its own.
  const plain = enc.encode(JSON.stringify(bundle));
  const padded = new Uint8Array(Math.ceil((plain.length + 1) / PAD_TO) * PAD_TO).fill(0x20);
  padded.set(plain);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(head) },
    await aesKey(main, salt),
    padded as BufferSource,
  );
  const out: Sealed = { kind: SEAL_KIND, v: SEAL_FORMAT, ...head, iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
  return JSON.stringify(out);
};

/** Open copy number `n`. SyncError 'newer' for a format this version doesn't know, 'damaged' for anything else wrong. */
export const openBundle = async (sealed: string, main: PrivateKey, n: number): Promise<Bundle> => {
  let s: Partial<Sealed> | null;
  try {
    s = JSON.parse(sealed) as Partial<Sealed> | null;
  } catch {
    throw new SyncError('damaged');
  }
  if (!s || s.kind !== SEAL_KIND || typeof s.v !== 'number') throw new SyncError('damaged');
  if (s.v > SEAL_FORMAT) throw new SyncError('newer');
  const key = main.toPublicKey().toString();
  if (s.v !== SEAL_FORMAT || s.key !== key || s.n !== n) throw new SyncError('damaged');
  if (typeof s.salt !== 'string' || typeof s.iv !== 'string' || typeof s.ct !== 'string')
    throw new SyncError('damaged');
  let text: string;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64url(s.iv) as BufferSource, additionalData: aad({ key, n, salt: s.salt }) },
      await aesKey(main, fromB64url(s.salt)),
      fromB64url(s.ct) as BufferSource,
    );
    text = new TextDecoder().decode(plain);
  } catch {
    throw new SyncError('damaged');
  }
  const bundle = parseBundle(text);
  if (bundle === 'newer') throw new SyncError('newer');
  if (!bundle) throw new SyncError('damaged');
  return bundle;
};
