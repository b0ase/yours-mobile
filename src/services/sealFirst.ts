/**
 * A seal goes ahead of the device sync (28 Dec 2026), as the wallet's own payments do (services/ownPayments.ts). A seal
 * comes from a site, so it had no such place: its database reads waited behind a sync for as long as that took.
 *
 * Held from the wallet's readiness check, over the Seal sheet, to the end of the seal's one payment. One hold per site,
 * and never longer than `maxMs` after the last step, so a site that asks and goes away can't keep the sync waiting.
 */
import { ownPayments, type OwnPaymentGate } from './ownPayments';

export const SEAL_FIRST_MAX_MS = 150_000;

export const createSealFirst = (
  gate: Pick<OwnPaymentGate, 'begin'> = ownPayments,
  maxMs = SEAL_FIRST_MAX_MS,
  timers: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void } = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  },
) => {
  const held = new Map<string, { end: () => void; timer: unknown }>();
  const release = (site: string): void => {
    const h = held.get(site);
    if (!h) return;
    held.delete(site);
    timers.clear(h.timer);
    h.end();
  };
  return {
    /** Take the place, or keep it for another `maxMs`. */
    hold(site: string): void {
      const before = held.get(site);
      if (before) timers.clear(before.timer);
      const end = before?.end ?? gate.begin();
      held.set(site, { end, timer: timers.set(() => release(site), maxMs) });
    },
    release,
  };
};

export const sealFirst = createSealFirst();
