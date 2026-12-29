/**
 * `window.CWI.swap.offer / accept` from bChatX (owner "money-ok atomic swap", 27 Oct 2026). Validates the site's
 * params, then runs mobile/p2p/swap/swapActions.ts with the wallet's own approval sheet (`ask`). Pure over deps so
 * it is unit-tested in swapSite.test.ts.
 */
import { USER_DENIED_CODE, isUserDenied } from './userDenied';
import type { OneSatContext } from '@1sat/actions';
import { SwapError, validTerms, type SwapOffer, type SwapTerms } from '../mobile/p2p/swap/swap';
import {
  acceptSwap,
  offerSwap,
  releaseSwap,
  type Ask,
  type RateQuote,
  type ReservationStore,
  type SwapStore,
} from '../mobile/p2p/swap/swapActions';
import { SWAP_ACCEPT_ACTION, SWAP_OFFER_ACTION, SWAP_RELEASE_ACTION, cleanHandle, isSwapOrigin } from './swapAction';
import { siteFundsText } from './siteActionError';

export { isSwapAction, isSwapOrigin } from './swapAction';

export type SwapSiteDeps = {
  ctx: OneSatContext;
  quote: () => Promise<RateQuote | undefined>;
  ask: Ask;
  store: SwapStore;
  /** Token outputs held for open offers (swapActions SwapReservation). */
  reservations?: ReservationStore;
};

/** Every swap.offer / accept answers within this (bChatX logs 30 Oct 2026: an offer that never returned). */
export const SWAP_CALL_LIMIT_MS = 5 * 60 * 1000;
export const SWAP_CALL_TIMED_OUT = {
  offer: 'Timed out: the wallet did not finish the offer. Nothing was signed for the buyer. Try again',
  accept: 'Timed out: the wallet did not finish in time. Check your Activity before trying again',
};
export type SwapSiteResult = { success: true; data: unknown } | { success: false; error: string; code: string };

const bad = (error: string): SwapSiteResult => ({ success: false, error, code: 'BAD_REQUEST' });

const asTerms = (p: Record<string, unknown>): SwapTerms | null => (validTerms(p.terms) ? (p.terms as SwapTerms) : null);

export async function runSiteSwap(
  action: string,
  origin: string | undefined,
  params: unknown,
  deps: () => Promise<SwapSiteDeps>,
  limitMs = SWAP_CALL_LIMIT_MS,
): Promise<SwapSiteResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<SwapSiteResult>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          success: false,
          error: action === SWAP_ACCEPT_ACTION ? SWAP_CALL_TIMED_OUT.accept : SWAP_CALL_TIMED_OUT.offer,
          code: 'TIMEOUT',
        }),
      limitMs,
    );
  });
  try {
    return await Promise.race([runSwap(action, origin, params, deps), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function runSwap(
  action: string,
  origin: string | undefined,
  params: unknown,
  deps: () => Promise<SwapSiteDeps>,
): Promise<SwapSiteResult> {
  if (!isSwapOrigin(origin)) return { success: false, error: 'Swaps are only available in bChatX', code: 'ORIGIN' };
  const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
  if (action === SWAP_RELEASE_ACTION) {
    if (typeof p.ref !== 'string' || !/^[\w.:-]{1,100}$/.test(p.ref)) return bad('ref missing');
    try {
      const d = await deps();
      if (!d.reservations) return { success: true, data: { released: false } };
      return { success: true, data: { released: await releaseSwap(d.ctx, d.reservations, p.ref) } };
    } catch (e) {
      const code = isUserDenied(e) ? USER_DENIED_CODE : 'ERROR';
      return { success: false, error: e instanceof Error ? e.message : String(e), code };
    }
  }
  const terms = asTerms(p);
  if (!terms) return bad('terms must be { ref, docHash, tokenId, amount, priceUsd | priceSats }');
  if (action === SWAP_ACCEPT_ACTION && (!p.offer || typeof p.offer !== 'object')) return bad('offer missing');
  try {
    const d = await deps();
    let quote: RateQuote | undefined;
    try {
      quote = await d.quote();
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e), code: 'NO_RATE' };
    }
    if (!quote)
      return {
        success: false,
        error: "Couldn't get the BSV price. Check your connection and try again",
        code: 'NO_RATE',
      };
    // The other party's $handle, shown on the sheet with the private-agreement line. Display only: never a check.
    // bChatX's room terms carry seller and buyer (bit-sign prepare-doc trade.terms); an explicit counterparty wins.
    const named = terms as SwapTerms & { seller?: unknown; buyer?: unknown };
    const counterparty =
      cleanHandle(p.counterparty) ?? cleanHandle(action === SWAP_OFFER_ACTION ? named.buyer : named.seller);
    if (action === SWAP_OFFER_ACTION) {
      const offer = await offerSwap(d.ctx, { terms, quote, ask: d.ask, reservations: d.reservations, counterparty });
      return { success: true, data: { offer } };
    }
    if (action === SWAP_ACCEPT_ACTION) {
      const r = await acceptSwap(d.ctx, {
        offer: p.offer as SwapOffer,
        terms,
        quote,
        ask: d.ask,
        store: d.store,
        counterparty,
      });
      return { success: true, data: r };
    }
    return bad('unknown swap call');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      success: false,
      error: siteFundsText(msg),
      // Denied: the unlock window was closed before the swap's own sheet.
      code: isUserDenied(e)
        ? USER_DENIED_CODE
        : e instanceof SwapError && /declined/.test(msg)
          ? 'USER_REFUSED'
          : /^Timed out/.test(msg)
            ? 'TIMEOUT'
            : 'ERROR',
    };
  }
}
