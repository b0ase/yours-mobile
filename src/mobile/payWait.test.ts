import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import {
  PAY_WAIT_MS,
  PENDING_GIVE_UP_MS,
  STILL_SENDING_TEXT,
  StillSendingError,
  getPending,
  isStillSending,
  onSettled,
  paidOnChain,
  payWithin,
  resolvePending,
  setPending,
  type Settled,
} from './payWait';
import {
  fundIndexing,
  getFundRecord,
  indexLanded,
  indexPayKey,
  indexPayPending,
  resolveIndexPay,
} from './tokens/indexFund';

// This device's storage, as the web wallet has it (bun has none): the unresolved attempt must outlive a reload.
const g = globalThis as { localStorage?: Storage };
const had = g.localStorage;
// No test here may ask the real chain: one that forgot its stand-in waited on WhatsOnChain's answer.
const realFetch = globalThis.fetch;
const asked: string[] = [];
afterEach(() => expect(asked.splice(0)).toEqual([]));
beforeAll(() => {
  globalThis.fetch = (async (u: unknown) => {
    asked.push(String(u));
    throw new Error('no network in this file');
  }) as unknown as typeof fetch;
  const m = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
});
afterAll(() => {
  g.localStorage = had;
  globalThis.fetch = realFetch;
});

const FEE = '1HAeteL7Dk8vXQ3ctVyktyRqrAzgk4LwfU';
const TX = 'f'.repeat(64);
const details = { status: { fee_address: FEE, fee_per_output: 1000, is_active: false } };
const tokenId = (n: number) => `${n.toString(16).padStart(64, '0')}_0`;

/** A wallet whose createAction answers when the test says (or never), and lists what the test says. */
function slowWallet() {
  const calls: { labels?: string[] }[] = [];
  let answer: (v: { txid?: string }) => void = () => undefined;
  let fail: (e: unknown) => void = () => undefined;
  let listed: { txid?: string; status?: string; description?: string }[] = [];
  const wallet = {
    createAction: (args: { labels?: string[] }) => {
      calls.push(args);
      return new Promise<{ txid?: string }>((res, rej) => {
        answer = res;
        fail = rej;
      });
    },
    listActions: async () => ({ totalActions: listed.length, actions: listed }),
  };
  return {
    calls,
    wallet,
    answer: (v: { txid?: string }) => answer(v),
    fail: (e: unknown) => fail(e),
    list: (l: typeof listed) => void (listed = l),
    ctx: {
      wallet,
      services: { bsv21: { getTokenDetails: async () => details } },
    } as unknown as OneSatContext,
  };
}

