/**
 * What the wallet and the backup server agree on (docs/WALLET-BACKUP.md). The protocol is wallet-only
 * (reservedProtocolList.ts): no site or paired app can sign a request with it or derive the key that opens a copy.
 */
export const BACKUP_PROTOCOL: [2, string] = [2, 'bwallet backup'];
/** Requests: signed to 'anyone', so the server can check them with the public key alone. */
export const SIGN_KEY_ID = 'request 1';
/** The sealing key: counterparty 'self', so only the owner account's private key derives it. */
export const SEAL_KEY_ID = 'seal 1';

export const BACKUP_PATH = '/v1/wallet-backup';
/** Most bytes of sealed copy the server takes. A sealed copy is plain ASCII, so characters and bytes are the same. */
export const MAX_BUNDLE = 4 * 1024 * 1024;

export type BackupOp = 'head' | 'get' | 'list' | 'put' | 'delete';

/** The exact text a request signs: method, the server's own origin and path, who, when, once, and the body's hash. */
export const requestMessage = (r: {
  origin: string;
  op: BackupOp;
  identityKey: string;
  timestamp: number;
  nonce: string;
  payloadHash: string;
}): string =>
  [
    'bwallet-backup',
    'v1',
    'POST',
    r.origin,
    BACKUP_PATH,
    r.op,
    r.identityKey,
    String(r.timestamp),
    r.nonce,
    r.payloadHash,
  ].join('|');

/** Why a backup didn't happen. What is on the device is unchanged by any of these. */
export type BackupProblem =
  | 'offline'
  | 'clock'
  | 'refused'
  | 'server'
  | 'full'
  | 'busy'
  | 'locked'
  | 'usb'
  | 'owner-missing'
  | 'newer'
  | 'damaged'
  | 'older'
  /** The server isn't taking backups yet (503). Try later, and don't bother the person. */
  | 'later'
  /** An older copy the person picked can't be opened. */
  | 'unreadable'
  | 'gone'
  | 'too-big'
  | 'storage';

export class BackupError extends Error {
  constructor(readonly code: BackupProblem) {
    super(code);
    this.name = 'BackupError';
  }
}
