import { describe, expect, test } from 'bun:test';
import type { BchatClient } from './api';
import {
  checkPaySpec,
  holdForPay,
  isBusinessAgentMessage,
  isOldServerRefusal,
  isSurplusRecorded,
  looksLikeUrl,
  newPayAttempt,
  PAY_ON_ITS_WAY,
  payingNow,
  normaliseUrl,
  orderCardInfo,
  orderReference,
  orderRefundableSats,
  orderStatuses,
  parsePriceInput,
  payRequests,
  recordOrderPayment,
  recordPaymentWithRetry,
  recordWithRetry,
  refundCheck,
  refundReference,
  releasePayHold,
  type OrderDetail,
  refundOnChain,
} from './businessAgent';

const ID = '11111111-2222-3333-4444-555555555555';
const SHOP = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
const future = () => new Date(Date.now() + 600_000).toISOString();

const detail = (
  over: Partial<OrderDetail['order']> = {},
  pay: Partial<NonNullable<OrderDetail['pay']>> = {},
): OrderDetail => ({
  order: {
    id: ID,
    customer_handle: 'bob',
    business_handle: 'alice',
    items: [],
    total_usd: 7,
    sats: 14_000_000,
    pay_to: SHOP,
    status: 'proposed',
    expires_at: future(),
    created_at: new Date().toISOString(),
    ...over,
  },
  pay: { address: SHOP, sats: 14_000_000, data: [hex(orderReference(ID))], reference: orderReference(ID), ...pay },
  refund: null,
});

describe('order card', () => {
  const msg = {
    event_type: 'business_order',
    event_payload: {
      order_id: ID,
      customer: '$Bob',
      business: 'alice',
      items: [
        { id: 'i1', name: 'Flat white', qty: 2, unitUsd: 3.5 },
        { name: '', qty: 1, unitUsd: 1 },
      ],
      total_usd: 7,
      sats: 14_000_000,
      expires_at: future(),
    },
  };
  test('parses the agent order', () => {
    const o = orderCardInfo(msg)!;
    expect(o.customer).toBe('bob');
    expect(o.lines).toHaveLength(1);
    expect(o.totalUsd).toBe(7);
  });
  test('other events are not orders', () => {
    expect(orderCardInfo({ event_type: 'business_agent_reply', event_payload: {} })).toBeNull();
    expect(orderCardInfo({ event_type: 'business_order', event_payload: { order_id: 'nope' } })).toBeNull();
  });
  test('status from update events, latest wins', () => {
    const s = orderStatuses([
      { event_type: 'business_order_update', event_payload: { order_id: ID, status: 'paid' } },
      { event_type: 'business_order_update', event_payload: { order_id: ID, status: 'refunded' } },
      { event_type: 'business_order_update', event_payload: { order_id: 'x', status: 'stolen' } },
    ]);
    expect(s.get(ID)).toBe('refunded');
    expect(s.has('x')).toBe(false);
  });
  test('AI label on agent messages', () => {
    expect(isBusinessAgentMessage({ event_type: 'business_agent_reply' })).toBe(true);
    expect(isBusinessAgentMessage({ event_type: null })).toBe(false);
  });
});

