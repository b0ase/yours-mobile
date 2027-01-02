import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { P2PKH, PrivateKey, ProtoWallet, Transaction } from '@bsv/sdk';
import { runRecord } from '../../../testing/storeWallet';
import {
  bizAgentBalance,
  bizAgentSweep,
  bizAgentPay,
  bizAgentRefundSend,
  bizSpendAllowed,
  bizSpentToday,
  createBizAgent,
  deriveBizAgentKey,
  getBizAgent,
  getBizLog,
  setBizCap,
  setBizStopped,
  type BizAgentState,
  type BizCoin,
  type BizLogEntry,
} from './bizAgent';
import { PAUSED_MESSAGE, resetKillSwitchCache, STATUS_URL } from '../../config/killSwitch';

// The operator pause is read from STATUS_URL: stub it, no network in tests.
// Installed before each test, so no other file's fetch stub can be in place when these run. (The #558 CI failure was
// a different leak: swapSetAside.test mock.module'd killSwitch with a no-op assertNotPaused for the whole process.)
const realFetch = globalThis.fetch;
let pausedNow = false;
const statusStub = (async (u: string | URL | Request) => {
  if (String(u instanceof Request ? u.url : u) === STATUS_URL)
    return new Response(JSON.stringify({ paused: pausedNow ? ['spending'] : [] }));
  throw new Error('no network in tests');
}) as typeof fetch;
globalThis.fetch = statusStub;
afterAll(() => {
  globalThis.fetch = realFetch;
  resetKillSwitchCache();
});

const DAY = Date.UTC(2026, 9, 16, 12);
const RATE = 50; // $50 per BSV → 1 USD = 2,000,000 sats
const TO = new PrivateKey(7).toAddress();

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

const acct = (p: Partial<BizAgentState> = {}): BizAgentState => ({
  ticker: 'SHOP',
  address: '1x',
  dailyCapUsd: 10,
  stopped: false,
  createdAt: 0,
  ...p,
});
const paid = (usd: number, at = DAY): BizLogEntry => ({ at, action: 'paid', detail: '', usd });

describe('bizSpendAllowed (pure gate)', () => {
  test('refuses without an account, when stopped, or when everything is stopped', () => {
    expect(bizSpendAllowed(null, false, [], 1, DAY).ok).toBe(false);
    expect(bizSpendAllowed(acct({ stopped: true }), false, [], 1, DAY)).toEqual({
      ok: false,
      reason: 'The agent account is stopped',
    });
    expect(bizSpendAllowed(acct(), true, [], 1, DAY)).toEqual({ ok: false, reason: 'All agents are stopped' });
  });
  test('daily cap counts paid, pending and failed today only', () => {
    const log: BizLogEntry[] = [
      paid(4),
      { at: DAY, action: 'pending', detail: '', usd: 3 },
      { at: DAY, action: 'failed', detail: '', usd: 1 },
      { at: DAY, action: 'refused', detail: '', usd: 99 },
      paid(50, DAY - 86_400_000),
    ];
    expect(bizSpentToday(log, DAY)).toBe(8);
    expect(bizSpendAllowed(acct(), false, log, 2, DAY).ok).toBe(true);
    const over = bizSpendAllowed(acct(), false, log, 2.01, DAY);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toContain('$2.00 left of $10');
  });
  test('a new UTC day resets the cap', () => {
    expect(bizSpendAllowed(acct(), false, [paid(10, DAY)], 5, DAY + 86_400_000).ok).toBe(true);
  });
  test('refuses zero or non-finite amounts', () => {
    expect(bizSpendAllowed(acct(), false, [], 0, DAY).ok).toBe(false);
    expect(bizSpendAllowed(acct(), false, [], NaN, DAY).ok).toBe(false);
  });
});

