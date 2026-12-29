/**
 * Sealing a backup copy, the way accountSync/seal.ts seals the accounts. The key comes from the owner account's identity
 * key through the wallet's own BRC-42/43 derivation (BACKUP_PROTOCOL, counterparty 'self'), then HKDF-SHA256 with a fresh
 * salt, then AES-256-GCM.
 *
 * The header (kind, format, owner key, copy number, salt) is the additional data, so a copy can't be opened as someone
 * else's, or served again under another number. The text is padded to 16 KB steps, so its size says little.
 */
import { KeyDeriver, type PrivateKey } from '@bsv/sdk';
import { b64url, fromB64url } from '../passkey/seedBackup';
import { BACKUP_PROTOCOL, BackupError, SEAL_KEY_ID } from './protocol';
import { bundleText, parseBundle, type Records } from './records';

export const SEAL_KIND = 'bwallet-backup';
export const SEAL_FORMAT = 1;
const HKDF_INFO = 'bwallet backup v1 aes-256-gcm';
const PAD_TO = 16 * 1024;

type Sealed = { kind: string; v: number; key: string; n: number; salt: string; iv: string; ct: string };

const enc = new TextEncoder();
const aad = (h: Pick<Sealed, 'key' | 'n' | 'salt'>) =>
  enc.encode(JSON.stringify([SEAL_KIND, SEAL_FORMAT, h.key, h.n, h.salt])) as BufferSource;

const aesKey = async (owner: PrivateKey, salt: Uint8Array): Promise<CryptoKey> => {
  const shared = new KeyDeriver(owner).deriveSymmetricKey(BACKUP_PROTOCOL, SEAL_KEY_ID, 'self');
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

/** Seal `records` as copy number `n` (the number the server will give it: the one it read, plus one). */
export const sealRecords = async (records: Records, owner: PrivateKey, n: number): Promise<string> => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const head = { key: owner.toPublicKey().toString(), n, salt: b64url(salt) };
  // JSON ignores trailing spaces, so the padding needs no format of its own.
  const plain = enc.encode(bundleText(records));
  const padded = new Uint8Array(Math.ceil((plain.length + 1) / PAD_TO) * PAD_TO).fill(0x20);
  padded.set(plain);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(head) },
    await aesKey(owner, salt),
    padded as BufferSource,
  );
  const out: Sealed = { kind: SEAL_KIND, v: SEAL_FORMAT, ...head, iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
  return JSON.stringify(out);
};

/** Open copy number `n`. 'newer' for a format this version doesn't know, 'damaged' for anything else wrong. */
export const openRecords = async (sealed: string, owner: PrivateKey, n: number): Promise<Records> => {
  let s: Partial<Sealed> | null;
  try {
    s = JSON.parse(sealed) as Partial<Sealed> | null;
  } catch {
    throw new BackupError('damaged');
  }
  if (!s || s.kind !== SEAL_KIND || typeof s.v !== 'number') throw new BackupError('damaged');
  if (s.v > SEAL_FORMAT) throw new BackupError('newer');
  const key = owner.toPublicKey().toString();
  if (s.v !== SEAL_FORMAT || s.key !== key || s.n !== n) throw new BackupError('damaged');
  if (typeof s.salt !== 'string' || typeof s.iv !== 'string' || typeof s.ct !== 'string')
    throw new BackupError('damaged');
  let text: string;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64url(s.iv) as BufferSource, additionalData: aad({ key, n, salt: s.salt }) },
      await aesKey(owner, fromB64url(s.salt)),
      fromB64url(s.ct) as BufferSource,
    );
    text = new TextDecoder().decode(plain);
  } catch {
    throw new BackupError('damaged');
  }
  const records = parseBundle(text);
  if (records === 'newer') throw new BackupError('newer');
  if (!records) throw new BackupError('damaged');
  return records;
};
