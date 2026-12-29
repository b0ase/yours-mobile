/**
 * Test support: a pretend backup server that keeps to the contract (docs/WALLET-BACKUP.md), in memory. It checks every
 * request the way the real one does: signature, clock, one-time nonce, number, size. Nothing in a test reaches a network.
 */
import { Hash, ProtoWallet, Utils } from '@bsv/sdk';
import { BACKUP_PATH, BACKUP_PROTOCOL, MAX_BUNDLE, SIGN_KEY_ID } from './protocol';

export const ORIGIN = 'https://backup.test';
const WINDOW_MS = 5 * 60_000;
const OPS = ['head', 'get', 'list', 'put', 'delete'];
type Kept = { n: number; at: number; size: number; shrunk: boolean; bundle: string };
type Body = Record<string, unknown>;
export type Answer = [number, Body];

export const pretendServer = (now: () => number, origin = ORIGIN) => {
  const heads = new Map<string, number>();
  const copies = new Map<string, Kept[]>();
  const nonces = new Map<string, number>();
  const of = (key: string) => copies.get(key) ?? [];

  const handle = async (b: Body): Promise<Answer> => {
    const key = String(b.identityKey);
    if (!OPS.includes(String(b.op))) return [400, { error: 'bad-request' }];
    if (!/^0[23][0-9a-f]{64}$/.test(key)) return [401, { error: 'bad-key' }];
    if (!/^[0-9a-f]{32}$/.test(String(b.nonce))) return [401, { error: 'bad-nonce' }];
    if (typeof b.payload !== 'string') return [400, { error: 'bad-request' }];
    if (Math.abs(now() - Number(b.timestamp)) > WINDOW_MS) return [401, { error: 'clock' }];
    const hash = Utils.toHex(Hash.sha256(Utils.toArray(b.payload, 'utf8')));
    // Written out here on purpose, not taken from protocol.ts: the client must match the contract, not itself.
    const signed = ['bwallet-backup', 'v1', 'POST', origin, BACKUP_PATH, b.op, key, b.timestamp, b.nonce, hash].join(
      '|',
    );
    const good = await new ProtoWallet('anyone')
      .verifySignature({
        data: Utils.toArray(signed, 'utf8'),
        signature: Utils.toArray(String(b.signature), 'hex'),
        protocolID: BACKUP_PROTOCOL,
        keyID: SIGN_KEY_ID,
        counterparty: key,
      })
      .then((r) => r.valid)
      .catch(() => false);
    if (!good) return [401, { error: 'bad-signature' }];
    const p = JSON.parse(b.payload) as { n?: number; expect?: number; bundle?: string; shrunk?: boolean };
    if (
      b.op === 'put' &&
      (!Number.isSafeInteger(p.expect) || p.expect! < 0 || typeof p.bundle !== 'string' || !p.bundle)
    )
      return [400, { error: 'bad-request' }];
    if (b.op === 'put' && p.bundle!.length > MAX_BUNDLE) return [413, { error: 'too-big' }];
    for (const [k, until] of nonces) if (until < now()) nonces.delete(k);
    if (nonces.has(`${key}|${b.nonce}`)) return [401, { error: 'replay' }];
    if ([...nonces.keys()].filter((k) => k.startsWith(key)).length >= 120) return [429, { error: 'rate-limited' }];
    nonces.set(`${key}|${b.nonce}`, now() + 2 * WINDOW_MS + 60_000);

    const n = heads.get(key) ?? 0;
    const list = of(key);
    if (b.op === 'put') {
      if (p.expect !== n) return [409, { error: 'conflict', n }];
      const copy = { n: n + 1, at: now(), size: p.bundle!.length, shrunk: p.shrunk === true, bundle: p.bundle! };
      copies.set(key, [copy, ...list]);
      heads.set(key, n + 1);
      return [200, { n: n + 1 }];
    }
    if (b.op === 'delete') {
      if (list.length) heads.set(key, n + 1);
      copies.delete(key);
      return [200, { deleted: true, n: heads.get(key) ?? 0 }];
    }
    if (b.op === 'list') return [200, { n, copies: list.map(({ n, at, size, shrunk }) => ({ n, at, size, shrunk })) }];
    const c = list.find((x) => x.n === (p.n ?? n));
    if (!c && p.n !== undefined) return [404, { error: 'not-found' }];
    const head = c ? { n: c.n, at: c.at, size: c.size, deleted: false } : { n, at: null, size: 0, deleted: n > 0 };
    return [200, b.op === 'get' ? { ...head, bundle: c?.bundle ?? null } : head];
  };
  return { handle, heads, copies, of };
};

export const makeWorld = () => {
  const clock = { t: 1_900_000_000_000 };
  const server = pretendServer(() => clock.t);
  const net = {
    ops: [] as string[],
    bodies: [] as string[],
    before: null as ((op: string) => Promise<unknown> | unknown) | null,
  };
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    if (url !== `${ORIGIN}${BACKUP_PATH}`) throw new Error('wrong address');
    net.ops.push(String(body.op));
    net.bodies.push(String(init.body));
    await net.before?.(String(body.op));
    const [status, out] = await server.handle(body);
    return new Response(JSON.stringify(out), { status });
  };
  return { clock, server, net, fetch };
};
export type World = ReturnType<typeof makeWorld>;
