import { useSyncExternalStore } from 'react';
import { sendMessageAsync } from './chromeHelpers';
import { onBalanceRead } from './balanceReads';
import { getWalletBalance } from './wallet';

/**
 * How far the wallet has got with checking its own money against the chain, after a restore or a sync brought coins in
 * (services/inboundSync.ts coinCheckProgress). Until it is through, the balance is not the whole of it, and every screen
 * that shows a balance says so (components/CoinCheckNote.tsx). One asker for the page, whoever shows it.
 */
export type CoinCheck = { done: number; total: number; waiting?: boolean; held?: boolean; second?: boolean };

/** Asked this often while coins are being checked, and this often otherwise (while anything shows it). */
export const COIN_CHECK_FAST_MS = 2_000;
export const COIN_CHECK_IDLE_MS = 30_000;

/** Pure: "Checking your coins, 40 of 150", or that the network hasn't answered. `short`: one line on the wallet card, or a
 * word after a number in running text. */
export const coinCheckLine = (c: CoinCheck | undefined, short?: 'line' | 'word'): string => {
  if (!c) return '';
  if (short === 'word') return c.held ? 'some coins held' : 'still checking';
  if (c.held) {
    const n = c.total - c.done;
    const some = `${n} coin${n === 1 ? '' : 's'} held for up to a week`;
    return short === 'line' ? some : `${some}: another of your devices may still be using ${n === 1 ? 'it' : 'them'}`;
  }
  const n = c.total - c.done;
  if (c.second)
    return short === 'line'
      ? `Not all counted: ${n} waiting for a second check`
      : `${n} of your coins ${n === 1 ? 'isn’t' : 'aren’t'} in this balance yet: waiting for a second check`;
  if (short === 'line')
    return c.waiting
      ? `Not all counted: ${c.total - c.done} waiting for the network`
      : `Checking your coins, ${c.done.toLocaleString('en-GB')} of ${c.total.toLocaleString('en-GB')}`;
  return c.waiting
    ? `${c.total - c.done} of your coins aren’t in this balance yet: waiting for the network to confirm them`
    : `Checking your coins, ${c.done.toLocaleString('en-GB')} of ${c.total.toLocaleString('en-GB')}. This balance isn’t final yet`;
};

type Answer = { success?: boolean; data?: CoinCheck | null } | undefined;
let now: CoinCheck | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let asking = false;
let askedAt = 0;
const subs = new Set<() => void>();

/** Asked once, for a screen that is about to say the wallet is short. Undefined: whole, or not known. */
export const readCoinCheck = async (): Promise<CoinCheck | undefined> =>
  (await sendMessageAsync<Answer>({ action: 'COIN_CHECK' }).catch(() => undefined))?.data ?? undefined;

const ask = async () => {
  if (asking) return;
  asking = true;
  askedAt = Date.now();
  clearTimeout(timer);
  try {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      const r = await sendMessageAsync<Answer>({ action: 'COIN_CHECK' });
      if (r?.success) {
        const next = r.data ?? undefined;
        const moved =
          now?.done !== next?.done ||
          now?.total !== next?.total ||
          now?.waiting !== next?.waiting ||
          now?.held !== next?.held;
        if (moved) {
          now = next;
          subs.forEach((f) => f());
          // Coins were settled: the number itself moves with the line (every reader hears a balance read).
          void getWalletBalance().catch(() => undefined);
        }
      }
    }
  } catch {
    /* the wallet is still opening: asked again */
  }
  asking = false;
  if (subs.size) timer = setTimeout(() => void ask(), now ? COIN_CHECK_FAST_MS : COIN_CHECK_IDLE_MS);
};

// A fresh number (another account's, too) is asked about at once, not at the next turn.
onBalanceRead(() => {
  if (subs.size && Math.abs(Date.now() - askedAt) > 1_000) void ask();
});

export const coinCheckNow = () => now;
export const subscribeCoinCheck = (f: () => void) => {
  subs.add(f);
  if (subs.size === 1) void ask();
  return () => {
    subs.delete(f);
    if (!subs.size) clearTimeout(timer);
  };
};

/** What is still being checked, or undefined when the balance is whole. */
export const useCoinCheck = (): CoinCheck | undefined =>
  useSyncExternalStore(subscribeCoinCheck, coinCheckNow, () => undefined);
