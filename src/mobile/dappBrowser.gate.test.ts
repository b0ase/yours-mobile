/**
 * bChatX repro (29 Oct 2026): in the phone frame, connect → waitForAuthentication → getPublicKey → createSignature →
 * getPublicKey; one call never resolved ("Sealing…" forever). Every call through handleSiteCall must settle, and the
 * sign must pass the biometric gate first.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { reservedLabelRefusal } from '../services/reservedLabels';

const gateCalls: string[] = [];
let gateAnswer: 'ok' | 'deny' = 'ok';
const fakeGate = {
  check: async (_o: string, call: string) => {
    if (call !== 'createSignature' && call !== 'createAction') return null;
    gateCalls.push(call);
    if (gateAnswer === 'deny')
      throw Object.assign(new Error('Permission denied.'), { code: 'ERR_PERMISSION_DENIED', status: 403 });
    return 'biometric' as const;
  },
  lastVerification: () => ({
    verifiedBy: 'biometric' as const,
    at: '2026-10-29T00:00:00.000Z',
    call: 'createSignature' as const,
  }),
};

let handleSiteCall: typeof import('./dappBrowser').handleSiteCall;
const reached: string[] = [];
/** Every message handed to the wallet's router, as sent. */
const forwarded: { action: string; params?: unknown; originator?: string }[] = [];
const timedOut: string[] = [];
let committed = false;
beforeAll(async () => {
  const m = await import('./dappBrowser');
  handleSiteCall = m.handleSiteCall;
  m.__setSiteGateForTests(fakeGate, () => 50);
  m.setSiteTimeoutNotifier(async (o) => {
    timedOut.push(o);
    return { success: true, data: { cancelled: committed ? 0 : 1, committed } };
  });
  m.initDappBrowser(() => ({
    runtime: {
      sendMessage: (msg: { action: string; params?: unknown; originator?: string }) => {
        reached.push(msg.action);
        forwarded.push(msg);
        // The step that hung on the phone: createSignature never answers.
        if (msg.action === 'createSignature') return new Promise(() => undefined);
        // A payment approved and still broadcasting when the limit hits: answers a bit later.
        if (msg.action === 'createAction')
          return new Promise((r) => setTimeout(() => r({ success: true, data: { txid: 'ab' } }), 120));
        return Promise.resolve({ success: true, data: { publicKey: '02ab' } });
      },
    },
  }));
});

const ORIGIN = 'https://www.bchatx.com';
const URL_ = `${ORIGIN}/room/BCORPBOARD`;

describe('handleSiteCall settles every step', () => {
  test('the bChatX sign sequence resolves or rejects, never hangs', async () => {
    expect(await handleSiteCall(ORIGIN, URL_, 'waitForAuthentication', {})).toMatchObject({ success: true });
    expect(await handleSiteCall(ORIGIN, URL_, 'getPublicKey', { keyID: 'identity', forSelf: true })).toMatchObject({
      success: true,
    });
    const signed = await handleSiteCall(ORIGIN, URL_, 'createSignature', {
      keyID: 'identity',
      counterparty: 'self',
      hashToDirectlySign: new Array(32).fill(1),
    });
    expect(signed).toMatchObject({ success: false, code: 'ERR_WALLET_TIMEOUT' });
    expect(gateCalls).toEqual(['createSignature']);
    expect(await handleSiteCall(ORIGIN, URL_, 'getPublicKey', { keyID: 'identity', forSelf: true })).toMatchObject({
      success: true,
    });
  });

  test('cancelled Face ID: clean denial, the wallet is never asked to sign', async () => {
    gateAnswer = 'deny';
    reached.length = 0;
    const r = await handleSiteCall(ORIGIN, URL_, 'createSignature', { data: [1] });
    expect(r).toMatchObject({ success: false, code: 'ERR_PERMISSION_DENIED' });
    expect(reached).toEqual([]);
    gateAnswer = 'ok';
  });

  test('getLastVerification answers without the wallet', async () => {
    reached.length = 0;
    expect(await handleSiteCall(ORIGIN, URL_, 'getLastVerification', {})).toEqual({
      success: true,
      data: { verifiedBy: 'biometric', at: '2026-10-29T00:00:00.000Z', call: 'createSignature' },
    });
    expect(reached).toEqual([]);
  });

  test('a timed-out sign closes the site sheets and reports the timeout', async () => {
    timedOut.length = 0;
    const r = await handleSiteCall(ORIGIN, URL_, 'createSignature', { data: [1] });
    expect(r).toMatchObject({ code: 'ERR_WALLET_TIMEOUT' });
    expect(timedOut).toEqual(['www.bchatx.com']);
  });

  test('a payment whose sheet was closed reports the timeout (nothing can be approved late)', async () => {
    committed = false;
    expect(await handleSiteCall(ORIGIN, URL_, 'createAction', {})).toMatchObject({ code: 'ERR_WALLET_TIMEOUT' });
  });

  test('an already approved payment never reports a timeout: the real answer comes back', async () => {
    committed = true;
    expect(await handleSiteCall(ORIGIN, URL_, 'createAction', {})).toEqual({ success: true, data: { txid: 'ab' } });
    committed = false;
  });
});