describe('agent account', () => {
  const wallet = new ProtoWallet(new PrivateKey(42));
  let store: ReturnType<typeof memStore>;
  let coins: BizCoin[];
  let sent: string[];

  const fund = async (address: string, sats: number) => {
    const src = new Transaction();
    src.addOutput({ lockingScript: new P2PKH().lock(address), satoshis: sats });
    coins = [{ txid: src.id('hex') as string, vout: 0, sats, sourceTx: src }];
  };
  const deps = (over: Partial<Parameters<typeof bizAgentPay>[1]> = {}) => ({
    wallet,
    findCoins: async () => coins,
    broadcast: async (raw: string) => void sent.push(raw),
    usdPerBsv: RATE,
    stopAll: () => false,
    store,
    now: () => DAY,
    ...over,
  });

  beforeEach(() => {
    globalThis.fetch = statusStub;
    pausedNow = false;
    resetKillSwitchCache();
    store = memStore();
    coins = [];
    sent = [];
  });

  test('the key is derived from the wallet: same seed, same address; nothing secret is stored', async () => {
    const a = await createBizAgent(wallet, '$shop', 10, store, DAY);
    const again = await deriveBizAgentKey(new ProtoWallet(new PrivateKey(42)), 'SHOP');
    expect(again.toAddress()).toBe(a.address);
    const other = await deriveBizAgentKey(new ProtoWallet(new PrivateKey(43)), 'SHOP');
    expect(other.toAddress()).not.toBe(a.address);
    const raw = JSON.stringify([store.getItem('bwallet.bizAgent'), store.getItem('bwallet.bizAgentLog.SHOP')]);
    expect(raw).not.toContain(again.toWif());
    expect(raw).not.toContain(again.toHex());
  });

  test('a payment its daily limit can’t count is not sent', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const full = {
      getItem: store.getItem,
      setItem: (k: string, v: string) => {
        if (k.startsWith('bwallet.bizAgentSpend')) throw new Error('quota');
        store.setItem(k, v);
      },
    };
    const pay = (s: typeof store) =>
      bizAgentPay({ ticker: 'SHOP', address: TO, sats: 10_000_000, detail: 'R' }, deps({ store: s }));
    expect((await pay(full)).ok).toBe(false);
    expect(sent).toEqual([]);
    expect((await pay(store)).ok).toBe(true);
  });

  test('a Run NFT at its address is never spent or counted: not in a payment, not when its money is taken back', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    const src = new Transaction();
    src.addOutput({ lockingScript: runRecord(1), satoshis: 0 });
    for (const satoshis of [60_000_000, 50_000_000])
      src.addOutput({ lockingScript: new P2PKH().lock(a.address), satoshis });
    coins = [1, 2].map((vout) => ({
      txid: src.id('hex') as string,
      vout,
      sats: src.outputs[vout].satoshis!,
      sourceTx: src,
    }));
    expect(await bizAgentBalance(a.address, async () => coins)).toBe(50_000_000);
    expect((await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' }, deps())).ok).toBe(true);
    expect(Transaction.fromHex(sent[0]).inputs.map((i) => i.sourceOutputIndex)).toEqual([2]);

    let swept: number[] = [];
    await bizAgentSweep('SHOP', {
      wallet: Object.assign(Object.create(wallet), {
        internalizeAction: async (i: { tx: number[] }) => {
          swept = Transaction.fromAtomicBEEF(i.tx).inputs.map((x) => x.sourceOutputIndex);
          return { accepted: true };
        },
      }),
      findCoins: async () => coins,
      store,
      now: () => DAY,
    });
    expect(swept).toEqual([2]);
  });

  test('pays within the cap and books it', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const r = await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 10_000_000, detail: 'Refund' }, deps());
    expect(r.ok).toBe(true);
    expect(sent.length).toBe(1);
    const tx = Transaction.fromHex(sent[0]);
    expect(tx.outputs[0].satoshis).toBe(10_000_000);
    expect(getBizLog('SHOP', store)[0]).toMatchObject({ action: 'paid', usd: 5 });
  });

  test('refuses over the daily cap, without signing or broadcasting', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 100_000_000);
    expect((await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 16_000_000, detail: 'R1' }, deps())).ok).toBe(true);
    const r = await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 6_000_000, detail: 'R2' }, deps());
    expect(r.ok).toBe(false);
    expect(sent.length).toBe(1);
    expect(getBizLog('SHOP', store)[0].action).toBe('refused');
    setBizCap('SHOP', 20, store, DAY);
    expect((await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 6_000_000, detail: 'R3' }, deps())).ok).toBe(true);
  });

  test('Stop freezes all agent payments until Resume', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    setBizStopped('SHOP', true, store, DAY);
    const r = await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' }, deps());
    expect(r).toEqual({ ok: false, reason: 'The agent account is stopped' });
    expect(sent.length).toBe(0);
    setBizStopped('SHOP', false, store, DAY);
    expect((await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' }, deps())).ok).toBe(true);
  });

  test('Stop pressed while the payment is in progress wins before signing', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const r = await bizAgentPay(
      { ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' },
      deps({
        findCoins: async () => {
          setBizStopped('SHOP', true, store, DAY); // the owner taps Stop mid-payment
          return coins;
        },
      }),
    );
    expect(r.ok).toBe(false);
    expect(sent.length).toBe(0);
  });

  test('"Stop all agents" also freezes the business agent', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const r = await bizAgentPay(
      { ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' },
      deps({ stopAll: () => true }),
    );
    expect(r.ok).toBe(false);
    expect(sent.length).toBe(0);
  });

  test('a failed broadcast still counts toward the cap', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const r = await bizAgentPay(
      { ticker: 'SHOP', address: TO, sats: 18_000_000, detail: 'R' },
      deps({ broadcast: async () => Promise.reject(new Error('Network request failed')) }),
    );
    expect(r.ok).toBe(false);
    expect(bizSpentToday(getBizLog('SHOP', store), DAY)).toBeCloseTo(9);
    expect((await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 4_000_000, detail: 'R' }, deps())).ok).toBe(false);
  });

  test('spending paused before the call → refused, logged, nothing broadcast', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    pausedNow = true;
    const r = await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' }, deps());
    expect(r).toEqual({ ok: false, reason: PAUSED_MESSAGE });
    expect(sent.length).toBe(0);
    const log = getBizLog('SHOP', store);
    expect(log[0].action).toBe('refused');
    expect(log[0].detail).toContain(PAUSED_MESSAGE);
    expect(log.some((e) => e.action === 'pending' || e.action === 'paid')).toBe(false);
  });

  test('pause turning on after the first check → refused before broadcast', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const r = await bizAgentPay(
      { ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' },
      deps({
        findCoins: async () => {
          pausedNow = true; // the operator pauses mid-payment
          resetKillSwitchCache();
          return coins;
        },
      }),
    );
    expect(r).toEqual({ ok: false, reason: PAUSED_MESSAGE });
    expect(sent.length).toBe(0);
    const log = getBizLog('SHOP', store);
    expect(log[0].action).toBe('refused');
    expect(log.some((e) => e.action === 'pending' || e.action === 'paid')).toBe(false);
  });

  test('not paused → pays as before', async () => {
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    await fund(a.address, 50_000_000);
    const r = await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' }, deps());
    expect(r.ok).toBe(true);
    expect(sent.length).toBe(1);
  });

  test('no price, bad address or no account → refused', async () => {
    expect((await bizAgentPay({ ticker: 'NONE', address: TO, sats: 1000, detail: 'R' }, deps())).ok).toBe(false);
    await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    expect(
      (await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 1000, detail: 'R' }, deps({ usdPerBsv: 0 }))).ok,
    ).toBe(false);
    expect((await bizAgentPay({ ticker: 'SHOP', address: 'nope', sats: 1000, detail: 'R' }, deps())).ok).toBe(false);
    expect(getBizAgent('shop', store)?.dailyCapUsd).toBe(10);
  });
});

