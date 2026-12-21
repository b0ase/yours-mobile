/**
 * Scam City (5 Dec 2026): a connected site reads the player's balance and collectibles through every bridge an outside
 * site reaches the wallet by. Both calls are read-only and sit behind their own per-site grant, which the background
 * checks (balanceSummary.test.ts, collectiblesSummary.test.ts). What the bridges must do is route them unchanged,
 * under the originator derived from the verified origin, and carry back only the answer:
 *  - the phone's in-app browser and bApp frames: handleSiteCall (dappBrowser.ts), frames via frameBridge.ts;
 *  - a paired site (the web edition, a desktop browser paired to the phone): handleSiteCall under the paired key;
 *  - the extension: content.ts forwards, cwi.ts / brand/cwi.ts expose the calls.
 * Desktop (Tauri) has no site bridge: it opens links in the system browser.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { BALANCE_SUMMARY_ACTION } from '../services/balanceSummary';
import { COLLECTIBLES_SUMMARY_ACTION } from '../services/collectiblesRead';
import { PROVE_COLLECTIBLE_ACTION } from '../services/collectibleProofAction';
import { pairedOrigin } from '../services/originKey';
import { parseXdmRequest, toXdmResponse } from './bappFrame/frameBridge';
import { attachCollectiblesSummary } from '../collectiblesSummaryPage';
import { attachBalanceSummary } from '../balanceSummaryPage';
import { attachProveCollectible } from '../collectibleProofPage';

const ORIGIN = 'https://www.scammerscartel.com';
const PAGE = `${ORIGIN}/city`;
const BALANCE = { sats: 1234, tokens: [{ id: 'x', sym: 'SCAM', dec: 0, amountRaw: '10' }] };
const COLLECTIBLES = {
  items: [
    {
      origin: `${'ab'.repeat(32)}_0`,
      name: 'Raccoon',
      image: `https://ordfs.network/${'ab'.repeat(32)}_0`,
      collection: null,
    },
  ],
  more: false,
};

/** proveCollectible (services/collectibleProof.ts) travels the same way, with its two arguments. */
const PROOF = { outpoint: `${'ab'.repeat(32)}_0`, site: 'www.scammerscartel.com', publicKey: '02', signature: '30' };

