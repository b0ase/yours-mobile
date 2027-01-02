/**
 * b-Aware 876, 878/881 and 880 (triage 9 Dec 2026), for b agent spends:
 *   876: a spend is booked against the caps before it is signed, so a throw after broadcast (or a crash) still counts;
 *   878: the indexer's per-output fee is refused above the cap and counted in the agent's budget and caps;
 *   880: a strategy's sendTo paymail is paid at the wallet key it was first paid at, never silently a new one.
 * Local only: in-memory storage, stub market / wallet / paymail lookup, no network.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { stubGlobals } from '../../testing/stubGlobals';

const mem = new Map<string, string>();
stubGlobals({
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
});

const {
  getAgentLog,
  markAgentAccount,
  setAgentDailyCap,
  setAllAgentsStopped,
  checkAgentSpend,
  ledgerSpentToday,
  resetStrategyLedger,
  setAgentStopped,
} = await import('./agentAccounts');
const { runAgentAction } = await import('./agentTrade');
type AgentTradeIo = import('./agentTrade').AgentTradeIo;
const { exampleStrategy, loadStrategy, pinSendTo, sendToPin, unloadStrategy, SEND_TO_KEY_CHANGED, SEND_TO_NO_KEY } =
  await import('./strategy');
const { overlayFeeOf } = await import('../p2p/checkedPurchase');
const { swapOverlayFee } = await import('../p2p/swap/swapActions');
const { MAX_OVERLAY_FEE_PER_OUTPUT, OVERLAY_FEE_ADDRESS_REFUSAL, OVERLAY_FEE_REFUSAL } =
  await import('../wallet/send/tokenFee');
const { deriveFeeAddress } = await import('../tokens/indexFund');
const { __setRegionStatusForTests } = await import('../region/region');

beforeEach(() => __setRegionStatusForTests('allowed'));
afterAll(() => __setRegionStatusForTests('checking'));

const ID = '1AgentFeeCapsAccount';
const RATE = 50; // USD per BSV: 1e8 sats = $50
const TOKEN = `${'ab'.repeat(32)}_0`;
const TXID = 'ef'.repeat(32);
const PAYMAIL = 'shop@example.com';
const KEY_A = `02${'11'.repeat(32)}`;
const KEY_B = `03${'22'.repeat(32)}`;
const LISTING = {
  outpoint: `${'cd'.repeat(32)}_0`,
  priceSats: 100_000, // $0.05
  perTokenSats: 10_000,
  amount: '10',
  label: '10 TEST',
  origin: null,
  seller: '',
  buyable: true,
};

/** How many times the account's wallet was asked to create (sign) a transaction. */
let created = 0;
const ctx = {
  wallet: {
    createAction: async () => {
      created++;
      return { txid: TXID };
    },
    getPublicKey: async () => ({ publicKey: KEY_A }),
  },
} as unknown as OneSatContext;