// bMail review 15 Nov 2026 (N1): the wallet's own action labels. The phone's in-app browser, bApp frames and paired
// sites all come in through handleSiteCall; what it hands the router is what the router's reserved-label check sees.
describe('handleSiteCall and the reserved action labels', () => {
  test("a site's label call reaches the router under the site's own originator, labels untouched, and is refused there", async () => {
    const labels = [`bmail stamp ${'ab'.repeat(32)}.0`, `bmail paid ${'ab'.repeat(32)}.0 ${'cd'.repeat(20)}`];
    for (const call of ['internalizeAction', 'listActions']) {
      forwarded.length = 0;
      await handleSiteCall(ORIGIN, URL_, call, { labels });
      expect(forwarded.length).toBe(1);
      const msg = forwarded[0];
      expect(msg.action).toBe(call);
      expect(msg.originator).toBe('www.bchatx.com');
      expect((msg.params as { labels: string[] }).labels).toEqual(labels);
      // background.ts refuses this message before any wallet or sheet (reservedLabels.test.ts checks the wiring).
      expect(reservedLabelRefusal(msg.action, msg.params)).toContain('reserved');
    }
  });
});

describe('private offers from bChatX (window.CWI.swap; bWalletX, owner 5 Dec 2026)', () => {
  test('offer and accept pass Face ID first (sign / pay), then reach the wallet under bChatX', async () => {
    gateAnswer = 'ok';
    gateCalls.length = 0;
    forwarded.length = 0;
    const terms = {
      ref: 'deal-1',
      docHash: 'ab'.repeat(32),
      tokenId: 'cd'.repeat(32) + '_0',
      amount: '1',
      priceSats: 1,
    };
    expect(await handleSiteCall(ORIGIN, URL_, 'bwxSwapOffer', { terms })).toMatchObject({ success: true });
    expect(await handleSiteCall(ORIGIN, URL_, 'bwxSwapAccept', { terms, offer: {} })).toMatchObject({ success: true });
    expect(await handleSiteCall(ORIGIN, URL_, 'bwxSwapRelease', { ref: 'deal-1' })).toMatchObject({ success: true });
    expect(gateCalls).toEqual(['createSignature', 'createAction']);
    expect(forwarded.map((m) => m.action)).toEqual(['bwxSwapOffer', 'bwxSwapAccept', 'bwxSwapRelease']);
    expect(forwarded[0]).toMatchObject({ params: { terms }, originator: 'www.bchatx.com' });
  });
  test('cancelled Face ID: the wallet is never asked', async () => {
    gateAnswer = 'deny';
    forwarded.length = 0;
    const r = await handleSiteCall(ORIGIN, URL_, 'bwxSwapAccept', {});
    expect(r).toMatchObject({ success: false, code: 'ERR_PERMISSION_DENIED' });
    expect(forwarded).toEqual([]);
    gateAnswer = 'ok';
  });
  test('any other site is refused before Face ID and before the wallet', async () => {
    gateCalls.length = 0;
    forwarded.length = 0;
    for (const o of ['https://bchatx.com.evil.example', 'https://example.com', 'https://preview.bchatx.com']) {
      const r = await handleSiteCall(o, `${o}/`, 'bwxSwapAccept', {});
      expect(r).toMatchObject({ success: false, code: 'ORIGIN' });
    }
    expect(gateCalls).toEqual([]);
    expect(forwarded).toEqual([]);
  });
});