describe('checkPaySpec: the wallet re-checks before the approval card', () => {
  test('a good spec passes', () => {
    const r = checkPaySpec(detail(), 'bob', { orderId: ID, sats: 14_000_000 });
    expect(r.ok).toBe(true);
  });
  test('not my order', () => expect(checkPaySpec(detail(), 'mallory').ok).toBe(false));
  test('already paid', () => expect(checkPaySpec(detail({ status: 'paid' }), 'bob').ok).toBe(false));
  test('expired', () =>
    expect(checkPaySpec(detail({ expires_at: new Date(Date.now() - 1).toISOString() }), 'bob').ok).toBe(false));
  test('address differs from the order', () =>
    expect(checkPaySpec(detail({}, { address: '1111111111111111111114oLvT2' }), 'bob').ok).toBe(false));
  test('non-P2PKH address', () =>
    expect(
      checkPaySpec(
        detail({ pay_to: '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy' }, { address: '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy' }),
        'bob',
      ).ok,
    ).toBe(false));
  test('amount differs from the order', () =>
    expect(checkPaySpec(detail({}, { sats: 99_000_000 }), 'bob').ok).toBe(false));
  test('amount differs from the card', () =>
    expect(checkPaySpec(detail(), 'bob', { orderId: ID, sats: 1 }).ok).toBe(false));
  test('another business, or another dollar total, than the card shows', () => {
    const card = { orderId: ID, sats: 14_000_000, business: 'alice', totalUsd: 7 };
    expect(checkPaySpec(detail(), 'bob', card).ok).toBe(true);
    expect(checkPaySpec(detail(), 'bob', { ...card, business: 'mallory' }).ok).toBe(false);
    expect(checkPaySpec(detail(), 'bob', { ...card, totalUsd: 5 }).ok).toBe(false);
  });
  test('far more BSV than the dollars say, by this wallet’s own price; a moving price is fine', () => {
    expect(checkPaySpec(detail(), 'bob', undefined, 50).ok).toBe(true);
    expect(checkPaySpec(detail(), 'bob', undefined, 60).ok).toBe(true);
    expect(checkPaySpec(detail(), 'bob', undefined, 500).ok).toBe(false);
    expect(checkPaySpec(detail(), 'bob', undefined, 0).ok).toBe(true); // no price to be had
  });
  test('over the $100 cap', () => expect(checkPaySpec(detail({ total_usd: 150 }), 'bob').ok).toBe(false));
  test('wrong reference', () =>
    expect(checkPaySpec(detail({}, { data: [hex('bchatx-order:other')] }), 'bob').ok).toBe(false));
  test('two outputs: the business, then the reference', () => {
    const r = checkPaySpec(detail(), 'bob');
    if (!r.ok) throw new Error(r.why);
    expect(payRequests(r.spec)).toEqual([
      { address: SHOP, satoshis: 14_000_000 },
      { satoshis: 0, data: [hex(orderReference(ID))] },
    ]);
  });
});

describe('refunds come from the business wallet', () => {
  const paid = (): OrderDetail => ({
    ...detail({ status: 'paid', refund_to: SHOP }),
    pay: null,
    refund: { address: SHOP, data: [hex(refundReference(ID))] },
  });
  test('owner may refund a paid order', () => expect(refundCheck(paid(), 'alice').ok).toBe(true));
  test('customer may not', () => expect(refundCheck(paid(), 'bob').ok).toBe(false));
  test('refund address must be the payer', () =>
    expect(
      refundCheck(
        { ...paid(), refund: { address: '1111111111111111111114oLvT2', data: [hex(refundReference(ID))] } },
        'alice',
      ).ok,
    ).toBe(false));
});

describe('refunds with server records (bit-sign PR 907)', () => {
  const RID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const rec = (over: Partial<OrderDetail['order']> = {}): OrderDetail => ({
    ...detail({
      status: 'paid',
      recorded_status: 'paid',
      refund_to: SHOP,
      paid_sats: 14_000_000,
      refundable_sats: 14_000_000,
      refunded_sats: 0,
      refunds: [],
      surplus: [],
      open_refund: null,
      ...over,
    }),
    pay: null,
    refund: { address: SHOP, data: [hex(refundReference(ID))] },
  });
  test('the order refund is what is left of its own payment', () => {
    const c = refundCheck(rec(), 'alice');
    expect(c).toEqual({
      ok: true,
      sats: 14_000_000,
      legacy: { address: SHOP, data: [hex(refundReference(ID))], sats: 14_000_000 },
    });
  });
  test('refundable_sats caps it; a confirmed part refund is taken off', () => {
    const o = rec({
      refundable_sats: 9_000_000,
      refunds: [{ id: RID, sats: 4_000_000, status: 'confirmed', txid: 'ab'.repeat(32), surplus_txid: null }],
    }).order;
    expect(orderRefundableSats(o)).toBe(9_000_000);
    expect(orderRefundableSats({ ...o, refundable_sats: 20_000_000 })).toBe(10_000_000);
  });
  test('an open refund blocks a new one (every device sees it)', () => {
    for (const status of ['reserved', 'submitted', 'unknown'] as const) {
      const open = { id: RID, sats: 1000, status, txid: null, surplus_txid: null };
      const c = refundCheck(rec({ open_refund: open, refunds: [open] }), 'alice');
      expect(c.ok).toBe(false);
    }
    const unk = { id: RID, sats: 1000, status: 'unknown' as const, txid: null, surplus_txid: null };
    const c = refundCheck(rec({ open_refund: unk }), 'alice');
    expect(!c.ok && c.why).toMatch(/may have gone out/);
  });
  test('nothing left to refund', () => {
    expect(refundCheck(rec({ refundable_sats: 0 }), 'alice').ok).toBe(false);
    expect(refundCheck(rec({ status: 'refunded', recorded_status: 'paid', refundable_sats: 0 }), 'alice').ok).toBe(
      false,
    );
  });
  test('a refund_txid alone no longer blocks (partial refunds); refundable_sats does', () =>
    expect(refundCheck(rec({ refund_txid: 'ab'.repeat(32), refundable_sats: 5 }), 'alice')).toMatchObject({
      ok: true,
      sats: 5,
      legacy: null,
    }));
  test('an extra payment: only while open, up to its sats', () => {
    const TX2 = 'cd'.repeat(32);
    const d = rec({ refundable_sats: 14_000_700, surplus: [{ txid: TX2, sats: 700, status: 'open' }] });
    expect(refundCheck(d, 'alice', TX2)).toEqual({ ok: true, sats: 700, legacy: null });
    expect(refundCheck(rec({ surplus: [{ txid: TX2, sats: 700, status: 'kept' }] }), 'alice', TX2).ok).toBe(false);
    expect(refundCheck(d, 'alice', 'ef'.repeat(32)).ok).toBe(false);
    expect(refundCheck(d, 'bob', TX2).ok).toBe(false);
  });
  test('an older server cannot refund an extra payment', () =>
    expect(
      refundCheck({ ...detail({ status: 'paid', refund_to: SHOP }), pay: null, refund: null }, 'alice', 'cd'.repeat(32))
        .ok,
    ).toBe(false));
  test('older-server refusals of refund_reserve are told apart from real refusals', () => {
    const e = (status: number, error: string, code?: string) =>
      Object.assign(new Error(error), { status, data: { error, code } });
    expect(isOldServerRefusal(e(403, 'Only the customer records a payment'))).toBe(true);
    expect(isOldServerRefusal(e(400, 'Unknown action: refund_reserve'))).toBe(true);
    expect(isOldServerRefusal(e(403, 'Only the business records a refund'))).toBe(false);
    expect(isOldServerRefusal(e(409, 'A refund for this order is already in progress.', 'refund_open'))).toBe(false);
    expect(isOldServerRefusal(e(400, 'Say how many sats to refund'))).toBe(false);
    expect(isOldServerRefusal(new Error('Network error'))).toBe(false);
  });
});

