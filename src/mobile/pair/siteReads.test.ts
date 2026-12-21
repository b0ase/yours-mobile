/**
 * Scam City (5 Dec 2026): a site paired to the phone (the web edition, or a desktop browser) can ask for the balance
 * and collectibles summaries. They go through the approval path under this pairing's own key (never the site's own
 * grants), the answer comes back as `result`, and a site without the grant gets the standard refusal. Same local
 * setup as wakeResume.test.ts: fake WebSocket, throwaway keys, a private copy of sessions.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { PAIR_VERSION, Sealer, deriveSession, pairUrl, type PairMessage } from '../../pair/protocol';
import { stubGlobals } from '../../testing/stubGlobals';
import { BALANCE_SUMMARY_ACTION } from '../../services/balanceSummary';
import { COLLECTIBLES_SUMMARY_ACTION } from '../../services/collectiblesRead';
import { pairedOrigin } from '../../services/originKey';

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
const calls: Call[] = [];
let siteCall: (c: Call) => unknown = () => ({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
const sessions = (await import('./sessions?siteReads' as string)) as typeof import('./sessions');
sessions.setSiteCaller(async (...args) => {
  calls.push(args as unknown as Call);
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

const CHANNEL = 'SCAMREADAAAAAAAAAAAAAA';
const items = { items: [{ origin: `${'ab'.repeat(32)}_0`, name: null, image: '', collection: null }], more: false };

describe('a paired site reads the summaries', () => {
  test('both calls reach the approval path under the paired key, and come back as result', async () => {
    const p = await pair(CHANNEL);
    const as = pairedOrigin(HOST, CHANNEL);
    siteCall = ([, , action]) =>
      action === COLLECTIBLES_SUMMARY_ACTION
        ? { success: true, data: items }
        : { success: true, data: { sats: 5, tokens: [] } };
    expect(await request(p, 'b1', BALANCE_SUMMARY_ACTION)).toEqual({
      t: 'res',
      id: 'b1',
      result: { sats: 5, tokens: [] },
    });
    expect(await request(p, 'c1', COLLECTIBLES_SUMMARY_ACTION)).toEqual({ t: 'res', id: 'c1', result: items });
    // The paired key, never the site's own origin; the paired flag set, so only a pairing can use that key.
    expect(calls.map((c) => [c[0], c[1], c[2], c[4]])).toEqual([
      [as, as + '/', BALANCE_SUMMARY_ACTION, true],
      [as, as + '/', COLLECTIBLES_SUMMARY_ACTION, true],
    ]);
    expect(new URL(as).hostname).not.toBe(new URL(HOST).hostname);
    // No grant: the standard refusal, not the generic REJECTED.
    siteCall = () => ({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
    for (const [id, action] of [
      ['b2', BALANCE_SUMMARY_ACTION],
      ['c2', COLLECTIBLES_SUMMARY_ACTION],
    ])
      expect(await request(p, id, action)).toEqual({
        t: 'res',
        id,
        error: {
          code: 'ERR_PERMISSION_DENIED',
          message: 'Permission denied.',
          class: 'permission-denied',
          fault: 'user',
          retry: 'unsafe',
        },
      });
  });
});