/** The chain hasn't seen the payment. */
const unseen = { onChain: async () => false, paidOnChain: async () => null };

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('a payment never waits for ever (RB, 6 Dec 2026: "still sending" with nothing broadcast)', () => {
  test('no answer within the limit: "Still sending", never "failed"; the card holds the button', async () => {
    const w = slowWallet();
    const id = tokenId(1);
    // The clock is moved by hand, to the default limit exactly: how fast the machine is plays no part.
    jest.useFakeTimers();
    let e: unknown;
    try {
      let said = false;
      const paying = fundIndexing(w.ctx, id, 'SLOW', { allowDerived: false, ...unseen }).then(
        () => null,
        (x: unknown) => x,
      );
      void paying.then(() => (said = true));
      const settle = async () => {
        for (let i = 0; i < 50; i++) await Promise.resolve();
      };
      await settle();
      expect(w.calls.length).toBe(1); // the wallet has been asked: the wait has begun
      jest.advanceTimersByTime(PAY_WAIT_MS - 1);
      await settle();
      expect(said).toBe(false);
      jest.advanceTimersByTime(1);
      await settle();
      expect(said).toBe(true);
      e = await paying;
    } finally {
      jest.useRealTimers();
    }
    expect(e).toBeInstanceOf(StillSendingError);
    expect(isStillSending(e)).toBe(true);
    expect((e as Error).message).toBe(STILL_SENDING_TEXT);
    expect(indexPayPending(id)).toBe(true);
    expect(getFundRecord(id)).toBeNull();
    // The attempt carries its own label beside the indexing one, so the wallet's list finds exactly it.
    expect(w.calls[0].labels?.[0]).toBe('bsv21-index-fund');
    expect(w.calls[0].labels?.[1]).toMatch(/^bwx-pay-/);
  });

  test('no double pay: a second tap while one is unresolved builds nothing', async () => {
    const w = slowWallet();
    const id = tokenId(2);
    const o = { allowDerived: false, payWaitMs: 20, ...unseen };
    await expect(fundIndexing(w.ctx, id, 'TWICE', o)).rejects.toBeInstanceOf(StillSendingError);
    await expect(fundIndexing(w.ctx, id, 'TWICE', o)).rejects.toBeInstanceOf(StillSendingError);
    expect(w.calls.length).toBe(1);
    // The late answer lands: recorded as paid, the block lifts, and the sheet is told.
    const heard: Settled[] = [];
    const off = onSettled((s) => heard.push(s));
    w.answer({ txid: TX });
    await tick();
    off();
    expect(heard).toEqual([{ key: indexPayKey(id), outcome: 'sent', txid: TX }]);
    expect(getFundRecord(id)?.txid).toBe(TX);
    expect(indexPayPending(id)).toBe(false);
  });

  test('a late refusal says "Nothing was sent" and lets it be paid again', async () => {
    const w = slowWallet();
    const id = tokenId(3);
    await expect(
      fundIndexing(w.ctx, id, 'LATE', { allowDerived: false, payWaitMs: 20, ...unseen }),
    ).rejects.toBeInstanceOf(StillSendingError);
    const heard: Settled[] = [];
    const off = onSettled((s) => heard.push(s));
    w.fail(new Error('Your wallet is still loading. Nothing was sent. Try again in a minute.'));
    await tick();
    off();
    expect(heard[0]).toMatchObject({ outcome: 'none', error: expect.stringMatching(/Nothing was sent/) });
    expect(indexPayPending(id)).toBe(false);
    expect(getFundRecord(id)).toBeNull();
  });

  test('timed out, but the wallet already lists it as going out: "Sent" at once', async () => {
    const w = slowWallet();
    w.list([{ txid: TX, status: 'sending' }]);
    const r = await fundIndexing(w.ctx, tokenId(4), 'QUICK', {
      allowDerived: false,
      payWaitMs: 20,
      onChain: async () => false,
    });
    expect(r.txid).toBe(TX);
    expect(getFundRecord(tokenId(4))?.txid).toBe(TX);
  });

  test('an answer in time is the answer (no wait, no record left behind)', async () => {
    const id = tokenId(5);
    const ctx = {
      wallet: { createAction: async () => ({ txid: TX }), listActions: async () => ({ actions: [] }) },
      services: { bsv21: { getTokenDetails: async () => details } },
    } as unknown as OneSatContext;
    expect((await fundIndexing(ctx, id, 'FAST', { allowDerived: false })).txid).toBe(TX);
    expect(indexPayPending(id)).toBe(false);
  });
});

describe('after a reload: the unresolved attempt is settled from the wallet and the chain', () => {
  const wallet = (actions: { txid?: string; status?: string }[]) => ({
    listActions: async () => ({ actions }),
  });
  const now = Date.now();

  test('the wallet holds it as sent: Sent (and the card records it as paid)', async () => {
    const id = tokenId(10);
    setPending(indexPayKey(id), { label: 'bwx-pay-a', sats: 5, at: now });
    const ctx = { wallet: wallet([{ txid: TX, status: 'unproven' }]) } as unknown as OneSatContext;
    expect(await resolveIndexPay(ctx, id)).toEqual({ state: 'sent', txid: TX });
    expect(getFundRecord(id)?.txid).toBe(TX);
    expect(indexPayPending(id)).toBe(false);
  });

  test('built, not yet handed over, but the chain has it: Sent', async () => {
    setPending('k-chain', { label: 'bwx-pay-b', sats: 5, at: now });
    const r = await resolvePending('k-chain', wallet([{ txid: TX, status: 'unsigned' }]), {
      onChain: async () => true,
    });
    expect(r).toEqual({ state: 'sent', txid: TX });
  });

  test('signed and queued for the wallet sender: still pending, however old (it may still go out)', async () => {
    setPending('k-queued', { label: 'bwx-pay-c', sats: 5, at: now - 10 * PENDING_GIVE_UP_MS });
    const r = await resolvePending('k-queued', wallet([{ txid: TX, status: 'unprocessed' }]), {
      onChain: async () => false,
    });
    expect(r.state).toBe('pending');
    expect(getPending('k-queued')).not.toBeNull();
  });

  test('nothing in the wallet, nothing on the chain: pending while young, "nothing was sent" once old', async () => {
    setPending('k-none', { label: 'bwx-pay-d', sats: 5, at: now });
    expect((await resolvePending('k-none', wallet([]), { now })).state).toBe('pending');
    expect((await resolvePending('k-none', wallet([]), { now: now + PENDING_GIVE_UP_MS + 1 })).state).toBe('none');
    expect(getPending('k-none')).toBeNull();
  });

  test('the wallet does not answer: kept pending (never paid twice on a guess)', async () => {
    setPending('k-mute', { label: 'bwx-pay-e', sats: 5, at: now - 10 * PENDING_GIVE_UP_MS });
    const mute = { listActions: () => Promise.reject(new Error('timed out')) };
    expect((await resolvePending('k-mute', mute)).state).toBe('pending');
  });

  test('payWithin itself refuses while a stored attempt is unresolved, and builds nothing', async () => {
    setPending('k-block', { label: 'bwx-pay-f', sats: 5, at: now });
    let started = 0;
    await expect(
      payWithin({
        key: 'k-block',
        sats: 5,
        wallet: wallet([]),
        start: async () => (started++, { txid: TX }),
      }),
    ).rejects.toBeInstanceOf(StillSendingError);
    expect(started).toBe(0);
  });
});

