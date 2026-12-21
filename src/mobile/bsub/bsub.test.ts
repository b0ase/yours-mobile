import { describe, expect, test } from 'bun:test';
import {
  B_API,
  B_COPY,
  bFailure,
  bReturnParam,
  bReturnUrl,
  canSubscribe,
  fetchBStatus,
  creditsText,
  formatCredits,
  formatSpent,
  isStripeUrl,
  openBManage,
  openOutside,
  parseCredits,
  parseStatus,
  renewLine,
  showBCard,
  startBSubscribe,
} from './bsub';
import { freeBody, newTurnId, parseSpent, parseTurnReply } from '../agent/paid';
import { ChatApiError, type BchatClient } from '../chat/api';

const fake = (reply: unknown) => {
  const calls: { prefix: string; method: string; path: string; body?: unknown }[] = [];
  const c = {
    scopedCall: async (prefix: string, method: string, path: string, body?: unknown) => {
      calls.push({ prefix, method, path, body });
      return reply;
    },
  } as unknown as BchatClient;
  return { c, calls };
};

describe('Subscribe to b: plain b credits (RB, 19 Dec 2026)', () => {
  test("1 credit = 100,000,000 ledger units; whole credits now, the first server's 8 decimals still read", () => {
    expect(parseCredits('2000')).toBe(200_000_000_000n);
    expect(parseCredits('2000.00000000')).toBe(200_000_000_000n);
    expect(parseCredits('0.5')).toBe(50_000_000n);
    expect(parseCredits('0.00000001')).toBe(1n);
    expect(parseCredits('0.000000001')).toBeNull();
    expect(parseCredits('-1')).toBeNull();
    expect(parseCredits(12)).toBeNull();
  });

  test('whole numbers only: no $ sign, no decimals, a balance never rounded up', () => {
    expect(formatCredits(200_000_000_000n)).toBe('2,000');
    expect(formatCredits(199_998_765_433n)).toBe('1,999');
    expect(formatCredits(0n)).toBe('0');
    expect(formatCredits(1n)).toBe('0');
    expect(formatCredits(-5n)).toBe('0');
    expect(creditsText(200_000_000_000n)).toBe('2,000 b credits');
    expect(creditsText(100_000_000n)).toBe('1 b credit');
    for (const u of [0n, 1n, 100_000_000n, 199_998_765_433n]) expect(creditsText(u)).not.toMatch(/\$|\./);
  });

  test('used line: quiet, whole credits rounded up, nothing for zero or junk', () => {
    expect(formatSpent('2')).toBe('used 2 b credits');
    expect(formatSpent('1')).toBe('used 1 b credit');
    expect(formatSpent('0.01234567')).toBe('used 1 b credit');
    expect(formatSpent('1.5')).toBe('used 2 b credits');
    expect(formatSpent('0')).toBeNull();
    expect(formatSpent('abc')).toBeNull();
  });
});

