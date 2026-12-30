import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { COIN_CHECK_FAST_MS, coinCheckLine, coinCheckNow, readCoinCheck, subscribeCoinCheck } from './coinCheck';
import { __resetBalanceReads, onBalanceRead, publishBalanceRead } from './balanceReads';

const was = (globalThis as { chrome?: unknown }).chrome;
let left: { done: number; total: number; waiting?: boolean } | null = null;
let asked = 0;
beforeEach(() => {
  asked = 0;
  __resetBalanceReads();
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      sendMessage: (m: { action: string }, done: (r: unknown) => void) => {
        if (m.action === 'COIN_CHECK') asked++;
        done(m.action === 'COIN_CHECK' ? { success: true, data: left } : { success: true, data: 5_000 });
      },
    },
  };
});
afterEach(() => {
  (globalThis as { chrome?: unknown }).chrome = was;
});
const settle = () => new Promise((r) => setTimeout(r, 5));

test('the words: how far it has got, or that the network has not answered; nothing once it is whole', () => {
  expect(coinCheckLine(undefined)).toBe('');
  expect(coinCheckLine({ done: 40, total: 150 })).toBe('Checking your coins, 40 of 150. This balance isn’t final yet');
  expect(coinCheckLine({ done: 148, total: 150, waiting: true })).toContain('2 of your coins aren’t in this balance');
  expect(coinCheckLine({ done: 1, total: 3, held: true })).toBe(
    '2 coins held for up to a week: another of your devices may still be using them',
  );
  expect(coinCheckLine({ done: 0, total: 1, held: true }, 'line')).toBe('1 coin held for up to a week');
  expect(coinCheckLine({ done: 40, total: 150 }, 'word')).toBe('still checking');
  // The wallet card has a fixed height and cuts off what doesn't fit: one short line there.
  expect(coinCheckLine({ done: 40, total: 150 }, 'line')).toBe('Checking your coins, 40 of 150');
  expect(coinCheckLine({ done: 148, total: 150, waiting: true }, 'line').length).toBeLessThan(50);
});

test('a new number is asked about at once, the balance is read again as coins settle, and it stops with no one looking', async () => {
  const real = Date.now;
  let reads = 0;
  const offReads = onBalanceRead(() => void reads++);
  left = { done: 40, total: 150 };
  let told = 0;
  const off = subscribeCoinCheck(() => void told++);
  await settle();
  expect(coinCheckNow()).toEqual({ done: 40, total: 150 });
  expect([told, reads]).toEqual([1, 1]);
  left = null;
  Date.now = () => real() + COIN_CHECK_FAST_MS;
  publishBalanceRead({ sats: 9, startedAt: real() });
  await settle();
  Date.now = real;
  expect(coinCheckNow()).toBeUndefined();
  expect([told, reads]).toEqual([2, 3]);
  off();
  offReads();
  const n = asked;
  publishBalanceRead({ sats: 10, startedAt: real() });
  await settle();
  expect(asked).toBe(n);
});

test('a screen about to say the wallet is short can ask once', async () => {
  left = { done: 1, total: 2 };
  expect(await readCoinCheck()).toEqual({ done: 1, total: 2 });
  left = null;
  expect(await readCoinCheck()).toBeUndefined();
});

/** Reads the balance and shows no number of its own: the sheet it opens (AddFundsSheet) has the note. */
const NO_NUMBER = ['src/mobile/media/stream/StreamAlbum.tsx'];
test('every screen that reads the wallet’s balance says when it is still being checked', () => {
  const without: string[] = [];
  for (const f of new Glob('src/**/*.tsx').scanSync('.')) {
    if (f.includes('.test.')) continue;
    const s = readFileSync(f, 'utf8');
    if (!/\b(getWalletBalance|readWalletBalance)\(|\bfeed\.bsvBalance\b|\bbsvSats \/ 1e8/.test(s)) continue;
    if (!/<CoinCheckNote|readCoinCheck\(/.test(s) && !NO_NUMBER.includes(f)) without.push(f);
  }
  expect(without).toEqual([]);
});
