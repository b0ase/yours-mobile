import { describe, expect, test } from 'bun:test';
import { PRIVATE_AGREEMENT_TEMPLATE, privateAgreementLine, swapSheetRows } from './swapSheetText';

const base = {
  terms: { ref: 'doc-1', docHash: 'ab'.repeat(32), tokenId: 'aa'.repeat(32) + '_0', amount: '100', priceUsd: 1 },
  symbol: 'TEST',
  tokens: '100',
  priceSats: 4_000_000,
  usdAtRate: 1,
  rate: 25,
  rateSource: 'feed',
  overlayFeeSats: 1000,
  split: false,
};

describe('swap sheet', () => {
  test('buyer sees BSV and USD, the rate and its source', () => {
    const t = swapSheetRows({ ...base, side: 'accept' });
    const rows = Object.fromEntries(t.rows);
    expect(rows['You pay']).toBe('0.04000000 BSV ($1.00)');
    expect(rows['Rate']).toBe('$25.00 per BSV (feed)');
    expect(rows['Indexing fee']).toBe('0.00001000 BSV');
    expect(t.action).toBe('Pay and swap');
  });
  test('seller is told about the set-aside send', () => {
    expect(swapSheetRows({ ...base, side: 'offer', split: true }).note).toMatch(/sets aside exactly 100 \$TEST/);
  });
});

describe('private offer sheet (owner, 5 Dec 2026)', () => {
  test('the fixed line is bit-sign PRIVATE_AGREEMENT_TEMPLATE, verbatim', () => {
    expect(PRIVATE_AGREEMENT_TEMPLATE).toBe(
      "A private agreement between you and $x. bCorp doesn't arrange, price or recommend it.",
    );
  });
  test('every sheet carries the line with the counterparty, on both sides', () => {
    expect(swapSheetRows({ ...base, side: 'accept', counterparty: '$alice' }).agreement).toBe(
      "A private agreement between you and $alice. bCorp doesn't arrange, price or recommend it.",
    );
    expect(swapSheetRows({ ...base, side: 'offer', counterparty: 'bob' }).agreement).toBe(
      "A private agreement between you and $bob. bCorp doesn't arrange, price or recommend it.",
    );
  });
  test('no named counterparty (or one that is not a handle): the line still shows, never a raw string', () => {
    for (const counterparty of [undefined, '', '<b>x</b>', 'a b'])
      expect(swapSheetRows({ ...base, side: 'accept', counterparty }).agreement).toBe(
        "A private agreement between you and the other party. bCorp doesn't arrange, price or recommend it.",
      );
    expect(privateAgreementLine('$$x')).toContain('the other party');
  });
  test('buyer: "Swap <price> for <amount> $<TICKER>", the counterparty and the contract hash', () => {
    const t = swapSheetRows({ ...base, side: 'accept', counterparty: 'alice' });
    expect(t.title).toBe('Swap $1.00 for 100 $TEST');
    const rows = Object.fromEntries(t.rows);
    expect(rows['From']).toBe('$alice');
    expect(rows['Contract hash']).toBe(`${'ab'.repeat(8)}…`);
    expect(rows['Contract']).toBe('doc-1');
    expect(t.action).toBe('Pay and swap');
  });
  test('seller: "Send offer", the person it goes to, nothing broadcast now', () => {
    const t = swapSheetRows({ ...base, side: 'offer', counterparty: 'bob' });
    expect(t.action).toBe('Send offer');
    expect(Object.fromEntries(t.rows)['Offer to']).toBe('$bob');
    expect(t.note).toMatch(/Nothing is broadcast now\.$/);
  });
  test('the words stay clear of the forbidden copy list', () => {
    for (const side of ['offer', 'accept'] as const) {
      const t = swapSheetRows({ ...base, side, counterparty: 'bob' });
      const text = [t.title, t.note, t.action, ...t.rows.flat()].join(' ');
      expect(text).not.toMatch(/invest|raise|placement|arrange|broker/i);
      // "arrange" appears only in the fixed line, which says bCorp doesn't.
      expect(t.agreement.match(/arrange/g)?.length).toBe(1);
    }
  });
});
