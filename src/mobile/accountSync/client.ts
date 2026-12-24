/**
 * Signed requests to the account-sync server (site/lib/accountSync.js). Each one is signed by the main account's
 * identity key over the method, the server's own origin and path, a timestamp, a one-time nonce and the SHA-256 of the
 * body, so a captured request can't be changed, replayed or sent to another server.
 *
 * The main account need not be the open one, so its key signs directly (ProtoWallet) instead of through the wallet.
 */
import { Hash, PrivateKey, ProtoWallet, Random, Utils } from '@bsv/sdk';
import {
  ACCOUNT_SYNC_PROTOCOL,
  MAX_BUNDLE_CHARS,
  requestMessage,
  SIGN_KEY_ID,
  SYNC_PATH,
  SyncError,
  type SyncOp,
} from './protocol';

export type SyncFetch = (url: string, init: RequestInit) => Promise<Response>;
export type Copy = { version: number; bundle: string | null; deleted: boolean };

const TIMEOUT_MS = 15_000;

export const signedRequest = async (
  main: PrivateKey,
  origin: string,
  op: SyncOp,
  payload: Record<string, unknown>,
  now = Date.now(),
) => {
  const identityKey = main.toPublicKey().toString();
  const text = JSON.stringify(payload);
  const nonce = Utils.toHex(Random(16));
  const payloadHash = Utils.toHex(Hash.sha256(Utils.toArray(text, 'utf8')));
  const { signature } = await new ProtoWallet(main).createSignature({
    data: Utils.toArray(requestMessage({ origin, op, identityKey, timestamp: now, nonce, payloadHash }), 'utf8'),
    protocolID: ACCOUNT_SYNC_PROTOCOL,
    keyID: SIGN_KEY_ID,
    counterparty: 'anyone',
  });
  return { op, identityKey, timestamp: now, nonce, payload: text, signature: Utils.toHex(signature) };
};

const send = async (
  f: SyncFetch,
  main: PrivateKey,
  origin: string,
  op: SyncOp,
  payload: Record<string, unknown>,
  now: number,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const req = await signedRequest(main, origin, op, payload, now);
  let status: number;
  let body: Record<string, unknown>;
  try {
    const r = await f(`${origin}${SYNC_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = r.status;
    body = ((await r.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  } catch {
    throw new SyncError('offline');
  }
  if (status === 200 || status === 409) return { status, body };
  if (status === 401) throw new SyncError(body.error === 'clock' ? 'clock' : 'refused');
  if (status === 413) throw new SyncError('too-big');
  if (status === 429) throw new SyncError('busy');
  throw new SyncError('server');
};

const versionOf = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new SyncError('server');
  return v;
};

export const getCopy = async (f: SyncFetch, main: PrivateKey, origin: string, now: number): Promise<Copy> => {
  const { status, body } = await send(f, main, origin, 'get', {}, now);
  if (status !== 200) throw new SyncError('server');
  const version = versionOf(body.version);
  const bundle = body.bundle ?? null;
  if (bundle !== null && (typeof bundle !== 'string' || bundle.length > MAX_BUNDLE_CHARS))
    throw new SyncError('damaged');
  return { version, bundle, deleted: body.deleted === true };
};

/** Save copy number `expect + 1`. False: another device saved one first (read again, merge, retry). */
export const putCopy = async (
  f: SyncFetch,
  main: PrivateKey,
  origin: string,
  expect: number,
  bundle: string,
  now: number,
): Promise<boolean> => {
  if (bundle.length > MAX_BUNDLE_CHARS) throw new SyncError('too-big');
  const { status, body } = await send(f, main, origin, 'put', { expect, bundle }, now);
  if (status === 409) return false;
  if (versionOf(body.version) !== expect + 1) throw new SyncError('server');
  return true;
};

/** Delete the saved copy. Resolves only when the server says it is gone. */
export const deleteCopy = async (f: SyncFetch, main: PrivateKey, origin: string, now: number): Promise<void> => {
  const { status, body } = await send(f, main, origin, 'delete', {}, now);
  if (status !== 200 || body.deleted !== true) throw new SyncError('server');
};