// RB, 6 Dec 2026: BWXTEST's indexing payment dba9333f… (one output, 0.1 BSV to the fee address 12vf9t…) went out and was
// mined at 17:21:41 UTC while the sheet still said "Sending". The chain check must find exactly that kind of tx.
const RB_FEE = '12vf9tCSaiWf5RTtgFtdr5xqVrYZrBuQwT';
const RB_TX = 'dba9333fcbcba3fc10904ce0acd52b821b315998a3b5ae3489045f807b013fda';
const RB_MINED = Date.UTC(2026, 11, 6, 17, 21, 41);
const OTHER_TX = 'a'.repeat(64);
/** WhatsOnChain as it answers (shapes as of 6 Dec 2026): address history, then each tx with vout values in BSV. */
function woc(opts: {
  unconfirmed?: string[];
  confirmed?: { tx_hash: string; height: number }[];
  txs: Record<string, unknown>;
}) {
  const asked: string[] = [];
  const f = (async (url: string) => {
    asked.push(url);
    const path = url.replace(/^https:\/\/api\.whatsonchain\.com\/v1\/bsv\/main/, '');
    let body: unknown = null;
    if (path.endsWith('/unconfirmed/history'))
      body = { result: (opts.unconfirmed ?? []).map((tx_hash) => ({ tx_hash })) };
    else if (path.endsWith('/confirmed/history')) body = { result: opts.confirmed ?? [] };
    else if (path.startsWith('/tx/hash/')) body = opts.txs[path.slice('/tx/hash/'.length)] ?? null;
    return { ok: body !== null, json: async () => body } as Response;
  }) as unknown as typeof fetch;
  return { f, asked };
}
const rbTx = {
  blocktime: RB_MINED / 1000,
  vout: [
    { value: 0.1, scriptPubKey: { addresses: [RB_FEE] } },
    { value: 0.4, scriptPubKey: { addresses: ['184o4FfXka92d1gFYP6m8aF5oTEc4MDc2'] } },
  ],
};