describe('row 212: the daily cap survives the log filling up', () => {
  const wallet = new ProtoWallet(new PrivateKey(42));
  test("a flood of refusals pushes today's payment out of the log, but not off the cap", async () => {
    const store = memStore();
    const sent: string[] = [];
    const a = await createBizAgent(wallet, 'SHOP', 10, store, DAY);
    const src = new Transaction();
    src.addOutput({ lockingScript: new P2PKH().lock(a.address), satoshis: 100_000_000 });
    const coins: BizCoin[] = [{ txid: src.id('hex') as string, vout: 0, sats: 100_000_000, sourceTx: src }];
    const deps = {
      wallet,
      findCoins: async () => coins,
      broadcast: async (raw: string) => void sent.push(raw),
      usdPerBsv: RATE,
      stopAll: () => false,
      store,
      now: () => DAY,
    };
    // $8 of a $10 day.
    expect((await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 16_000_000, detail: 'R1' }, deps)).ok).toBe(true);
    // 400 refused calls (bad address): each is logged.
    for (let i = 0; i < 400; i++)
      await bizAgentPay({ ticker: 'SHOP', address: 'nope', sats: 1, detail: `spam ${i}` }, deps);
    // The $8 is still on today's cap: another $8 is refused, nothing more is sent.
    const r = await bizAgentPay({ ticker: 'SHOP', address: TO, sats: 16_000_000, detail: 'R2' }, deps);
    expect(r.ok).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe('agent refund send outcome (chat/bizRefund.ts)', () => {
  const spec = {
    ticker: 'SHOP',
    detail: 'Refund $bob',
    address: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
    sats: 700,
    data: ['ff'],
  };
  const d = {} as Parameters<typeof bizAgentRefundSend>[1];
  test('sends exactly the reserved spec, and maps paid / refused / maybe sent', async () => {
    const asked: unknown[] = [];
    const fake = (r: Awaited<ReturnType<typeof bizAgentPay>>) =>
      (async (p: unknown) => {
        asked.push(p);
        return r;
      }) as unknown as typeof bizAgentPay;
    expect(await bizAgentRefundSend(spec, d, fake({ ok: true, txid: 'ab'.repeat(32), usd: 1 }))).toEqual({
      sent: 'ab'.repeat(32),
    });
    expect(asked[0]).toEqual({ ticker: 'SHOP', address: spec.address, sats: 700, data: ['ff'], detail: 'Refund $bob' });
    expect(await bizAgentRefundSend(spec, d, fake({ ok: false, reason: 'Over the daily limit' }))).toEqual({
      notSent: 'Over the daily limit',
    });
    expect(
      await bizAgentRefundSend(spec, d, fake({ ok: false, reason: 'timeout', maybeSent: 'cd'.repeat(32) })),
    ).toEqual({
      unknown: 'timeout',
      txid: 'cd'.repeat(32),
    });
  });
});
