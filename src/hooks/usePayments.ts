import { useRef } from 'react';
import { newApproval, withApproval } from '../services/approvalIds';

/**
 * For a screen that pays without the approval sheet (components/SendConfirmation.tsx has its own, useApprovedPayments):
 * a tip, a purchase, a drop. While the payment for `what` runs, asking for it again does nothing and gives undefined;
 * other things on the screen can be paid meanwhile. What it pays carries one approval, so the wallet pays it once too
 * (services/approvedOnce.ts). When it has ended, however it ended, the next one is a new payment.
 *
 * Pay with the context the run is given, never the screen's own.
 */
export const usePayments = <C extends { wallet: object }>(ctx: C) => {
  const running = useRef(new Set<string>());
  return async <T>(what: string, run: (ctx: C) => Promise<T> | T): Promise<T | undefined> => {
    if (running.current.has(what)) return undefined;
    running.current.add(what);
    try {
      return await run(ctx?.wallet ? withApproval(ctx, { approval: newApproval(), n: 0 }) : ctx);
    } finally {
      running.current.delete(what);
    }
  };
};
