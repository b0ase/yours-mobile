import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { stubGlobals } from '../../testing/stubGlobals';

// A minimal page: window + document as event targets, a visibility we can flip.
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as 'visible' | 'hidden' });
stubGlobals({ window: new EventTarget(), document: doc });

const { collectPaymailNow } = await import('./accountName');
const {
  announcePaymailArrived,
  collectPaymailInBackground,
  isPaymailPush,
  onPaymailArrived,
  PAYMAIL_PUSH_KIND,
  setBackgroundPaymailCollector,
} = await import('./paymailArrive');
const { acquirePaymailLive, liveAuthHeader, LiveHttpError, LIVE_ACTION, OFF_RETRY_MS, PaymailLive } =
  await import('./paymailLive');
const { signRequest, signedMessage, SIGN_KEY_ID, SIGN_PROTOCOL } = await import('./signRequest');
type Deps = import('./paymailLive').PaymailLiveDeps;

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A stream the test feeds by hand. */
const pipe = () => {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  return {
    push(s: string) {
      queue.push(s);
      wake?.();
    },
    end() {
      closed = true;
      wake?.();
    },
    iter: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift()!;
          if (closed) return;
          await new Promise<void>((r) => (wake = r));
          wake = null;
        }
      },
    } as AsyncIterable<string>,
  };
};

const fakeDeps = (over: Partial<Deps> = {}) => {
  const timers: { fn: () => void; ms: number }[] = [];
  const opened: Record<string, string>[] = [];
  const streams: ReturnType<typeof pipe>[] = [];
  const deps: Deps = {
    enabled: async () => true,
    sign: async () => ({
      identityKey: '02'.padEnd(66, 'a'),
      timestamp: 1,
      fields: { nonce: 'ab'.repeat(16) },
      signature: 'cd'.repeat(36),
    }),
    open: async (_u, headers) => {
      opened.push(headers);
      const p = pipe();
      streams.push(p);
      return p.iter;
    },
    now: () => 1_000,
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      const i = timers.indexOf(t as never);
      if (i >= 0) timers.splice(i, 1);
    },
    random: () => 0.5,
    url: 'https://push.test/v1/paymail/live',
    ...over,
  };
  return { deps, timers, opened, streams };
};

describe('pushes and the "collect now" signal', () => {
  test('isPaymailPush reads native, Web Push and iOS-nested data', () => {
    expect(isPaymailPush({ kind: PAYMAIL_PUSH_KIND })).toBe(true);
    expect(isPaymailPush({ aps: {}, data: { kind: 'paymail_received' } })).toBe(true);
    expect(isPaymailPush({ data: JSON.stringify({ kind: 'paymail_received' }) })).toBe(true);
    expect(isPaymailPush({ kind: 'room_message' })).toBe(false);
    expect(isPaymailPush(null)).toBe(false);
  });

  test('announce reaches every listener until it unsubscribes', () => {
    let n = 0;
    const off = onPaymailArrived(() => n++);
    announcePaymailArrived();
    off();
    announcePaymailArrived();
    expect(n).toBe(1);
  });

  test("the service worker collects through background.ts's collector, and never throws", async () => {
    setBackgroundPaymailCollector(null);
    expect(await collectPaymailInBackground()).toBe(0);
    setBackgroundPaymailCollector(async () => 2);
    expect(await collectPaymailInBackground()).toBe(2);
    setBackgroundPaymailCollector(async () => {
      throw new Error('locked');
    });
    expect(await collectPaymailInBackground()).toBe(0);
    setBackgroundPaymailCollector(null);
  });
});

