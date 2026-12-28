/**
 * A seal goes ahead of the device sync (28 Dec 2026), as the wallet's own payments do (services/ownPayments.ts). A seal
 * comes from a site, so it had no such place: its database reads waited behind a sync for as long as that took.
 *
 * Held twice: while the wallet checks it is ready, and from the approval to the end of the seal's one payment. Never
 * while the sheet is up. A site can't use it to keep the sync waiting: before an approval it holds for `askMs` at most,
 * asking again meanwhile adds nothing, and the next unapproved hold comes no sooner than `restMs` after the last.
 */
import { ownPayments, type OwnPaymentGate } from './ownPayments';

/** From the approval to the end of the payment, at most. */
export const SEAL_FIRST_MAX_MS = 150_000;
/** Before an approval: the readiness check (SEAL_READY_MS) and a little. */
export const SEAL_ASK_MS = 25_000;
export const SEAL_REST_MS = 60_000;

type Limits = { maxMs: number; askMs: number; restMs: number };

export const createSealFirst = (
  gate: Pick<OwnPaymentGate, 'begin'> = ownPayments,
  limits: Limits = { maxMs: SEAL_FIRST_MAX_MS, askMs: SEAL_ASK_MS, restMs: SEAL_REST_MS },
  clock: { now: () => number; set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void } = {
    now: () => Date.now(),
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  },
) => {
  type Hold = { end: () => void; timer: unknown };
  const held = new Map<string, Hold>();
  /** When each site last took an unapproved hold. An approval clears it. */
  const asked = new Map<string, number>();
  const drop = (site: string, h: Hold): void => {
    if (held.get(site) !== h) return;
    held.delete(site);
    clock.clear(h.timer);
    h.end();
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
        release(site);
        asked.delete(site);
        return take(site, limits.maxMs);
      }
      const last = asked.get(site);
      if (held.has(site) || (last !== undefined && clock.now() - last < limits.restMs)) return () => undefined;
      asked.set(site, clock.now());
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