describe('editor helpers', () => {
  test('prices', () => {
    expect(parsePriceInput('$3.50')).toBe(3.5);
    expect(parsePriceInput('')).toBeNull();
    expect(parsePriceInput('free')).toBeNull();
    expect(parsePriceInput('-2')).toBeNull();
  });
  test('urls', () => {
    expect(looksLikeUrl('beanthere.example')).toBe(true);
    expect(looksLikeUrl('not a url')).toBe(false);
    expect(normaliseUrl('beanthere.example')).toBe('https://beanthere.example');
  });
});

describe('calls', () => {
  test('payment is recorded with the txid only', async () => {
    const calls: unknown[] = [];
    const c = {
      request: async (...a: unknown[]) => {
        calls.push(a);
        return {};
      },
    } as unknown as BchatClient;
    await recordOrderPayment(c, '$SHOP', ID, 'ab'.repeat(32));
    expect(calls[0]).toEqual(['POST', `/api/bitsign/rooms/SHOP/orders/${ID}`, { txid: 'ab'.repeat(32) }]);
  });
  test('a 409 with code "surplus" means the payment WAS recorded (as an extra payment): no retry', async () => {
    let n = 0;
    const c = {
      request: async () => {
        n++;
        throw Object.assign(new Error('This order is paid. Your extra payment of 700 sats is recorded'), {
          status: 409,
          data: { code: 'surplus', surplus: { txid: 'ab'.repeat(32), sats: 700, status: 'open' } },
        });
      },
    } as unknown as BchatClient;
    expect(await recordPaymentWithRetry(c, 'SHOP', ID, 'ab'.repeat(32), 4, 1)).toBe('surplus');
    expect(n).toBe(1);
    // Any other 409 is not a record.
    const other = {
      request: async () => {
        throw Object.assign(new Error('This order is paid'), { status: 409, data: { error: 'This order is paid' } });
      },
    } as unknown as BchatClient;
    expect(await recordPaymentWithRetry(other, 'SHOP', ID, 'ab'.repeat(32), 2, 1)).toBeNull();
    expect(isSurplusRecorded({ status: 409, data: { code: 'refund_open' } })).toBe(false);
  });
  test('a normal record is "recorded"', async () => {
    const c = { request: async () => ({}) } as unknown as BchatClient;
    expect(await recordPaymentWithRetry(c, 'SHOP', ID, 'ab'.repeat(32), 1, 1)).toBe('recorded');
  });
  test('record retries until it lands', async () => {
    let n = 0;
    const ok = await recordWithRetry(
      async () => {
        if (++n < 3) throw new Error('x');
      },
      4,
      1,
    );
    expect(ok).toBe(true);
    expect(n).toBe(3);
  });
});