describe('Subscribe to b: server replies', () => {
  test('status follows the contract', () => {
    const s = parseStatus({
      credits: '2000',
      balance: '2000.00000000',
      units: '200000000000',
      subscribed: true,
      status: 'active',
      renewsAt: '2027-01-19T00:00:00Z',
      priceUsd: 20,
      perMonth: '2000',
    });
    expect(s).toEqual({
      units: 200_000_000_000n,
      subscribed: true,
      status: 'active',
      renewsAt: '2027-01-19T00:00:00Z',
      priceUsd: 20,
      perMonth: '2000',
      open: false,
    });
    expect(renewLine(s, 'en-GB')).toBe('Next 2,000 b credits on 19 Jan.');
  });

  test('reads `credits` when the server sends no units', () => {
    expect(parseStatus({ credits: '1998' }).units).toBe(199_800_000_000n);
    expect(parseStatus({ credits: '1998', balance: '5' }).units).toBe(199_800_000_000n);
  });

  test('a bad or empty reply means nothing held, no plan', () => {
    const s = parseStatus({ units: 'lots', status: 'weird', renewsAt: 'soon' });
    expect(s.units).toBe(0n);
    expect(s.status).toBe('none');
    expect(s.renewsAt).toBeNull();
    expect(showBCard(s)).toBe(false);
    expect(showBCard(parseStatus(null))).toBe(false);
  });

  test('the credits card shows with a whole credit or a plan, never for 0 and no plan', () => {
    expect(showBCard(parseStatus({ credits: '1' }))).toBe(true);
    expect(showBCard(parseStatus({ balance: '0.00000001' }))).toBe(false);
    expect(showBCard(parseStatus({ balance: '0', subscribed: true, status: 'active' }))).toBe(true);
    expect(showBCard(parseStatus({ balance: '0', subscribed: false, status: 'canceled' }))).toBe(false);
  });

  test('Subscribe is offered only when the server says it is open, and never on top of a plan', () => {
    // An older server, or payments not switched on: no `open`, so no button that can only fail.
    expect(canSubscribe(null)).toBe(false);
    expect(canSubscribe(parseStatus({ credits: '0', status: 'none' }))).toBe(false);
    expect(canSubscribe(parseStatus({ open: 'yes' }))).toBe(false);
    expect(canSubscribe(parseStatus({ open: true, status: 'none' }))).toBe(true);
    expect(canSubscribe(parseStatus({ open: true, status: 'canceled' }))).toBe(true);
    expect(canSubscribe(parseStatus({ open: true, status: 'active', subscribed: true }))).toBe(false);
    expect(canSubscribe(parseStatus({ open: true, status: 'past_due' }))).toBe(false);
  });

  test('past due and cancelled say so', () => {
    expect(renewLine(parseStatus({ status: 'past_due' }))).toMatch(/payment didn’t go through/);
    expect(renewLine(parseStatus({ status: 'canceled' }))).toBe(
      'Your plan is cancelled. Your b credits stay yours to spend.',
    );
    expect(renewLine(parseStatus({ status: 'none' }))).toBeNull();
  });

  test('calls go only to /api/bitsign/b/*, with a return to Ask b', async () => {
    const s = fake({ credits: '1', subscribed: false, status: 'none' });
    expect((await fetchBStatus(s.c)).units).toBe(100_000_000n);
    expect(s.calls[0]).toEqual({ prefix: B_API, method: 'GET', path: '/api/bitsign/b/status', body: undefined });

    const sub = fake({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    expect(await startBSubscribe(sub.c)).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(sub.calls[0].path).toBe('/api/bitsign/b/subscribe');
    expect(sub.calls[0].body).toEqual({ returnUrl: bReturnUrl() });

    const man = fake({ url: 'https://billing.stripe.com/p/session/x' });
    expect(await openBManage(man.c)).toBe('https://billing.stripe.com/p/session/x');
    expect(man.calls[0].path).toBe('/api/bitsign/b/manage');
  });

  test('only Stripe pages are opened', async () => {
    expect(isStripeUrl('https://checkout.stripe.com/x')).toBe(true);
    expect(isStripeUrl('https://stripe.com.evil.example/x')).toBe(false);
    expect(isStripeUrl('http://checkout.stripe.com/x')).toBe(false);
    expect(isStripeUrl('javascript:alert(1)')).toBe(false);
    await expect(startBSubscribe(fake({ url: 'https://evil.example/pay' }).c)).rejects.toThrow(/No payment link/);
  });

  test('Stripe returns to Ask b on a wallet origin, else on the hosted wallet', () => {
    expect(bReturnUrl('https://web.bwalletx.com')).toBe('https://web.bwalletx.com/m/ask-b');
    expect(bReturnUrl('https://desktop.bwalletx.com')).toBe('https://desktop.bwalletx.com/m/ask-b');
    expect(bReturnUrl('https://localhost')).toBe('https://web.bwalletx.com/m/ask-b');
    expect(bReturnUrl('chrome-extension://abc')).toBe('https://web.bwalletx.com/m/ask-b');
    expect(bReturnUrl(undefined)).toBe('https://web.bwalletx.com/m/ask-b');
  });

  test('phone: system browser; web wallet: same tab; elsewhere: new tab', () => {
    const seen: string[] = [];
    const open = (u: string, t: string) => seen.push(`open ${t}`);
    const go = () => seen.push('same tab');
    openOutside('https://checkout.stripe.com/x', true, false, open, go);
    openOutside('https://checkout.stripe.com/x', false, true, open, go);
    openOutside('https://checkout.stripe.com/x', false, false, open, go);
    expect(seen).toEqual(['open _system', 'same tab', 'open _blank']);
  });

  test('the copy RB approved', () => {
    expect(B_COPY.title).toBe('Subscribe to b');
    expect(B_COPY.price).toBe('$20 a month');
    expect(B_COPY.line).toBe(
      '2,000 b credits each month for b’s AI: Ask b, bPicturesX and bVoucherX art. Unused credits roll over. Cancel any time.',
    );
    expect(B_COPY.fine).toBe('b credits have no cash value. They can’t be transferred or cashed out.');
    for (const t of Object.values(B_COPY)) expect(t).not.toMatch(/\$b|1¢/);
  });
});

describe('Ask b replies paid with b credits', () => {
  test('spent comes through only when the server says it paid with credits', () => {
    expect(
      parseTurnReply({ text: 'hi', free: false, remaining: 0, paidWith: 'credits', spent: '2', balance: '1998' }),
    ).toEqual({ text: 'hi', cards: [], spent: '2', balance: '1998' });
    // The first server (bit-sign #911) said paidWith "$b" with 8 decimals: still read.
    expect(
      parseTurnReply({
        text: 'hi',
        free: false,
        remaining: 0,
        paidWith: '$b',
        spent: '0.01234567',
        balance: '1999.98765433',
      }),
    ).toEqual({ text: 'hi', cards: [], spent: '0.01234567', balance: '1999.98765433' });
    expect(parseTurnReply({ text: 'hi' })).toEqual({ text: 'hi', cards: [] });
    expect('spent' in parseTurnReply({ text: 'hi' })).toBe(false);
    expect(parseSpent({ paidWith: 'bsv', spent: '0.1' })).toBeUndefined();
    expect(parseSpent({ paidWith: '$b', spent: '1e-3' })).toBeUndefined();
    expect(parseSpent({ paidWith: 'credits', spent: '-2' })).toBeUndefined();
  });
});

describe('bit-sign #911 additions', () => {
  test('a turnId per question: well formed, sent only when valid', () => {
    const id = newTurnId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    expect(newTurnId()).not.toBe(id);
    expect(freeBody([], 's', id).turnId).toBe(id);
    expect('turnId' in freeBody([], 's')).toBe(false);
    expect('turnId' in freeBody([], 's', 'bad id!')).toBe(false);
  });

  test('error codes: closed quietly, already subscribed → Manage, no plan → Subscribe', () => {
    const err = (status: number, code?: string) => new ChatApiError('x', status, code ? { code } : null);
    expect(bFailure(err(503, 'not_configured'))).toEqual({ kind: 'closed' });
    expect(bFailure(err(409, 'already_subscribed'))).toEqual({ kind: 'manage' });
    expect(bFailure(err(404, 'no_subscription'))).toEqual({ kind: 'subscribe' });
    expect(bFailure(err(400, 'bad_return_url'))).toEqual({ kind: 'error', text: 'x' });
    expect(bFailure(new Error(''))).toEqual({ kind: 'error', text: 'Something went wrong. Try again.' });
  });

  test("Stripe's return parameter", () => {
    expect(bReturnParam('?b=subscribed')).toBe('subscribed');
    expect(bReturnParam('?x=1&b=cancelled')).toBe('cancelled');
    expect(bReturnParam('?b=other')).toBeNull();
    expect(bReturnParam('')).toBeNull();
  });
});
