/**
 * A payment the wallet signed and kept but hasn't got out yet is never called "Sent", wherever its transaction id ends up
 * (three-device test, 30 Dec 2026): agents and paired computers, a sweep back, a name gift, an indexer top-up, a tip.
 * The wallet's own words are shown, and an agent gets a status of its own: 'queued', never 'sent'. No network, no keys.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { QUEUED_MESSAGE } from '../../services/repeatGuard';
import { notePending } from '../../utils/notYetSent';
import { stubGlobals } from '../../testing/stubGlobals';

const mem = new Map<string, string>();
stubGlobals({
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
});

const { getAgentLog, ledgerSpentToday, markAgentAccount } = await import('./agentAccounts');
const { runAgentAction } = await import('./agentTrade');
const { sweepSummary } = await import('./sweepBack');
const { handleAgentCall, makeGrant } = await import('../pair/agentPairing');
const { giftedText, newGiftBatch, runGiftBatch } = await import('../names/opnsGift');
const { fundIndexing } = await import('../tokens/indexFund');
const { onSettled, payWithin } = await import('../payWait');
const { sendTip } = await import('../tip/send');
const { __setRegionStatusForTests } = await import('../region/region');

const ID = '1QueuedSpendAccount';
const RATE = 50;
const OUT = 'ab'.repeat(32);
const WAITS = 'cd'.repeat(32);
const TO = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
let txid = OUT;
const ctx = {
  wallet: {
    createAction: async () => ({ txid }),
    listActions: async () => ({ totalActions: 0, actions: [] }),
  },
} as unknown as OneSatContext;
const viaWallet = async (c: OneSatContext) => ({
  txid: ((await c.wallet.createAction({ description: 'x', outputs: [] } as never)) as { txid: string }).txid,
});
const io = {
  roomMarket: async () => ({
    listings: [
      {
        outpoint: `${'ef'.repeat(32)}_0`,
        priceSats: 100_000,
        perTokenSats: 10_000,
        amount: '10',
        label: '10 TEST',
        buyable: true,
      },
    ],
  }),
  roomMeta: async () => ({ title: '$TEST' }),
  assertOrdLockV2: async () => undefined,
  checkedPurchaseContext: async (c: OneSatContext) => c,
  purchaseOverlayFee: async () => 0,
  buy: viaWallet,
  send: viaWallet,
  spendingPaused: async () => false,
} as never;
const send = { kind: 'send', token: 'BSV', usd: 0.5, to: TO } as const;
const buy = { kind: 'buy', token: `${'12'.repeat(32)}_0`, usd: 1 } as const;

beforeEach(async () => {
  mem.clear();
  txid = OUT;
  markAgentAccount(ID, []);
  __setRegionStatusForTests('allowed');
  await notePending(async () => ({ txid: WAITS, pending: true, message: QUEUED_MESSAGE }))();
});
afterAll(() => __setRegionStatusForTests('checking'));

describe('agents', () => {
  test('a payment that went out: status "sent"', async () => {
    expect(await runAgentAction(ctx, ID, send, RATE, { io })).toEqual({
      ok: true,
      text: `Sent $0.50 to ${TO}`,
      txid: OUT,
      status: 'sent',
    });
  });

  for (const [what, action] of [
    ['send', send],
    ['buy', buy],
  ] as const)
    test(`a ${what} still waiting: status "queued", the wallet's own words, the log says so, and it counts`, async () => {
      txid = WAITS;
      const r = await runAgentAction(ctx, ID, action, RATE, { io });
      expect(r).toMatchObject({ ok: true, txid: WAITS, status: 'queued' });
      expect(r.text).toMatch(/^Queued: /);
      expect(r.text).toContain(QUEUED_MESSAGE);
      expect(r.text).not.toMatch(/\bSent\b|Bought/);
      const [line] = getAgentLog(ID).filter((e) => e.usd > 0);
      expect(line.detail).toMatch(/^Queued, not confirmed as sent/);
      expect(line.txid).toBe(WAITS);
      expect(ledgerSpentToday(ID)).toBeGreaterThan(0);
    });

  test('a paired computer gets the status too', async () => {
    const g = makeGrant(ID, 'trader', ['trade', 'send'], 7);
    const deps = { ctx, currentId: ID, bsvUsd: async () => RATE, spendingPaused: async () => false, tradeIo: io };
    const call = () => handleAgentCall(g, 'send', { to: TO, usd: 0.5 }, deps as never);
    expect(await call()).toMatchObject({ txid: OUT, status: 'sent' });
    txid = WAITS;
    expect(await call()).toMatchObject({ txid: WAITS, status: 'queued', text: expect.stringMatching(/^Queued: /) });
  });

  test('a sweep back says what moved and what is still waiting', () => {
    const none = { tokens: 0, nfts: 0, bsvTxid: null, errors: [] };
    expect(sweepSummary({ ...none, tokens: 2, bsvTxid: OUT })).toEqual({
      text: 'Moved 2 tokens, all BSV.',
      kind: 'success',
    });
    expect(sweepSummary(none).text).toBe('Moved nothing (empty).');
    const queued = { tokens: 0, nfts: 0, bsvTxid: WAITS, message: QUEUED_MESSAGE };
    expect(sweepSummary({ ...none, queued })).toEqual({ text: `Queued: all BSV. ${QUEUED_MESSAGE}`, kind: 'info' });
    expect(sweepSummary({ ...none, tokens: 1, queued, errors: ['NFTs: failed'] })).toEqual({
      text: `Moved 1 token. Queued: all BSV. ${QUEUED_MESSAGE} Problems: NFTs: failed`,
      kind: 'error',
    });
  });
});

describe('screens', () => {
  test('a name gift', async () => {
    expect(giftedText('alpha', 'Sam', OUT)).toBe('Sent. alpha now belongs to Sam.');
    expect(giftedText('alpha', 'Sam', WAITS)).toBe(`Queued: alpha to Sam. ${QUEUED_MESSAGE}`);
    let sends = 0;
    const deps = {
      cancel: async () => '',
      idAfterCancel: async () => undefined,
      send: async () => (sends++, WAITS),
      onUpdate: () => undefined,
    };
    const { items } = await runGiftBatch(deps, newGiftBatch([{ name: 'alpha', id: 'a', listedSats: null }]), TO);
    expect(items[0]).toMatchObject({ status: 'done', waiting: QUEUED_MESSAGE });
    await runGiftBatch(deps, items, TO); // "Try the rest again" never sends it twice
    expect(sends).toBe(1);
  });

  test('an indexer top-up, answered in time or late', async () => {
    const status = { feeAddress: TO, feePerOutput: 1000, isActive: true, balance: 0, minFunding: 0 };
    const token = `${'34'.repeat(32)}_0`;
    expect((await fundIndexing(ctx, token, 'TEST', { status, sats: 5000 }, false)).waiting).toBeUndefined();
    txid = WAITS;
    expect((await fundIndexing(ctx, token, 'TEST', { status, sats: 5000 }, false)).waiting).toBe(QUEUED_MESSAGE);
    // Late: the sheet is told by the event.
    const heard: unknown[] = [];
    const off = onSettled((s) => heard.push(s));
    const wallet = { listActions: async () => ({ actions: [] }) } as never;
    const start = () => new Promise<{ txid: string }>((r) => setTimeout(() => r({ txid: WAITS }), 30));
    await payWithin({ key: 'late', sats: 1, wallet, waitMs: 1, start }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 60));
    off();
    expect(heard).toEqual([{ key: 'late', outcome: 'sent', txid: WAITS, waiting: QUEUED_MESSAGE }]);
  });

  test('a tip', async () => {
    const tip = (t: string) =>
      sendTip(ctx, { kind: 'address', to: TO } as never, 100, 'Sam', '', undefined, {
        send: (async () => ({ txid: t })) as never,
      });
    expect((await tip(OUT)).pending).toBe(false);
    expect((await tip(WAITS)).pending).toBe(true);
  });
});