type Msg = { action: string; params?: unknown; originator?: string };
const forwarded: Msg[] = [];
let answer: (m: Msg) => unknown = () => ({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
let handleSiteCall: typeof import('./dappBrowser').handleSiteCall;
beforeAll(async () => {
  // A private copy: the other dappBrowser tests init their own router.
  const m = (await import('./dappBrowser?siteReadBridges' as string)) as typeof import('./dappBrowser');
  handleSiteCall = m.handleSiteCall;
  m.initDappBrowser(() => ({
    runtime: {
      sendMessage: (msg: Msg) => {
        forwarded.push(msg);
        return Promise.resolve(answer(msg));
      },
    },
  }));
});

describe('the phone in-app browser and bApp frames route both read-only calls', () => {
  for (const [call, data] of [
    [BALANCE_SUMMARY_ACTION, BALANCE],
    [COLLECTIBLES_SUMMARY_ACTION, COLLECTIBLES],
    [PROVE_COLLECTIBLE_ACTION, PROOF],
  ] as const) {
    test(`${call}: reaches the router as the site's own originator, params empty, answer passed back as is`, async () => {
      forwarded.length = 0;
      answer = () => ({ success: true, data });
      // A page cannot name another originator: only the verified origin counts.
      const r = await handleSiteCall(ORIGIN, PAGE, call, { originator: 'bwallet.admin', basket: '1sat' });
      expect(r).toEqual({ success: true, data });
      expect(forwarded.length).toBe(1);
      expect(forwarded[0].action).toBe(call);
      expect(forwarded[0].originator).toBe('www.scammerscartel.com');
    });
    test(`${call}: no grant → the refusal comes back with its code`, async () => {
      answer = () => ({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
      expect(await handleSiteCall(ORIGIN, PAGE, call, {})).toEqual({
        success: false,
        error: 'Declined',
        code: 'ERR_PERMISSION_DENIED',
      });
    });
    test(`${call}: a paired site goes through under its paired key, never the site's own grants`, async () => {
      forwarded.length = 0;
      answer = () => ({ success: true, data });
      const as = pairedOrigin(ORIGIN, 'SCAMCITYAAAAAAAAAAAAAA');
      expect(await handleSiteCall(as, as + '/', call, {}, true)).toEqual({ success: true, data });
      expect(forwarded[0].originator).toBe(new URL(as).host);
      expect(forwarded[0].originator).not.toBe('www.scammerscartel.com');
      // …and a page cannot claim the paired key by itself.
      await expect(handleSiteCall(as, as + '/', call, {})).rejects.toThrow('Reserved originator');
    });
  }
  test('a name that is neither is still refused before the wallet', async () => {
    forwarded.length = 0;
    await expect(handleSiteCall(ORIGIN, PAGE, 'bwxCollectiblesDetail', {})).rejects.toThrow('Unsupported request');
    expect(forwarded).toEqual([]);
  });
  test('bApp frames: the XDM call is accepted, and only the answer goes back to the frame', () => {
    for (const call of [BALANCE_SUMMARY_ACTION, COLLECTIBLES_SUMMARY_ACTION, PROVE_COLLECTIBLE_ACTION])
      expect(parseXdmRequest({ type: 'CWI', isInvocation: true, id: '7', call, args: {} })).toEqual({
        id: '7',
        call,
        args: {},
      });
    expect(toXdmResponse('7', { success: true, data: COLLECTIBLES, extra: 'never' })).toEqual({
      type: 'CWI',
      isInvocation: false,
      id: '7',
      status: 'success',
      result: COLLECTIBLES,
    });
    expect(toXdmResponse('8', { success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' })).toMatchObject({
      status: 'error',
      code: 'ERR_PERMISSION_DENIED',
    });
  });
});

describe('the injected providers expose both calls', () => {
  test('the page API calls the transport with the action and no arguments', async () => {
    const sent: [string, unknown][] = [];
    const target: Record<string, unknown> = {};
    const transport = async (action: string, params: unknown) => {
      sent.push([action, params]);
      return 'ok';
    };
    attachBalanceSummary(target, transport as never);
    attachCollectiblesSummary(target, transport as never);
    await (target.getBalanceSummary as () => Promise<unknown>)();
    await (target.getCollectiblesSummary as () => Promise<unknown>)();
    attachProveCollectible(target, transport as never);
    // Only the two known arguments travel.
    const prove = target.proveCollectible as (a?: unknown) => Promise<unknown>;
    await prove({ outpoint: 'o', challenge: 'c', site: 'other.example' });
    expect(sent).toEqual([
      [BALANCE_SUMMARY_ACTION, {}],
      [COLLECTIBLES_SUMMARY_ACTION, {}],
      [PROVE_COLLECTIBLE_ACTION, { outpoint: 'o', challenge: 'c' }],
    ]);
  });
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('the extension: both page builds attach it, the content script forwards it', () => {
    for (const p of ['../cwi.ts', '../brand/cwi.ts']) {
      expect(src(p)).toContain('attachCollectiblesSummary(CWI as unknown as Record<string, unknown>, transport);');
      expect(src(p)).toContain('attachProveCollectible(CWI as unknown as Record<string, unknown>, transport);');
    }
    expect(src('../content.ts')).toContain('isCollectiblesSummaryAction(type)');
    expect(src('../content.ts')).toContain('isProveCollectibleAction(type)');
  });
  test("the phone's injected provider forwards it", () => {
    expect(src('./dapp/provider.ts')).toContain('isCollectiblesSummaryAction(type) ||');
    expect(src('./dapp/provider.ts')).toContain('isProveCollectibleAction(type) ||');
  });
});
