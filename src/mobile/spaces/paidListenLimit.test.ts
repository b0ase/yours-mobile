import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resetSessionSpend, sendRefused, spentThisSession } from '../chat/roomSpend';
import { newListenSession, payPlan, retryDelayMs, shouldPay, type ListenApproval, type ListenPlan } from './paidListen';

// The listener's session limit counts a minute before it is sent, and gives it back only on proof (chat/roomSpend.ts).
const A = '1BjTE7Az3eUWQn4K56SxHJUwwy6zoHYp5g';
const TXID = 'ab'.repeat(32);
const SATS = { unit: 'sats' } as const;
const plan: ListenPlan = {
  v: 1,
  ticker: 'LOUNGE',
  spaceId: 'sp1',
  payer: 'alice',
  minute: 3,
  body: 'space-listen:sp1:3',
  rule: 'space-listen',
  charges: [{ unit: 'sats', amount: '500', to: A }],
  issuedAt: 1,
};
const approval: ListenApproval = { currency: { kind: 'bsv' }, dest: 'stage', payees: [A], limit: BigInt(900) };

/** Pay one minute; returns the session total while the server was asked, and once everything has settled. */
const pay = async (o: {
  answer?: unknown;
  sign?: () => Promise<{ beef: string; txid: string }>;
  chain?: 'missing' | 'seen' | 'unclear';
}) => {
  resetSessionSpend();
  const session = newListenSession('LOUNGE');
  let asked: bigint | undefined;
  let settled: Promise<void> = Promise.resolve();
  const fast = { lookups: [async () => o.chain ?? 'missing'], delaysMs: [0], settleDelaysMs: [], log: () => {} };
  const ctx = { wallet: { abortAction: async () => ({ aborted: true }) } } as never;
  await payPlan(
    ctx,
    {
      spacePaid: async () => ({}),
      spacePaidAction: async () => {
        asked = spentThisSession(session, SATS);
        if (o.answer) throw o.answer;
        return {};
      },
    },
    plan,
    'sig',
    approval,
    session,
    {
      payForMessage: o.sign ?? (async () => ({ beef: 'b', txid: TXID })),
      sendRefused: (c, s, e) => (settled = sendRefused(c, s, e, fast as never)),
    },
  ).catch(() => undefined);
  await settled;
  const total = spentThisSession(session, SATS);
  resetSessionSpend();
  return { asked, total };
};
const refusal = Object.assign(new Error('refused'), { status: 409 });

describe('paid listening: the session limit', () => {
  it('counts the minute before it is sent, once', async () =>
    expect(await pay({})).toEqual({ asked: BigInt(500), total: BigInt(500) }));

  it('a failure without a clear answer stays counted', async () => {
    expect((await pay({ answer: new Error('Failed to fetch') })).total).toBe(BigInt(500));
    expect((await pay({ answer: Object.assign(new Error('x'), { status: 502 }) })).total).toBe(BigInt(500));
  });

  it('a refusal gives it back only once the network is known not to have it', async () => {
    expect((await pay({ answer: refusal })).total).toBe(BigInt(0));
    expect((await pay({ answer: refusal, chain: 'seen' })).total).toBe(BigInt(500));
    expect((await pay({ answer: refusal, chain: 'unclear' })).total).toBe(BigInt(500));
  });

  it('nothing signed: nothing counted', async () =>
    expect(await pay({ sign: () => Promise.reject(new Error('not enough')) })).toEqual({
      asked: undefined,
      total: BigInt(0),
    }));

  it('so the next minute is held at the limit after an unclear one', async () => {
    const { total } = await pay({ answer: new Error('timeout') });
    expect(shouldPay({ approval, plan, paidThrough: null, now: 0, spent: total, busy: false })).toBe('limit');
  });

  it('a busy server does not use the limit up in one go: tries are spaced out', () => {
    const ask = (now: number, retryAt: number) =>
      shouldPay({
        approval: { ...approval, limit: BigInt(500_000) },
        plan,
        paidThrough: null,
        now,
        spent: BigInt(0),
        busy: false,
        retryAt,
      });
    let [tries, failures, retryAt] = [0, 0, 0];
    for (let now = 0; now < 120_000; now += 1_000)
      if (ask(now, retryAt) === 'pay') {
        tries++;
        retryAt = now + retryDelayMs(++failures);
      }
    expect(tries).toBe(4); // at 0, 10, 30 and 70 s
    expect(ask(retryAt, retryAt)).toBe('pay');
    const src = readFileSync(new URL('./PaidListening.tsx', import.meta.url), 'utf8');
    expect(src).toContain('retryAt: retry.current.at');
  });

  it('each listening session has its own total', () => expect(newListenSession('X')).not.toBe(newListenSession('X')));

  it('the screen reads that total and keeps none of its own', () => {
    const src = readFileSync(new URL('./PaidListening.tsx', import.meta.url), 'utf8');
    expect(src).toContain('spentThisSession(session, listenUnit(approval.currency))');
    expect(src).toContain('sendRefused }');
    expect(src).not.toContain('setSpent');
  });
});
