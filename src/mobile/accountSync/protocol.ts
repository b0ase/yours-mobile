/**
 * What the client and site/lib/accountSync.js agree on. The protocol is wallet-only (reservedProtocolList.ts): no site
 * or paired app can sign a request with it or derive the key that opens the copy.
 */
export const ACCOUNT_SYNC_PROTOCOL: [2, string] = [2, 'bwallet account sync'];
/** Requests: signed to 'anyone', so the server can check them with the public key alone. */
export const SIGN_KEY_ID = 'request 1';
/** The sealing key: counterparty 'self', so only the main account's private key derives it. */
export const SEAL_KEY_ID = 'seal 1';

export const SYNC_PATH = '/api/account-sync';
/** Most characters of sealed copy the server stores (the migration has the same limit). */
export const MAX_BUNDLE_CHARS = 262_144;

export type SyncOp = 'get' | 'put' | 'delete';

/** The exact text a request signs: method, the server's own origin and path, who, when, once, and the body's hash. */
export const requestMessage = (r: {
  origin: string;
  op: SyncOp;
  identityKey: string;
  timestamp: number;
  nonce: string;
  payloadHash: string;
}): string =>
  [
    'bwallet-account-sync',
    'v1',
    'POST',
    r.origin,
    SYNC_PATH,
    r.op,
    r.identityKey,
    String(r.timestamp),
    r.nonce,
    r.payloadHash,
  ].join('|');

/** Why a sync stopped. The wallet's accounts are unchanged by any of these. */
export type SyncProblem =
  | 'offline'
  | 'clock'
  | 'refused'
  | 'server'
  | 'busy'
  | 'locked'
  | 'usb'
  | 'main-missing'
  | 'old-copy'
  | 'newer'
  | 'damaged'
  | 'older'
  | 'too-big'
  | 'storage';

export class SyncError extends Error {
  constructor(readonly code: SyncProblem) {
    super(code);
    this.name = 'SyncError';
  }
}