describe('the stream', () => {
  test("the Authorization header is the key's paymail-style signature over its nonce, fresh each time", async () => {
    const priv = PrivateKey.fromRandom();
    const w = new ProtoWallet(priv);
    const s = await signRequest(w, LIVE_ACTION, {});
    expect(s.fields.nonce).toMatch(/^[0-9a-f]{32}$/);
    const h = liveAuthHeader(s);
    expect(h).toMatch(/^Bwx [A-Za-z0-9_-]+$/);
    const back = JSON.parse(Buffer.from(h.slice(4), 'base64url').toString('utf8'));
    expect(back.identityKey).toBe(priv.toPublicKey().toString());
    // What bwalletx-push rebuilds and checks (src/paymail/live.ts liveAuth).
    const msg = signedMessage(LIVE_ACTION, {
      nonce: back.fields.nonce,
      identityKey: back.identityKey,
      timestamp: String(back.timestamp),
    });
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(msg, 'utf8'),
      signature: Utils.toArray(back.signature, 'hex'),
      protocolID: SIGN_PROTOCOL,
      keyID: SIGN_KEY_ID,
      counterparty: back.identityKey,
    });
    expect(valid).toBe(true);
    expect((await signRequest(w, LIVE_ACTION, {})).fields.nonce).not.toBe(s.fields.nonce);
  });

  test('ready collects once (catch-up), each paymail event collects again; heartbeats do nothing', async () => {
    const { deps, opened, streams } = fakeDeps();
    let n = 0;
    const live = new PaymailLive(deps, () => n++);
    live.start();
    await tick();
    expect(opened[0].Authorization).toMatch(/^Bwx /);
    streams[0].push('event: ready\ndata: {"type":"ready"}\n\n');
    await tick();
    expect(live.state).toBe('live');
    expect(n).toBe(1);
    streams[0].push(': hb\n\n');
    streams[0].push('event: paymail\ndata: {"type":"paymail","ts":"x"}\n\n');
    await tick();
    expect(n).toBe(2);
    live.stop();
    streams[0].push('event: paymail\ndata: {"type":"paymail"}\n\n');
    await tick();
    expect(n).toBe(2);
    expect(live.state).toBe('idle');
  });

  test('a closed stream reconnects after a backoff, signed afresh', async () => {
    const { deps, opened, streams, timers } = fakeDeps();
    const live = new PaymailLive(deps, () => undefined);
    live.start();
    await tick();
    streams[0].end();
    await tick();
    expect(live.state).toBe('backoff');
    const retry = timers.find((t) => t.ms >= 1_000 && t.ms <= 30_000)!;
    expect(retry).toBeDefined();
    retry.fn();
    await tick();
    expect(opened).toHaveLength(2);
    live.stop();
  });

  test('no route on the server yet (404), or no paymail: quiet for OFF_RETRY_MS', async () => {
    const a = fakeDeps({
      open: async () => {
        throw new LiveHttpError(404);
      },
    });
    const l1 = new PaymailLive(a.deps, () => undefined);
    l1.start();
    await tick();
    expect(l1.state).toBe('off');
    expect(a.timers.map((t) => t.ms)).toContain(OFF_RETRY_MS);
    l1.stop();

    let signed = 0;
    const b = fakeDeps({
      enabled: async () => false,
      sign: async () => {
        signed++;
        throw new Error('never');
      },
    });
    const l2 = new PaymailLive(b.deps, () => undefined);
    l2.start();
    await tick();
    expect(l2.state).toBe('off');
    expect(signed).toBe(0);
    l2.stop();
  });

  test('acquire: one stream per page, announced to listeners, closed while hidden, released with the last user', async () => {
    const { deps, opened, streams } = fakeDeps();
    let arrived = 0;
    const off = onPaymailArrived(() => arrived++);
    const w = new ProtoWallet(PrivateKey.fromRandom());
    const r1 = acquirePaymailLive('1Addr', w, async () => true, deps);
    const r2 = acquirePaymailLive('1Addr', w, async () => true, deps);
    await tick();
    expect(opened).toHaveLength(1);
    streams[0].push('event: paymail\ndata: {}\n\n');
    await tick();
    expect(arrived).toBe(1);

    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    streams[0].push('event: paymail\ndata: {}\n\n');
    await tick();
    expect(arrived).toBe(1);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(opened).toHaveLength(2);

    r1();
    r2();
    doc.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(opened).toHaveLength(2);
    off();
  });
});

describe('collectPaymailNow', () => {
  test('a "payment arrived" during a run gets one more run after it', async () => {
    const calls: string[] = [];
    let release: (() => void) | null = null;
    stubGlobals({
      fetch: async (url: string) => {
        calls.push(url);
        if (calls.length === 1) await new Promise<void>((r) => (release = r));
        return new Response(JSON.stringify({ senderIdentityKey: '02'.padEnd(66, 'b'), payments: [] }), { status: 200 });
      },
    });
    const ctx = { wallet: new ProtoWallet(PrivateKey.fromRandom()) } as never;
    const first = collectPaymailNow(ctx);
    // A poll while it runs joins it; the server's "arrived" asks for one more run.
    expect(collectPaymailNow(ctx)).toBe(first);
    void collectPaymailNow(ctx, { fresh: true });
    await tick();
    expect(calls).toHaveLength(1);
    release!();
    await first;
    for (let i = 0; i < 20 && calls.length < 2; i++) await tick();
    expect(calls).toHaveLength(2);
    expect(calls.every((u) => u.endsWith('/inbox') || u.includes('inbox'))).toBe(true);
  });
});