describe('it went out but the answer stalled (RB\'s dba9333f…): the chain or 1Sat says "Sent"', () => {
  test('paidOnChain finds a mined tx paying exactly the amount to the fee address', async () => {
    const { f } = woc({
      confirmed: [
        { tx_hash: OTHER_TX, height: 978000 },
        { tx_hash: RB_TX, height: 978681 },
      ],
      txs: {
        [RB_TX]: rbTx,
        [OTHER_TX]: {
          blocktime: RB_MINED / 1000 - 3600 * 24,
          vout: [{ value: 0.1, scriptPubKey: { addresses: [RB_FEE] } }],
        },
      },
    });
    expect(await paidOnChain(f)(RB_FEE, 10_000_000, RB_MINED - 60_000)).toBe(RB_TX);
  });

  test('paidOnChain ignores a different amount, a different address, and an old payment', async () => {
    const { f } = woc({ confirmed: [{ tx_hash: RB_TX, height: 978681 }], txs: { [RB_TX]: rbTx } });
    expect(await paidOnChain(f)(RB_FEE, 10_000_030, RB_MINED - 60_000)).toBeNull();
    expect(await paidOnChain(f)('1HAeteL7Dk8vXQ3ctVyktyRqrAzgk4LwfU', 10_000_000, RB_MINED - 60_000)).toBeNull();
    expect(await paidOnChain(f)(RB_FEE, 10_000_000, RB_MINED + 60 * 60_000)).toBeNull();
  });

  test('paidOnChain finds one still unconfirmed (no block time yet)', async () => {
    const { blocktime: _b, ...unmined } = rbTx;
    const { f } = woc({ unconfirmed: [RB_TX], txs: { [RB_TX]: unmined } });
    expect(await paidOnChain(f)(RB_FEE, 10_000_000, Date.now())).toBe(RB_TX);
  });

  test('timed out, the wallet mute, the chain has it: "Sent" with its txid, recorded as paid, no second payment', async () => {
    const w = slowWallet();
    const id = tokenId(20);
    const r = await fundIndexing(w.ctx, id, 'RB', {
      allowDerived: false,
      payWaitMs: 20,
      onChain: async () => false,
      paidOnChain: async (to, sats) => (to === FEE && sats === 1000 ? RB_TX : null),
      sats: 1000,
    });
    expect(r.txid).toBe(RB_TX);
    expect(getFundRecord(id)?.txid).toBe(RB_TX);
    expect(indexPayPending(id)).toBe(false);
    expect(w.calls.length).toBe(1);
  });

  test('the same amount from somebody else: not taken for ours when the wallet lists ours as another transaction', async () => {
    const now = Date.now();
    const landed = async () => OTHER_TX;
    setPending('k-stranger', { label: 'bwx-pay-s', sats: 5, at: now });
    const mine = { listActions: async () => ({ actions: [{ txid: TX, status: 'unprocessed' }] }) };
    const o = { onChain: async () => false, landed, now };
    expect((await resolvePending('k-stranger', mine, o)).state).toBe('pending');
    expect(getPending('k-stranger')).not.toBeNull();
    expect(await resolvePending('k-stranger', mine, { ...o, landed: async () => TX })).toEqual({
      state: 'sent',
      txid: TX,
    });
  });

  test('after a reload: the wallet lists nothing, the chain has it: Sent', async () => {
    const id = tokenId(21);
    setPending(indexPayKey(id), {
      label: 'bwx-pay-rb',
      sats: 10_000_000,
      at: RB_MINED - 30_000,
      to: RB_FEE,
      activates: true,
    });
    const ctx = {
      wallet: { listActions: async () => ({ actions: [] }) },
      services: { bsv21: { getTokenDetails: async () => details } },
    } as unknown as OneSatContext;
    const { f } = woc({ confirmed: [{ tx_hash: RB_TX, height: 978681 }], txs: { [RB_TX]: rbTx } });
    expect(await resolveIndexPay(ctx, id, { paidOnChain: paidOnChain(f) })).toEqual({ state: 'sent', txid: RB_TX });
    expect(getFundRecord(id)?.txid).toBe(RB_TX);
    expect(indexPayPending(id)).toBe(false);
  });

  test('1Sat lists the token now and this payment is what lists it: Sent, even with no txid', async () => {
    const id = tokenId(22);
    setPending(indexPayKey(id), { label: 'bwx-pay-1sat', sats: 10_000_000, at: Date.now(), to: FEE, activates: true });
    const active = {
      status: { fee_address: FEE, fee_per_output: 1000, is_active: true, balance: 10_000_000, credits: 10_000_000 },
    };
    const ctx = {
      wallet: { listActions: () => Promise.reject(new Error('timed out')) },
      services: { bsv21: { getTokenDetails: async () => active } },
    } as unknown as OneSatContext;
    expect(await resolveIndexPay(ctx, id, { paidOnChain: async () => null })).toEqual({ state: 'sent', txid: '' });
    expect(getFundRecord(id)).not.toBeNull();
    expect(indexPayPending(id)).toBe(false);
  });

  test('a top-up of a token already listed: "listed" alone is not proof, raised credits are', async () => {
    const before = { feeAddress: FEE, feePerOutput: 1000, isActive: true, balance: 5000, minFunding: 0, credits: 5000 };
    const at = (credits: number) =>
      ({
        services: {
          bsv21: {
            getTokenDetails: async () => ({
              status: { fee_address: FEE, fee_per_output: 1000, is_active: true, balance: credits, credits },
            }),
          },
        },
      }) as unknown as OneSatContext;
    const p = { to: FEE, sats: 1_000_000, since: Date.now(), before };
    expect(await indexLanded(at(5000), tokenId(23), p, async () => null)).toBeNull();
    expect(await indexLanded(at(1_005_000), tokenId(23), p, async () => null)).toBe(true);
  });
});
