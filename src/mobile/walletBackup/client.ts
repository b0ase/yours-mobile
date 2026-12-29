/**
 * Signed requests to the backup server. Each one is signed by the owner account's identity key over the method, the
 * server's own origin and path, a timestamp, a one-time nonce and the SHA-256 of the body, so a captured request can't be
 * changed, replayed or sent to another server. The owner need not be the open account, so its key signs directly.
 */
import { Hash, type PrivateKey, ProtoWallet, Random, Utils } from '@bsv/sdk';
import {
  BACKUP_PATH,
  BACKUP_PROTOCOL,
  BackupError,
  MAX_BUNDLE,
  requestMessage,
  SIGN_KEY_ID,
  type BackupOp,
} from './protocol';

export type BackupFetch = (url: string, init: RequestInit) => Promise<Response>;
/** Who asks, and where. */
export type Line = { fetch: BackupFetch; owner: PrivateKey; origin: string; now: () => number };
export type Head = { n: number; at: number | null; size: number; deleted: boolean };
export type Copy = Head & { bundle: string | null };
export type CopyInfo = { n: number; at: number; size: number; shrunk: boolean };

/** A copy can be 4 MB, on a phone's connection. */
const TIMEOUT_MS = 60_000;

export const signedRequest = async (
  owner: PrivateKey,
  origin: string,
  op: BackupOp,
  payload: Record<string, unknown>,
  now = Date.now(),
) => {
  const identityKey = owner.toPublicKey().toString();
  const text = JSON.stringify(payload);
  const nonce = Utils.toHex(Random(16));
  const payloadHash = Utils.toHex(Hash.sha256(Utils.toArray(text, 'utf8')));
  const { signature } = await new ProtoWallet(owner).createSignature({
    data: Utils.toArray(requestMessage({ origin, op, identityKey, timestamp: now, nonce, payloadHash }), 'utf8'),
    protocolID: BACKUP_PROTOCOL,
    keyID: SIGN_KEY_ID,
    counterparty: 'anyone',
  });
  return { op, identityKey, timestamp: now, nonce, payload: text, signature: Utils.toHex(signature) };
};

type Answer = { status: number; body: Record<string, unknown> };

const send = async (l: Line, op: BackupOp, payload: Record<string, unknown>): Promise<Answer> => {
  const req = await signedRequest(l.owner, l.origin, op, payload, l.now());
  let status: number;
  let body: Record<string, unknown> | null;
  try {
    const r = await l.fetch(`${l.origin}${BACKUP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = r.status;
    body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  } catch {
    throw new BackupError('offline');
  }
  // Cut off half-way, or a page from something in between: never read as "there is no copy".
  if (status === 200 && (!body || typeof body !== 'object')) throw new BackupError('server');
  if (status === 200 || (status === 409 && op === 'put')) return { status, body: body ?? {} };
  if (status === 401) throw new BackupError(body?.error === 'clock' ? 'clock' : 'refused');
  if (status === 404 && op === 'get') throw new BackupError('gone');
  if (status === 413) throw new BackupError('too-big');
  if (status === 429) throw new BackupError('busy');
  if (status === 503) throw new BackupError(body?.error === 'full' ? 'full' : 'later');
  throw new BackupError('server');
};

const whole = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new BackupError('server');
  return v;
};

const headOf = (b: Record<string, unknown>): Head => ({
  n: whole(b.n),
  at: typeof b.at === 'number' ? b.at : null,
  size: whole(b.size ?? 0),
  deleted: b.deleted === true,
});

export const getHead = async (l: Line): Promise<Head> => headOf((await send(l, 'head', {})).body);

/** The newest copy, or copy `n`. */
export const getCopy = async (l: Line, n?: number): Promise<Copy> => {
  const { body } = await send(l, 'get', n === undefined ? {} : { n });
  const head = headOf(body);
  const bundle = body.bundle ?? null;
  if (bundle !== null && (typeof bundle !== 'string' || bundle.length > MAX_BUNDLE)) throw new BackupError('damaged');
  // A number with neither a copy nor `deleted` isn't an answer this wallet may build on.
  if ((n !== undefined && head.n !== n) || (head.n > 0 && !bundle && !head.deleted)) throw new BackupError('server');
  return { ...head, bundle };
};

/** Newest first. */
export const listCopies = async (l: Line): Promise<CopyInfo[]> => {
  const { body } = await send(l, 'list', {});
  if (!Array.isArray(body.copies)) throw new BackupError('server');
  return (body.copies as Record<string, unknown>[]).map((c) => ({
    n: whole(c.n),
    at: whole(c.at),
    size: whole(c.size),
    shrunk: c.shrunk === true,
  }));
};

/** Save copy number `expect + 1`. False: another device saved one first (read again, merge, retry). */
export const putCopy = async (l: Line, expect: number, bundle: string, shrunk: boolean): Promise<boolean> => {
  if (bundle.length > MAX_BUNDLE) throw new BackupError('too-big');
  const { status, body } = await send(l, 'put', { expect, bundle, ...(shrunk ? { shrunk: true } : {}) });
  if (status === 409) return false;
  if (whole(body.n) !== expect + 1) throw new BackupError('server');
  return true;
};

/** Delete every copy. Resolves only when the server says they are gone. */
export const deleteCopies = async (l: Line): Promise<void> => {
  const { body } = await send(l, 'delete', {});
  if (body.deleted !== true) throw new BackupError('server');
};