/** Like upstream sendBsv / buyBsv21: some awaits, then createAction; errors come back as { error }. */
const viaWallet = async (c: OneSatContext): Promise<{ txid?: string; error?: string }> => {
  try {
    const r = (await c.wallet.createAction({ description: 'x', outputs: [] } as never)) as { txid?: string };
    return { txid: r.txid };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

const io = (over: Partial<AgentTradeIo> = {}): Partial<AgentTradeIo> => ({
  roomMarket: (async () => ({ listings: [LISTING] })) as never,
  roomMeta: (async () => ({ title: '$TEST' })) as never,
  assertOrdLockV2: async () => undefined,
  checkedPurchaseContext: (async (c: OneSatContext) => c) as never,
  purchaseOverlayFee: async () => 0,
  payeeKey: async () => KEY_A,
  buy: viaWallet as never,
  send: viaWallet as never,
  spendingPaused: async () => false,
  ...over,
});

const send = (usd: number, to = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT') =>
  ({ kind: 'send', token: 'BSV', usd, to }) as const;
const spends = () => getAgentLog(ID).filter((e) => e.usd > 0);

beforeEach(() => {
  mem.clear();
  created = 0;
  markAgentAccount(ID, []);
});

describe('b-Aware 876: agent spends are booked before signing', () => {
  test('control: a send that went out is one line with its txid, booked once', async () => {
    const r = await runAgentAction(ctx, ID, send(0.5), RATE, { io: io() });
    expect(r).toMatchObject({ ok: true, txid: TXID });
    expect(spends()).toEqual([expect.objectContaining({ action: 'send', usd: 0.5, txid: TXID })]);
    expect(ledgerSpentToday(ID)).toBe(0.5);
  });

  for (const [what, full] of [
    ['throws', () => new Error('quota')],
    ['drops it in silence', () => null],
  ] as const)
    for (const key of ['bwallet.agentSpend', 'bwallet.agentLog', 'bwallet.strategySpend'])
      test(`a spend that can’t be counted isn’t sent (${key}, storage ${what})`, async () => {
        resetStrategyLedger(ID, 0);
        const store = globalThis.localStorage;
        const set = store.setItem;
        const before = getAgentLog(ID).length;
        store.setItem = (k, v) => {
          if (!k.startsWith(key)) return set(k, v);
          const e = full();
          if (e) throw e;
        };
        let r;
        try {
          r = await runAgentAction(ctx, ID, send(0.5), RATE, { io: io() });
        } finally {
          store.setItem = set;
        }
        expect(r.ok).toBe(false);
        expect(r.text).toContain('storage is full');
        expect(created).toBe(0);
        expect(getAgentLog(ID)).toHaveLength(before);
        expect(ledgerSpentToday(ID)).toBe(0);
      });

  test('Stop all holds even when it can’t be saved', () => {
    const store = globalThis.localStorage;
    const set = store.setItem;
    store.setItem = () => {
      throw new Error('quota');
    };
    try {
      setAllAgentsStopped(true);
    } finally {
      store.setItem = set;
    }
    expect(checkAgentSpend(ID, 0.5).ok).toBe(false);
    setAllAgentsStopped(false);
    expect(checkAgentSpend(ID, 0.5).ok).toBe(true);
  });

  test('while the send is in flight, its dollars already count against the caps', async () => {
    let during: { ledger: number; pending: number } | undefined;
    const r = await runAgentAction(ctx, ID, send(0.5), RATE, {
      io: io({
        send: (async (c: OneSatContext) => {
          during = { ledger: ledgerSpentToday(ID), pending: spends().filter((e) => e.action === 'pending').length };
          return viaWallet(c);
        }) as never,
      }),
    });
    expect(r.ok).toBe(true);
    // A crash at this point would leave the pending line: it already counts (before the fix: nothing was logged yet).
    expect(during).toEqual({ ledger: 0.5, pending: 1 });
    expect(ledgerSpentToday(ID)).toBe(0.5);
  });

  test('a throw after the wallet signed keeps the booking (outcome unknown) and the cap then refuses', async () => {
    setAgentDailyCap(ID, 0.75);
    expect(checkAgentSpend(ID, 0.5).ok).toBe(true);
    const throwsAfterBroadcast = async (c: OneSatContext) => {
      await c.wallet.createAction({ description: 'x', outputs: [] } as never);
      throw new Error('crashed after broadcast');
    };
    await expect(
      runAgentAction(ctx, ID, send(0.5), RATE, { io: io({ send: throwsAfterBroadcast as never }) }),
    ).rejects.toThrow('crashed after broadcast');
    expect(created).toBe(1);
    expect(spends()).toEqual([expect.objectContaining({ action: 'send', usd: 0.5 })]);
    expect(spends()[0].detail).toMatch(/outcome unknown/);
    expect(ledgerSpentToday(ID)).toBe(0.5);
    // Before the fix this second send passed: the first one was never logged.
    expect(checkAgentSpend(ID, 0.5).ok).toBe(false);
    const again = await runAgentAction(ctx, ID, send(0.5), RATE, { io: io() });
    expect(again.ok).toBe(false);
    expect(created).toBe(1);
  });

  test('a failure before the wallet was asked to sign releases the booking', async () => {
    const r = await runAgentAction(ctx, ID, send(0.5), RATE, {
      io: io({ send: (async () => ({ error: 'paymail host down' })) as never }),
    });
    expect(r).toEqual({ ok: false, text: 'Send failed: paymail host down' });
    expect(spends()).toEqual([]);
    expect(ledgerSpentToday(ID)).toBe(0);
  });

  test('a throw before the wallet was asked to sign releases the booking and is passed on', async () => {
    await expect(
      runAgentAction(ctx, ID, send(0.5), RATE, {
        io: io({
          send: (async () => {
            throw new Error('bad input');
          }) as never,
        }),
      }),
    ).rejects.toThrow('bad input');
    expect(spends()).toEqual([]);
    expect(ledgerSpentToday(ID)).toBe(0);
  });

  test('not enough funds in the wallet releases the booking', async () => {
    const broke = {
      wallet: {
        ...ctx.wallet,
        createAction: async () => {
          throw Object.assign(new Error('x'), { code: 'WERR_INSUFFICIENT_FUNDS' });
        },
      },
    } as unknown as OneSatContext;
    const r = await runAgentAction(broke, ID, send(0.5), RATE, { io: io() });
    expect(r.ok).toBe(false);
    expect(spends()).toEqual([]);
    expect(ledgerSpentToday(ID)).toBe(0);
  });

  test('a failure that only says so in words keeps the booking', async () => {
    const saysSo = {
      wallet: {
        ...ctx.wallet,
        createAction: async () => {
          throw new Error('Insufficient funds. Nothing was sent.');
        },
      },
    } as unknown as OneSatContext;
    await runAgentAction(saysSo, ID, send(0.5), RATE, { io: io() });
    expect(ledgerSpentToday(ID)).toBe(0.5);
  });

  test('Stop pressed while the send runs: refused at the last look, booking released, nothing signed', async () => {
    const r = await runAgentAction(ctx, ID, send(0.5), RATE, {
      io: io({
        send: (async (c: OneSatContext) => {
          setAgentStopped(ID, true);
          return viaWallet(c);
        }) as never,
      }),
    });
    expect(r).toEqual({ ok: false, text: 'Refused: This agent account is stopped' });
    expect(created).toBe(0);
    expect(spends()).toEqual([]);
    expect(ledgerSpentToday(ID)).toBe(0);
  });

  test('a buy is booked and settled the same way', async () => {
    const r = await runAgentAction(ctx, ID, { kind: 'buy', token: TOKEN, usd: 1 }, RATE, { io: io() });
    expect(r).toMatchObject({ ok: true, txid: TXID });
    expect(spends()).toEqual([expect.objectContaining({ action: 'buy', txid: TXID, detail: 'Bought 10 TEST' })]);
    expect(spends()[0].usd).toBeCloseTo(0.05, 9);
  });
});

describe('b-Aware 878/881: the indexer fee is capped and counted', () => {
  test('overlayFeeOf: a normal fee passes (control); above the cap or not whole is refused', () => {
    expect(overlayFeeOf({ status: { fee_per_output: 1000 } })).toBe(1000);
    expect(overlayFeeOf({ status: { fee_per_output: MAX_OVERLAY_FEE_PER_OUTPUT } })).toBe(MAX_OVERLAY_FEE_PER_OUTPUT);
    expect(overlayFeeOf(null)).toBe(0);
    expect(overlayFeeOf({ status: { fee_per_output: 0 } })).toBe(0);
    expect(() => overlayFeeOf({ status: { fee_per_output: MAX_OVERLAY_FEE_PER_OUTPUT + 1 } })).toThrow(
      OVERLAY_FEE_REFUSAL,
    );
    expect(() => overlayFeeOf({ status: { fee_per_output: 1.5 } })).toThrow(OVERLAY_FEE_REFUSAL);
  });

  test('swapOverlayFee: the token’s own address and a capped fee per output, or refused', () => {
    const own = deriveFeeAddress(TOKEN)!;
    expect(swapOverlayFee(TOKEN, { status: { fee_address: own, fee_per_output: 1000 } }, 2)).toEqual({
      address: own,
      sats: 2000,
    });
    expect(swapOverlayFee(TOKEN, { status: {} }, 1)).toEqual({ address: null, sats: 0 });
    expect(() =>
      swapOverlayFee(TOKEN, { status: { fee_address: own, fee_per_output: MAX_OVERLAY_FEE_PER_OUTPUT + 1 } }, 1),
    ).toThrow(OVERLAY_FEE_REFUSAL);
    expect(() =>
      swapOverlayFee(TOKEN, { status: { fee_address: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', fee_per_output: 1 } }, 1),
    ).toThrow(OVERLAY_FEE_ADDRESS_REFUSAL);
  });

  test('an agent buy counts the fee in its dollars and lets the wallet pay no more than that', async () => {
    let shownFee: number | undefined;
    const r = await runAgentAction(ctx, ID, { kind: 'buy', token: TOKEN, usd: 1 }, RATE, {
      io: io({
        purchaseOverlayFee: async () => 10_000, // $0.005
        checkedPurchaseContext: (async (c: OneSatContext, shown: { maxOverlayFee?: number }) => {
          shownFee = shown.maxOverlayFee;
          return c;
        }) as never,
      }),
    });
    expect(r.ok).toBe(true);
    expect(shownFee).toBe(10_000);
    // Before the fix only the price ($0.05) was booked.
    expect(spends()[0].usd).toBeCloseTo(0.055, 9);
  });

  test('the fee comes out of the agent’s budget: a listing that only fits without it is not bought', async () => {
    const r = await runAgentAction(ctx, ID, { kind: 'buy', token: TOKEN, usd: 0.05 }, RATE, {
      io: io({ purchaseOverlayFee: async () => 10_000 }),
    });
    expect(r.ok).toBe(false);
    expect(created).toBe(0);
    expect(spends()).toEqual([]);
  });

  test('an indexer fee above the cap refuses the agent buy before anything is booked or signed', async () => {
    const r = await runAgentAction(ctx, ID, { kind: 'buy', token: TOKEN, usd: 1 }, RATE, {
      io: io({
        purchaseOverlayFee: async () => {
          throw new Error(OVERLAY_FEE_REFUSAL);
        },
      }),
    });
    expect(r).toEqual({ ok: false, text: `Refused: ${OVERLAY_FEE_REFUSAL}` });
    expect(created).toBe(0);
    expect(spends()).toEqual([]);
  });
});

describe('b-Aware 880: a sendTo paymail is pinned to its first key', () => {
  const sentTo: unknown[] = [];
  const recordingSend = (async (c: OneSatContext, input: { requests: unknown[] }) => {
    sentTo.push(input.requests[0]);
    return viaWallet(c);
  }) as never;
  beforeEach(() => void sentTo.splice(0));

  test('control: an address needs no key lookup', async () => {
    let looked = 0;
    const r = await runAgentAction(ctx, ID, send(0.1), RATE, {
      io: io({
        payeeKey: async () => {
          looked++;
          return KEY_A;
        },
      }),
    });
    expect(r.ok).toBe(true);
    expect(looked).toBe(0);
  });

  test('the first send pins the served key and pays against it; a later key change is refused, nothing sent', async () => {
    const first = await runAgentAction(ctx, ID, send(0.1, PAYMAIL), RATE, {
      io: io({ payeeKey: async () => KEY_A, send: recordingSend }),
    });
    expect(first.ok).toBe(true);
    expect(sentTo[0]).toMatchObject({ paymail: PAYMAIL, identityKey: KEY_A });
    expect(sendToPin(ID, PAYMAIL.toUpperCase())).toBe(KEY_A);

    // Same key again: paid, against the pin.
    expect((await runAgentAction(ctx, ID, send(0.1, PAYMAIL), RATE, { io: io({ send: recordingSend }) })).ok).toBe(
      true,
    );
    expect(sentTo[1]).toMatchObject({ identityKey: KEY_A });

    // The host now serves another wallet's key: before the fix the agent paid it.
    const moved = await runAgentAction(ctx, ID, send(0.1, PAYMAIL), RATE, {
      io: io({ payeeKey: async () => KEY_B, send: recordingSend }),
    });
    expect(moved).toEqual({ ok: false, text: `Refused: ${SEND_TO_KEY_CHANGED(PAYMAIL)}` });
    expect(sentTo).toHaveLength(2);
    expect(created).toBe(2);
    expect(getAgentLog(ID)[0]).toMatchObject({ action: 'refused', usd: 0 });
    expect(sendToPin(ID, PAYMAIL)).toBe(KEY_A);
  });

  test('a paymail that serves no key is refused', async () => {
    const r = await runAgentAction(ctx, ID, send(0.1, PAYMAIL), RATE, {
      io: io({ payeeKey: async () => undefined, send: recordingSend }),
    });
    expect(r).toEqual({ ok: false, text: `Refused: ${SEND_TO_NO_KEY(PAYMAIL)}` });
    expect(sentTo).toHaveLength(0);
  });

  test('a failed first send pins nothing', async () => {
    await runAgentAction(ctx, ID, send(0.1, PAYMAIL), RATE, {
      io: io({ send: (async () => ({ error: 'host down' })) as never }),
    });
    expect(sendToPin(ID, PAYMAIL)).toBeUndefined();
  });

  test('loading (or unloading) a strategy is the owner’s re-approval: the pins go', () => {
    pinSendTo(ID, PAYMAIL, KEY_A);
    loadStrategy(ID, exampleStrategy(), 'paper');
    expect(sendToPin(ID, PAYMAIL)).toBeUndefined();
    pinSendTo(ID, PAYMAIL, KEY_A);
    unloadStrategy(ID);
    expect(sendToPin(ID, PAYMAIL)).toBeUndefined();
  });
});
