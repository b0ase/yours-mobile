/**
 * A seal goes ahead of the device sync (28 Dec 2026), as the wallet's own payments do (services/ownPayments.ts). A seal
 * comes from a site, so it had no such place: its database reads waited behind a sync for as long as that took.
 *
 * Held twice: while the wallet checks it is ready, and from the approval to the end of the seal's one payment. Never
 * while the sheet is up. A site can't use it to keep the sync waiting: before an approval it holds for `askMs` at most,
 * asking again meanwhile adds nothing, and it gets `asks` such holds in any `windowMs` (bit-sign asks four times when the
 * wallet says it is busy, and each of those must count). A sync always moves on by a page between two holds.
 */
import { ownPayments, type OwnPaymentGate } from './ownPayments';

/** From the approval to the end of the payment, at most. */
export const SEAL_FIRST_MAX_MS = 150_000;
/** Before an approval: the readiness check (SEAL_READY_MS) and a little. */
export const SEAL_ASK_MS = 25_000;
/** Unapproved holds a site gets: its first ask and bit-sign's three retries. */
export const SEAL_ASKS = 4;
export const SEAL_WINDOW_MS = 180_000;

type Limits = { maxMs: number; askMs: number; asks: number; windowMs: number };

export const createSealFirst = (
  gate: Pick<OwnPaymentGate, 'begin'> = ownPayments,
  limits: Limits = { maxMs: SEAL_FIRST_MAX_MS, askMs: SEAL_ASK_MS, asks: SEAL_ASKS, windowMs: SEAL_WINDOW_MS },
  clock: { now: () => number; set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void } = {
    now: () => Date.now(),
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  },
) => {
  type Hold = { end: () => void; timer: unknown };
  const held = new Map<string, Hold>();
  /** When each site took its unapproved holds. An approval clears it. */
  const asked = new Map<string, number[]>();
  const end = (h: Hold): void => {
    clock.clear(h.timer);
    h.end();
  };
  const drop = (site: string, h: Hold): void => {
    if (held.get(site) !== h) return;
    held.delete(site);
    end(h);
  };
  const take = (site: string, ms: number) => {
    const h: Hold = { end: gate.begin(), timer: undefined };
    h.timer = clock.set(() => drop(site, h), ms);
    held.set(site, h);
    return () => drop(site, h);
  };
  const release = (site: string): void => {
    const h = held.get(site);
    if (h) drop(site, h);
  };
  return {
    /**
     * Before the sheet (`approved` false): short, and not again for a while. Once approved: until the payment ends. The
     * returned function lets go of this hold only: another tab's failed call never ends an approved seal's.
     */
    hold(site: string, approved = false): () => void {
      if (approved) {
        asked.delete(site);
        // The new hold first, then the old one goes: a waiting sync never slips in between.
        const before = held.get(site);
        const letGo = take(site, limits.maxMs);
        if (before) end(before);
        return letGo;
      }
      const recent = (asked.get(site) ?? []).filter((at) => clock.now() - at < limits.windowMs);
      if (held.has(site) || recent.length >= limits.asks) return () => undefined;
      asked.set(site, [...recent, clock.now()]);
      return take(site, limits.askMs);
    },
    /** The approved seal's payment ended. */
    release,
    /** The wallet was locked, or another account opened: nothing of the old one holds the new one's sync. */
    clear(): void {
      for (const site of [...held.keys()]) release(site);
    },
  };
};

export const sealFirst = createSealFirst();