describe('payment on its way (bit-sign #908)', () => {
  test('a running hold stops Pay on this device too', () => {
    const r = checkPaySpec(detail({ paying_until: future() }), 'bob');
    expect(r).toEqual({ ok: false, why: PAY_ON_ITS_WAY });
  });
  test('an expired or absent hold does not', () => {
    expect(checkPaySpec(detail({ paying_until: new Date(Date.now() - 1).toISOString() }), 'bob').ok).toBe(true);
    expect(checkPaySpec(detail({ paying_until: null }), 'bob').ok).toBe(true);
    expect(payingNow({ paying_until: 'not a date' })).toBe(false);
  });
  test('attempt ids are 32 hex, fresh each time', () => {
    const a = newPayAttempt();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newPayAttempt()).not.toBe(a);
  });
  const refusing = (status: number, data: unknown) =>
    ({
      request: async () => {
        throw Object.assign(new Error('refused'), { status, data });
      },
    }) as unknown as BchatClient;
  test('the hold is asked for with the attempt id', async () => {
    const calls: unknown[] = [];
    const c = {
      request: async (...a: unknown[]) => {
        calls.push(a);
        return { hold: { until: future() } };
      },
    } as unknown as BchatClient;
    expect(await holdForPay(c, '$SHOP', ID, 'a'.repeat(32))).toEqual({ ok: true });
    expect(calls[0]).toEqual([
      'POST',
      `/api/bitsign/rooms/SHOP/orders/${ID}`,
      { action: 'pay_start', attempt: 'a'.repeat(32) },
    ]);
  });
  test('another device holds it: no send', async () => {
    expect(
      await holdForPay(refusing(409, { code: 'payment_pending', error: 'x' }), 'SHOP', ID, 'a'.repeat(32)),
    ).toEqual({
      ok: false,
      why: PAY_ON_ITS_WAY,
    });
  });
  test('the order moved on: no send, the server says why', async () => {
    expect(
      await holdForPay(refusing(409, { code: 'not_open', error: 'This order is paid' }), 'SHOP', ID, 'a'.repeat(32)),
    ).toEqual({
      ok: false,
      why: 'This order is paid',
    });
  });
  test('an older server or no network: the payment goes on as before', async () => {
    expect(await holdForPay(refusing(400, { error: 'Send the payment txid' }), 'SHOP', ID, 'a'.repeat(32))).toEqual({
      ok: true,
    });
    expect(await holdForPay(refusing(503, null), 'SHOP', ID, 'a'.repeat(32))).toEqual({ ok: true });
    expect(await holdForPay(refusing(undefined as unknown as number, null), 'SHOP', ID, 'a'.repeat(32))).toEqual({
      ok: true,
    });
  });
  test('release never throws', async () => {
    await releasePayHold(refusing(500, null), 'SHOP', ID, 'a'.repeat(32));
  });
});

describe('the pay view holds before it sends', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'BusinessAgentViews.tsx'), 'utf8') as string;
  test('hold → refuse on a 409 → begin → send; released only when nothing went out', () => {
    const hold = src.indexOf('await holdForPay(');
    const stop = src.indexOf('if (!hold.ok) throw');
    const begin = src.indexOf('sentLedger.begin(payKey)');
    const send = src.indexOf('sendBsv.execute(');
    expect(hold).toBeGreaterThan(0);
    expect(hold < stop && stop < begin && begin < send).toBe(true);
    expect(/if \(!res\.txid\) \{[^}]*releasePayHold\(/.test(src)).toBe(true);
    expect(src.match(/releasePayHold\(/g)?.length).toBe(1);
  });
});

test('a refund the network already has is found before it can be cancelled', async () => {
  const asked: unknown[] = [];
  const look = async (...a: [string, number, number]) => (asked.push(a), 'ab'.repeat(32));
  const to = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
  const at = '2027-01-01T00:00:00.000Z';
  expect(await refundOnChain(to, { sats: '700', created_at: at } as never, look)).toBe('ab'.repeat(32));
  expect(asked).toEqual([[to, 700, Date.parse(at)]]);
  expect(await refundOnChain(null, { sats: '700' } as never, look)).toBeNull();
  const src = await Bun.file(new URL('./BusinessAgentViews.tsx', import.meta.url)).text();
  expect(src.indexOf('await refundOnChain(')).toBeGreaterThan(0);
  expect(src.indexOf('await refundOnChain(')).toBeLessThan(src.indexOf('await refundCancel('));
});
