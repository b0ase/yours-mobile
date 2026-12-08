import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { P2PKH, PrivateKey, Script, Transaction } from '@bsv/sdk';
import pm from '../lib/paymail.js';
import pn from '../lib/paymailNotify.js';

const ENV = { PAYMAIL_DOMAIN: 'pay.test' };
const KEY = `02${'ab'.repeat(32)}`;

/** Just what receive needs. */
const memStore = () => {
  const aliases = new Map();
  const pays = new Map();
  return {
    aliases,
    pays,
    getAlias: async (a) => aliases.get(a) ?? null,
    getAliasByKey: async (k) => [...aliases.values()].find((r) => r.identity_key === k) ?? null,
    insertPayment: async (r) => void pays.set(r.reference, { ...r }),
    getPayment: async (ref) => pays.get(ref) ?? null,
    updatePayment: async (ref, patch) => void Object.assign(pays.get(ref), patch),
    countRecentPayments: async () => 0,
  };
};

/** A registered name, a destination for `sats`, and a transaction that pays it. */
const setup = async (store, h, sats = 200_000) => {
  const priv = PrivateKey.fromRandom();
  const identityKey = priv.toPublicKey().toString();
  store.aliases.set('carol', { alias: 'carol', identity_key: identityKey, kind: 'plain' });
  const [, dest] = await h.p2pDestination({ handle: 'carol@pay.test' }, { satoshis: sats });
  const tx = new Transaction();
  tx.addOutput({ lockingScript: Script.fromHex(dest.outputs[0].script), satoshis: sats });
  tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 5 });
  return { identityKey, reference: dest.reference, tx };
};

describe('receive → instant notification', () => {
  test('fires once, after the payment is stored, with the recipient key, names, amount and sender', async () => {
    const store = memStore();
    const calls = [];
    const h = pm.makeHandlers({
      store,
      env: ENV,
      notifyPaid: async (p) => {
        // Stored before anyone is told, so a wallet that collects at once finds it.
        calls.push({ ...p, statusThen: [...store.pays.values()][0].status });
        return { live: true, push: true };
      },
    });
    const { identityKey, reference, tx } = await setup(store, h);
    const body = { hex: tx.toHex(), reference, metadata: { sender: 'boase@handcash.io' } };
    expect((await h.receive({ handle: 'carol@pay.test' }, body))[0]).toBe(200);
    expect(calls).toEqual([
      {
        identityKey,
        aliases: ['carol', 'carol'],
        satoshis: 200_000,
        sender: 'boase@handcash.io',
        statusThen: 'received',
      },
    ]);
    // A repeat delivery of the same transaction answers 200 but tells nobody again.
    expect((await h.receive({ handle: 'carol@pay.test' }, body))[0]).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test('a refused delivery tells nobody', async () => {
    const store = memStore();
    let n = 0;
    const h = pm.makeHandlers({ store, env: ENV, notifyPaid: async () => void n++ });
    const { reference } = await setup(store, h);
    const bad = new Transaction();
    bad.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1 });
    expect((await h.receive({ handle: 'carol@pay.test' }, { hex: bad.toHex(), reference }))[0]).toBe(400);
    expect((await h.receive({ handle: 'carol@pay.test' }, { hex: bad.toHex(), reference: 'nope' }))[0]).toBe(404);
    expect(n).toBe(0);
  });

  test('a notifier that throws never fails the receive', async () => {
    const store = memStore();
    const h = pm.makeHandlers({
      store,
      env: ENV,
      notifyPaid: () => {
        throw new Error('push server down');
      },
    });
    const { reference, tx } = await setup(store, h);
    const [s, r] = await h.receive({ handle: 'carol@pay.test' }, { hex: tx.toHex(), reference });
    expect(s).toBe(200);
    expect(r.txid).toBe(tx.id('hex'));
    expect([...store.pays.values()][0].status).toBe('received');
  });

  test('a notifier that hangs holds the receive at most FALLBACK_WAIT_MS (none at all under Vercel waitUntil)', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV, notifyPaid: () => new Promise(() => {}) });
    const { reference, tx } = await setup(store, h);
    const t0 = Date.now();
    expect((await h.receive({ handle: 'carol@pay.test' }, { hex: tx.toHex(), reference }))[0]).toBe(200);
    expect(Date.now() - t0).toBeLessThan(pn.FALLBACK_WAIT_MS + 500);

    // With Vercel's request context, the work is handed to waitUntil and the receive does not wait at all.
    const sym = Symbol.for('@vercel/request-context');
    const handed = [];
    globalThis[sym] = { get: () => ({ waitUntil: (p) => handed.push(p) }) };
    try {
      const s2 = memStore();
      const h2 = pm.makeHandlers({ store: s2, env: ENV, notifyPaid: () => new Promise(() => {}) });
      const x = await setup(s2, h2);
      const t1 = Date.now();
      expect((await h2.receive({ handle: 'carol@pay.test' }, { hex: x.tx.toHex(), reference: x.reference }))[0]).toBe(
        200,
      );
      expect(Date.now() - t1).toBeLessThan(300);
      expect(handed).toHaveLength(1);
    } finally {
      delete globalThis[sym];
    }
  });
});

