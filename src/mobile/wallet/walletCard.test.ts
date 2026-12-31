import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  bsvPriceLine,
  cardBsvLine,
  cardSats,
  currencyLine,
  memberSince,
  shortAddr,
  signedBsvLine,
} from './walletCardText';

describe('wallet card text', () => {
  test('sats and member since', () => {
    expect(cardSats(1234567)).toBe('1,234,567 sats');
    expect(memberSince(undefined)).toBe('');
    expect(memberSince(new Date(2026, 9, 2).getTime())).toBe('10/26');
    expect(shortAddr('1234567890abcdefghij')).toBe('123456…efghij');
  });

  test('BSV line under a currency figure: exact, never rounded to 0', () => {
    expect(cardBsvLine(0)).toBe('0 BSV');
    expect(cardBsvLine(1)).toBe('0.00000001 BSV');
    expect(cardBsvLine(120_000)).toBe('0.0012 BSV');
    expect(cardBsvLine(100_000_000)).toBe('1 BSV');
    expect(cardBsvLine(1_234_567_891_234_567)).toBe('12,345,678.91234567 BSV');
    expect(cardBsvLine(-5)).toBe('0 BSV');
    expect(cardBsvLine(0.6)).toBe('0.00000001 BSV');
  });

  test('signed BSV, per-unit prices and the currency line', () => {
    expect(signedBsvLine(-15_000)).toBe('-0.00015 BSV');
    expect(signedBsvLine(15_000)).toBe('0.00015 BSV');
    expect(signedBsvLine(0)).toBe('0 BSV');
    expect(bsvPriceLine(0.0123)).toBe('0.000000000123 BSV');
    expect(bsvPriceLine(1234)).toBe('0.0000123 BSV');
    expect(bsvPriceLine(0)).toBe('0 BSV');
    expect(currencyLine(0.004)).toBe('<$0.01');
    expect(currencyLine(0.0000001)).toBe('<$0.01');
    expect(currencyLine(0.007)).toBe('$0.007');
    expect(currencyLine(NaN)).toBe('—');
    expect(cardBsvLine(NaN)).toBe('—');
    expect(cardBsvLine(Infinity)).toBe('—');
    expect(signedBsvLine(NaN)).toBe('—');
    expect(bsvPriceLine(NaN)).toBe('—');
    expect(currencyLine(0)).toBe('$0.00');
    expect(currencyLine(12.5)).toBe('$12.50');
  });

  test('the card shows BSV, not sats, under a currency figure', () => {
    const src = readFileSync(join(import.meta.dir, 'WalletCard.tsx'), 'utf8');
    expect(src).toContain("unit === 'usd' ? cardBsvLine(animSats) : currencyLine(animUsd)");
    expect(src).not.toContain("unit === 'usd' ? cardSats(animSats) : formatUSD(animUsd)");
  });

  test('never looks like a payment card', () => {
    const src = readFileSync(join(import.meta.dir, 'WalletCard.tsx'), 'utf8').toLowerCase();
    for (const w of ['credit', 'debit', 'visa', 'mastercard', 'cvc', 'cvv', 'expir', 'valid thru']) {
      expect(src).not.toContain(w);
    }
  });
});
