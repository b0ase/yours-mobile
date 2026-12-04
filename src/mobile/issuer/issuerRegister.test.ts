// Registering a published issuer binding with bit-sign (#825): fire and forget, queued on failure, retried on open.
import { describe, expect, test } from 'bun:test';
import {
  flushIssuerRegistrations,
  readQueue,
  registerBinding,
  REGISTER_MAX_TRIES,
  REGISTER_QUEUE_KEY,
} from './issuerRegister';
import { REGISTRY } from './issuerVerify';

const TOKEN = `${'ab'.repeat(32)}_0`;
const TXID = 'cd'.repeat(32);

const kv = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const fetchWith = (statuses: (number | 'throw')[]) => {
  const calls: { url: string; body: unknown }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    const s = statuses.shift() ?? 200;
    if (s === 'throw') throw new Error('offline');
    return new Response('{}', { status: s });
  }) as unknown as typeof fetch;
  return { f, calls };
};

describe('issuer binding registration', () => {
  test('posts {tokenId, bindingTxid} to the registry and queues nothing on success', async () => {
    const s = kv();
    const { f, calls } = fetchWith([200]);
    await registerBinding(TOKEN, TXID, f, s);
    expect(calls).toEqual([{ url: `${REGISTRY}/register`, body: { tokenId: TOKEN, bindingTxid: TXID } }]);
    expect(readQueue(s)).toEqual([]);
  });

  test('offline or 404 (not on chain yet): queued, then sent on the next app open', async () => {
    for (const first of ['throw', 404, 503] as const) {
      const s = kv();
      await registerBinding(TOKEN, TXID, fetchWith([first]).f, s);
      expect(readQueue(s)).toEqual([{ tokenId: TOKEN, bindingTxid: TXID, tries: 1 }]);
      const later = fetchWith([200]);
      await flushIssuerRegistrations(later.f, s);
      expect(later.calls.length).toBe(1);
      expect(readQueue(s)).toEqual([]);
    }
  });

  test('a refusal that will never change (422 not a binding of it) is dropped, not retried', async () => {
    const s = kv();
    await registerBinding(TOKEN, TXID, fetchWith([422]).f, s);
    expect(readQueue(s)).toEqual([]);
  });

  test('never throws, even when storage is broken', async () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    await expect(registerBinding(TOKEN, TXID, fetchWith(['throw']).f, broken)).resolves.toBeUndefined();
    await expect(flushIssuerRegistrations(fetchWith(['throw']).f, broken)).resolves.toBeUndefined();
  });

  test('gives up after the try limit', async () => {
    const s = kv();
    s.setItem(
      REGISTER_QUEUE_KEY,
      JSON.stringify([{ tokenId: TOKEN, bindingTxid: TXID, tries: REGISTER_MAX_TRIES - 1 }]),
    );
    await flushIssuerRegistrations(fetchWith(['throw']).f, s);
    expect(readQueue(s)).toEqual([]);
  });

  test('a bad txid is never posted', async () => {
    const s = kv();
    const { f, calls } = fetchWith([200]);
    await registerBinding(TOKEN, 'nope', f, s);
    expect(calls.length).toBe(0);
  });
});