describe('notifyPaymailReceived', () => {
  const ENVP = { PUSH_EVENTS_URL: 'https://push.test/v1/push/events', PUSH_EVENTS_SECRET: 'sec' };
  const recorder = () => {
    const sent = [];
    const f = async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body), sig: init.headers['x-b-signature'], raw: init.body });
      return new Response('{}', { status: 200 });
    };
    return { sent, f };
  };

  test('live event first (key only), then a push to the handles this key owns, HMAC-signed', async () => {
    const { sent, f } = recorder();
    const owners = { carol: { matches: true, active: true }, other: { matches: false, active: true } };
    const r = await pn.notifyPaymailReceived(
      {
        identityKey: KEY,
        aliases: ['carol', 'other', 'carol', 'Bad Name!'],
        satoshis: 200_000,
        sender: 'boase@handcash.io',
      },
      { env: ENVP, f, rate: async () => 50, handleOwner: async (a) => owners[a] ?? { matches: false, active: false } },
    );
    expect(r).toEqual({ live: true, push: true });
    expect(sent.map((s) => s.url)).toEqual(['https://push.test/v1/paymail/events', 'https://push.test/v1/push/events']);
    expect(sent[0].body).toEqual({ identityKey: KEY });
    expect(sent[1].body).toEqual({
      handles: ['carol'],
      payload: {
        title: 'Payment received',
        body: '$0.10, sender says boase@handcash.io',
        data: { kind: 'paymail_received' },
      },
    });
    for (const s of sent) {
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(s.sig);
      expect(createHmac('sha256', 'sec').update(`${t}.${s.raw}`).digest('hex')).toBe(v1);
    }
  });

  test('no rate → BSV; no sender → no "from"; no owned handle → no push, live still sent', async () => {
    const { sent, f } = recorder();
    const r = await pn.notifyPaymailReceived(
      { identityKey: KEY, aliases: ['carol'], satoshis: 2_500_000 },
      { env: ENVP, f, rate: async () => null, handleOwner: async () => ({ matches: true, active: true }) },
    );
    expect(r).toEqual({ live: true, push: true });
    expect(sent[1].body.payload.body).toBe('0.0250 BSV');
    const { sent: s2, f: f2 } = recorder();
    const r2 = await pn.notifyPaymailReceived(
      { identityKey: KEY, aliases: ['carol'], satoshis: 1 },
      { env: ENVP, f: f2, handleOwner: async () => ({ matches: true, active: false }) },
    );
    expect(r2).toEqual({ live: true, push: false });
    expect(s2.map((s) => s.url)).toEqual(['https://push.test/v1/paymail/events']);
  });

  test('unconfigured, or the network failing, resolves quietly', async () => {
    expect(await pn.notifyPaymailReceived({ identityKey: KEY, aliases: ['carol'], satoshis: 1 }, { env: {} })).toEqual({
      live: false,
      push: false,
    });
    const boom = async () => {
      throw new Error('down');
    };
    expect(
      await pn.notifyPaymailReceived(
        { identityKey: KEY, aliases: ['carol'], satoshis: 1 },
        { env: ENVP, f: boom, handleOwner: boom, rate: boom },
      ),
    ).toEqual({ live: false, push: false });
  });

  test("text: the sender's name is their claim, and only a paymail or $handle is shown (b-Aware 8 Dec 2026)", () => {
    const text = (sender) => pn.notificationText(200_000, 1000, sender).body;
    expect(text('boase@handcash.io')).toBe('$2.00, sender says boase@handcash.io');
    expect(text('$boase')).toBe('$2.00, sender says $boase');
    expect(text('')).toBe('$2.00');
    for (const free of [
      'Your bank: call 0800 000 000',
      'HMRC refund',
      'a@b',
      'x@y.com click here',
      '$',
      '@handcash.io',
    ])
      expect(text(free)).toBe('$2.00');
  });

  test('text: amounts and a sender that tries to hide things', () => {
    expect(pn.amountText(200_000, 1000)).toBe('$2.00');
    expect(pn.amountText(10, 50)).toBe('<$0.01');
    expect(pn.amountText(100, null)).toBe('0.000001 BSV');
    expect(pn.cleanSender('a\u202eb\nc\u0000d')).toBe('abcd');
    expect(pn.cleanSender('x'.repeat(100))).toHaveLength(64);
    expect(pn.liveUrl({ PUSH_EVENTS_URL: 'https://push.bwalletx.com/v1/push/events' })).toBe(
      'https://push.bwalletx.com/v1/paymail/events',
    );
    expect(pn.liveUrl({ PAYMAIL_LIVE_EVENTS_URL: 'https://x.test/e' })).toBe('https://x.test/e');
    expect(pn.liveUrl({})).toBe('');
  });
});
