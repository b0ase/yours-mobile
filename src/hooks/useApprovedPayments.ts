import { useMemo, useRef } from 'react';
import { newApproval, withApproval, type Paying } from '../services/approvalIds';
import { oneAtATime } from './useOneAtATime';

/**
 * For a screen with an approval sheet: one run at a time, and what a run pays carries the sheet's approval, so the
 * wallet pays it once even if it is asked twice (services/approvedOnce.ts). Use the context given back for everything
 * on the screen, and give `once` the approval the sheet confirmed with. A payment made without the sheet (one tap) gets one of its own.
 */
export const useApprovedPayments = <C extends { wallet: object }>(ctx: C) => {
  const paying = useRef<Paying>({ n: 0 });
  const apiContext = useMemo(() => (ctx?.wallet ? withApproval(ctx, paying.current) : ctx), [ctx]);
  const guard = useRef<ReturnType<typeof oneAtATime> | null>(null);
  guard.current ??= oneAtATime();
  const once = useRef(<T>(run: () => Promise<T> | T, approval?: string) =>
    guard.current!(async () => {
      Object.assign(paying.current, { approval: approval ?? newApproval(), n: 0 });
      try {
        return await run();
      } finally {
        paying.current.approval = undefined;
      }
    }),
  );
  return { apiContext, once: once.current };
};
