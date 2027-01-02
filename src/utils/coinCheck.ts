import { useSyncExternalStore } from 'react';
import { sendMessageAsync } from './chromeHelpers';
import { onBalanceRead } from './balanceReads';
import { getWalletBalance } from './wallet';

/**
 * How far the wallet has got with checking its own money against the chain, after a restore or a sync brought coins in
 * (services/balanceCheck.ts coinCheckProgress). Until it is through, the balance is not the whole of it, and every screen
 * that shows a balance says so (components/CoinCheckNote.tsx). One asker for the page, whoever shows it.
 */
export type CoinCheck = {
  done: number;
  total: number;
  waiting?: boolean;
  held?: boolean;
  second?: boolean;
  /** Not in the balance yet; and in it, though its records disagree (sats). */
  sats?: number;
  doubtful?: number;
  /** The rest of the backup is still to come. */
  catchingUp?: boolean;
  /** Not checked for over a day: the coins against the network, or this device against the backup. */
  old?: 'coins' | 'backup';
};

/** Asked this often while coins are being checked, and this often otherwise (while anything shows it). */
export const COIN_CHECK_FAST_MS = 2_000;
export const COIN_CHECK_IDLE_MS = 30_000;

/**
 * Pure: that the balance isn't final, how much is still being checked, and what it waits for. `short`: one line on the
 * wallet card, or a word after a number in running text. `fmt` turns satoshis into the screen's unit; left out (amounts
 * hidden), it says how many coins instead.
 */
export const coinCheckLine = (
  c: CoinCheck | undefined,
  short?: 'line' | 'word',
  fmt?: (sats: number) => string,
): string => {
  if (!c) return '';
  const n = c.total - c.done;
  if (short === 'word') return c.held ? 'some coins held' : 'still checking';
  const line = short === 'line';
  if (!n) {
    if (c.catchingUp)
      return line
        ? 'Still checking: catching up with your backup'
        : 'Still checking: catching up with your backup. This balance isn’t final yet';
    if (c.old === 'backup')
      return line
        ? 'Waiting for your backup'
        : 'Waiting for your backup, last read over a day ago. This balance may not be final';
    return line ? 'Checking your coins' : 'Checking your coins with the network. This balance isn’t final yet';
  }
  /** "$0.00" says nothing: under a cent it is named as small. */
  const said = (sats: number) => (/[1-9]/.test(fmt!(sats)) ? fmt!(sats) : 'a tiny amount');
  const amount = fmt && c.sats ? said(c.sats) : '';
  if (c.held) {
    const some = amount ? `${amount} held for up to a week` : `${n} coin${n === 1 ? '' : 's'} held for up to a week`;
    return line ? some : `${some}: another of your devices may still be using ${n === 1 ? 'it' : 'them'}`;
  }
  const on = c.second ? 'waiting for a second check' : c.waiting ? 'waiting for the network' : '';
  if (amount)
    return line
      ? `Still checking ${amount}${on && `: ${on}`}`
      : `Still checking: ${amount} isn’t in this balance yet${on && `, ${on}`}`;
  if (fmt && c.doubtful)
    return line
      ? `Still checking ${said(c.doubtful)} of this`
      : `Still checking: ${said(c.doubtful)} of this balance may be spent`;
  if (on) {
    const what = `${n} of your coins ${n === 1 ? 'isn’t' : 'aren’t'} in this balance yet`;
    return line ? `Not all counted: ${n} ${on}` : `${what}: ${on}${c.second ? '' : ' to confirm them'}`;
  }
  const far = `Checking your coins, ${c.done.toLocaleString('en-GB')} of ${c.total.toLocaleString('en-GB')}`;
  return line ? far : `${far}. This balance isn’t final yet`;
};

type Answer = { success?: boolean; data?: CoinCheck | null } | undefined;
let now: CoinCheck | undefined;
/** Nothing but a catch-up was said last time: most last a second, so it is shown only when the next asking says it too. */
let brief = false;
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
        let next = r.data ?? undefined;
        const catching = !!next?.catchingUp && next.total === next.done && !next.old;
        if (catching && !brief && !now) next = undefined;
        brief = catching;
        const moved = JSON.stringify(now) !== JSON.stringify(next);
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
  if (subs.size) timer = setTimeout(() => void ask(), now || brief ? COIN_CHECK_FAST_MS : COIN_CHECK_IDLE_MS);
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
