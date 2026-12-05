/**
 * Tell bit-sign's issuer registry about a binding this wallet published (bit-sign #825: POST
 * /api/bitsign/issuers/register { tokenId, bindingTxid }). The server fetches the binding from chain and verifies it
 * itself; this POST is only a pointer, so nothing here is trusted by anyone.
 *
 * Fire and forget: it never blocks or fails a mint. A POST that fails (offline, server down, not on chain yet) is kept in
 * a small local queue and retried on the next app open (flushIssuerRegistrations), and again before any publish.
 */
import { REGISTRY } from './issuerVerify';
import { normTokenId } from './issuer';

export const REGISTER_QUEUE_KEY = 'bwx.issuer.register.v1';
/** Give up on one after this many tries (a binding that never verifies would otherwise be retried forever). */
export const REGISTER_MAX_TRIES = 20;

type Pending = { tokenId: string; bindingTxid: string; tries: number };
type KV = Pick<Storage, 'getItem' | 'setItem'>;
type Fetch = typeof fetch;

const store = (): KV | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export function readQueue(kv: KV | null = store()): Pending[] {
  try {
    const v = JSON.parse(kv?.getItem(REGISTER_QUEUE_KEY) || '[]') as Pending[];
    return Array.isArray(v)
      ? v.filter((p) => p && typeof p.tokenId === 'string' && /^[0-9a-f]{64}$/.test(p.bindingTxid))
      : [];
  } catch {
    return [];
  }
}

function writeQueue(q: Pending[], kv: KV | null = store()) {
  try {
    kv?.setItem(REGISTER_QUEUE_KEY, JSON.stringify(q));
  } catch {
    /* storage full or blocked: the next publish or open tries again */
  }
}

/** One POST. True when the registry accepted it (2xx), or answered that it will never accept it (4xx other than 404). */
async function post(p: { tokenId: string; bindingTxid: string }, f: Fetch): Promise<'done' | 'retry'> {
  try {
    const r = await f(`${REGISTRY}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tokenId: p.tokenId, bindingTxid: p.bindingTxid }),
    });
    // 404 = not on chain yet: retry later. Other 4xx (422 not a binding of it, 400 bad input) will not change: drop it.
    if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 404 && r.status !== 429)) return 'done';
    return 'retry';
  } catch {
    return 'retry';
  }
}

/** Register a freshly published binding now; on failure, queue it. Never throws, never blocks the caller's result. */
export async function registerBinding(
  tokenId: string,
  bindingTxid: string,
  f: Fetch = fetch,
  kv: KV | null = store(),
): Promise<void> {
  const p = { tokenId: normTokenId(tokenId), bindingTxid: bindingTxid.toLowerCase(), tries: 0 };
  if (!/^[0-9a-f]{64}$/.test(p.bindingTxid)) return;
  if ((await post(p, f)) === 'done') return;
  const q = readQueue(kv).filter((x) => x.tokenId !== p.tokenId);
  writeQueue([...q, { ...p, tries: 1 }], kv);
}

let flushing: Promise<void> | null = null;

/** Retry every queued registration once (app open, and before a publish). One flush at a time. Never throws. */
export function flushIssuerRegistrations(f: Fetch = fetch, kv: KV | null = store()): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    const left: Pending[] = [];
    for (const p of readQueue(kv)) {
      if ((await post(p, f)) === 'done') continue;
      if (p.tries + 1 < REGISTER_MAX_TRIES) left.push({ ...p, tries: p.tries + 1 });
    }
    writeQueue(left, kv);
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}
