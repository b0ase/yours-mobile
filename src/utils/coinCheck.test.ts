import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { COIN_CHECK_FAST_MS, coinCheckLine, coinCheckNow, readCoinCheck, subscribeCoinCheck } from './coinCheck';
import { __resetBalanceReads, onBalanceRead, publishBalanceRead } from './balanceReads';

const was = (globalThis as { chrome?: unknown }).chrome;
let left: { done: number; total: number; waiting?: boolean; catchingUp?: boolean } | null = null;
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

test('with amounts: what isn’t in the number yet, and what it waits for; what it may have too much', () => {
  const usd = (n: number) => `$${(n / 1e6).toFixed(2)}`;
  const at = (c: object) => coinCheckLine({ done: 1, total: 3, ...c }, 'line', usd);
  expect(at({ sats: 1_200_000 })).toBe('Still checking $1.20');
  expect(at({ sats: 1_200_000, waiting: true })).toBe('Still checking $1.20: waiting for the network');
  expect(at({ sats: 1_200_000, second: true })).toBe('Still checking $1.20: waiting for a second check');
  expect(at({ sats: 1_200_000, held: true })).toBe('$1.20 held for up to a week');
  expect(at({ sats: 1 })).toBe('Still checking a tiny amount');
  expect(at({ doubtful: 1_200_000 })).toBe('Still checking $1.20 of this');
  expect(coinCheckLine({ done: 0, total: 1, sats: 5_000_000 }, undefined, usd)).toBe(
    'Still checking: $5.00 isn’t in this balance yet',
  );
  // Amounts hidden: no formatter is passed, and none is said.
  expect(coinCheckLine({ done: 0, total: 1, sats: 5_000_000, doubtful: 7 })).not.toMatch(/\d{3}|\$/);
});

test('with every coin answered for, it says what it still waits for: the backup, or a check of the coins', () => {
  const line = (c: object) => coinCheckLine({ done: 0, total: 0, ...c }, 'line');
  expect(line({ catchingUp: true })).toBe('Still checking: catching up with your backup');
  expect(line({ old: 'backup' })).toBe('Waiting for your backup');
  expect(line({ old: 'coins' })).toBe('Checking your coins');
});

test('a catch-up that is over in a moment is never shown; one that lasts is', async () => {
  const quick = { done: 0, total: 0, catchingUp: true };
  left = quick;
  const off = subscribeCoinCheck(() => undefined);
  await settle();
  expect(coinCheckNow()).toBeUndefined();
  const real = Date.now;
  Date.now = () => real() + COIN_CHECK_FAST_MS;
  publishBalanceRead({ sats: 9, startedAt: real() });
  await settle();
  Date.now = real;
  expect(coinCheckNow()).toEqual(quick);
  off();
  left = null;
  const again = subscribeCoinCheck(() => undefined);
  await settle();
  again();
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
