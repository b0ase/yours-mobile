/**
 * A paired site's failed call comes back with the wallet's own code, its sentence and its BRC-326 class, not the
 * generic REJECTED / ERROR (docs/BRC-100.md). Same local setup as siteReads.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { PAIR_VERSION, Sealer, deriveSession, pairUrl, type PairMessage } from '../../pair/protocol';
import { stubGlobals } from '../../testing/stubGlobals';
import { REFUSAL_CODES } from '../../services/refusalCodes';

class FakeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWS[] = [];
  readyState = 1;
  sent: string[] = [];
  onmessage: ((ev: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWS.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  deliver(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const mem = new Map<string, string>();
stubGlobals({
  WebSocket: FakeWS,
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
  document: { visibilityState: 'visible', addEventListener: () => undefined },
  chrome: { storage: { local: { set: async () => undefined } } },
});

type Call = [string, string, string, unknown, boolean | undefined];
let siteCall: (c: Call) => unknown = () => ({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
const sessions = (await import('./sessions?siteErrors' as string)) as typeof import('./sessions');
sessions.setSiteCaller(async (...args) => {
  return siteCall(args as unknown as Call) as never;
});
afterAll(() => {
  for (const s of sessions.pairedSites()) sessions.forget(s.c, false);
  sessions.__resetPairingForTests();
});
sessions.setPairRevoker(async () => true);
sessions.setAgentPairDeps({ ctx: undefined, currentId: '1AccountAAAAAAAAAAAAAAAAAAAAAAAAAA', accountCount: 1 });

const HOST = 'https://scamcity.example';
const settle = () => new Promise<void>((r) => setTimeout(r, 25));
const until = async (cond: () => Promise<boolean> | boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!(await cond()) && Date.now() < end) await settle();
};

const pair = async (channel: string) => {
  const siteKey = PrivateKey.fromRandom();
  const pending = sessions.beginPairing(
    pairUrl({
      v: PAIR_VERSION,
      r: 'relay.bwallet.space',
      c: channel,
      k: siteKey.toPublicKey().toString(),
      o: HOST,
      e: Math.floor(Date.now() / 1000) + 120,
    }),
  );
  const ws = FakeWS.all.at(-1)!;
  ws.deliver({ t: 'relay', verifiedOrigin: HOST });
  (await pending).confirm();
  await settle();
  const hello = JSON.parse(ws.sent[0]) as { k: string };
  const { key } = await deriveSession(siteKey, hello.k, channel);
  return { site: new Sealer(key, 'site'), phone: new Sealer(key, 'site'), ws };
};

/** Sends one request and waits for its answer, read with a fresh reader each time. */
const request = async (p: Awaited<ReturnType<typeof pair>>, id: string, action: string) => {
  p.ws.deliver(await p.site.seal({ t: 'req', id, action, params: {} }));
  let res: PairMessage | undefined;
  await until(async () => {
    for (const raw of p.ws.sent) {
      const f = JSON.parse(raw);
      if (!('s' in f)) continue;
      const m = await p.phone.open(f);
      if (m && m.t === 'res' && m.id === id) res = m;
    }
    return !!res;
  });
  return res;
};

describe('a paired site gets the code of a failure', () => {
  test('each failure keeps its code, sentence and class', async () => {
    const p = await pair('SITEERRORSAAAAAAAAAAAA');
    let n = 0;
    const errorFor = async (action: string, answer: () => unknown) => {
      siteCall = answer;
      const res = (await request(p, `e${++n}`, action)) as { error?: Record<string, unknown> } | undefined;
      return res?.error;
    };
    const fail = (error: string, code?: string) => () => ({ success: false, error, code });

    expect(await errorFor('createAction', fail('Insufficient funds: need 5.', 'WERR_INSUFFICIENT_FUNDS'))).toEqual({
      code: 'WERR_INSUFFICIENT_FUNDS',
      message: 'Insufficient funds: need 5.',
      class: 'insufficient-funds',
      fault: 'none',
      retry: 'check-first',
    });
    expect(await errorFor('createAction', fail('Wallet is locked'))).toMatchObject({ code: 'LOCKED', class: 'locked' });
    expect(await errorFor('createAction', fail('boom'))).toMatchObject({
      message: 'boom',
      class: 'uncertain-delivery',
    });
    expect(await errorFor('createAction', fail('Permission denied.'))).toMatchObject({
      code: 'ERR_PERMISSION_DENIED',
      class: 'permission-denied',
    });
    for (const code of REFUSAL_CODES)
      expect(await errorFor('createAction', fail('refused', code))).toMatchObject({ code, message: 'refused' });
    // Thrown, with a field that must not travel.
    const thrown = Object.assign(new Error('Reserved originator'), { code: 'ERR_ORIGIN_NOT_ALLOWED', secret: 'x' });
    expect(
      await errorFor('createAction', () => {
        throw thrown;
      }),
    ).toEqual({
      code: 'ERR_ORIGIN_NOT_ALLOWED',
      message: 'Reserved originator',
      class: 'policy-blocked',
      fault: 'none',
      retry: 'unsafe',
    });
    // Not a BRC-100 call and no code: what it always was.
    expect(await errorFor('somethingElse', fail('no'))).toEqual({ code: 'REJECTED', message: 'no' });
  });
});
