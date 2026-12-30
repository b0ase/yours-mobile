import { useEffect } from 'react';
import { sheetOpen, typedSense } from './openSheets';

/**
 * Is something going on in this wallet page that closing it would end or hide: an approval or a payment to answer, one
 * being made, a call, a Space, a wallet being set up? A site's button that closes the wallet (services/walletToggle.ts)
 * then leaves it open. Any open sheet and any half-filled field count by themselves (services/openSheets.ts); what else
 * does says so with useKeepOpen. The person's own ✕ is theirs to press and asks nothing.
 */
const holds = new Set<object>();
/** A send can be several payments with a moment in between. */
const AFTER_PAYMENT_MS = 3_000;
let lastPaying = -Infinity;

/** Until the function it returns is called. */
export const keepOpen = (): (() => void) => {
  const hold = {};
  holds.add(hold);
  return () => void holds.delete(hold);
};

export const useKeepOpen = (on: boolean) => {
  useEffect(() => (on ? keepOpen() : undefined), [on]);
};

/** A digest signed under these is a message (the chat's own sign-in, made by itself after opening), not a payment. */
const MESSAGES = new Set(['message signing']);
const pays = (method: string, args: unknown) => {
  if (method !== 'createSignature') return true;
  const a = args as { hashToDirectlySign?: unknown; protocolID?: [number, string] } | undefined;
  return a?.hashToDirectlySign !== undefined && !MESSAGES.has(a.protocolID?.[1] ?? '');
};

/** When each payment now running began. */
const paying = new Set<{ at: number }>();
/** When the payment that ended last had begun. */
let lastBegan = -Infinity;
/** Counts the payments this page asks its wallet for, while they run (contexts/providers/ServiceProvider.tsx). */
export function trackPayments<T extends object>(wallet: T, now: () => number = Date.now): T {
  const w = wallet as Record<string, unknown>;
  for (const method of ['createAction', 'signAction', 'createSignature']) {
    const real = w[method];
    if (typeof real !== 'function') continue;
    w[method] = async (...args: unknown[]) => {
      if (!pays(method, args[0])) return real.apply(wallet, args);
      const mine = { at: now() };
      paying.add(mine);
      try {
        return await real.apply(wallet, args);
      } finally {
        paying.delete(mine);
        lastPaying = now();
        lastBegan = mine.at;
      }
    };
  }
  return wallet;
}

/** A payment or signing this page asked for is under way, or ended a moment ago (a send can be several). */
export const paymentRunning = (now = Date.now()): boolean =>
  paying.size > 0 || Math.abs(now - lastPaying) < AFTER_PAYMENT_MS;

/** As paymentRunning, but only for payments begun before `since` (an account switch: later ones are refused). */
export const paymentRunningFrom = (since: number, now = Date.now()): boolean =>
  [...paying].some((p) => p.at <= since) || (lastBegan <= since && Math.abs(now - lastPaying) < AFTER_PAYMENT_MS);

const typed = typeof document === 'undefined' ? undefined : typedSense(document);

export const pageBusy = (now = Date.now()): boolean =>
  holds.size > 0 || paymentRunning(now) || (typeof document !== 'undefined' && (sheetOpen() || !!typed?.unsaved()));
