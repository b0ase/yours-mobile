/**
 * The tiny, dependency-free part of `window.CWI.swap` (services/swapSite.ts): message types and the sites allowed to
 * ask. Page scripts (inject.js) and content scripts import this, never the swap code.
 */
export const SWAP_OFFER_ACTION = 'bwxSwapOffer';
export const SWAP_ACCEPT_ACTION = 'bwxSwapAccept';
/** The room voided an open offer (rejected, countered, expired): put the held token output back. No sheet. */
export const SWAP_RELEASE_ACTION = 'bwxSwapRelease';
export const isSwapAction = (type: unknown): boolean =>
  type === SWAP_OFFER_ACTION || type === SWAP_ACCEPT_ACTION || type === SWAP_RELEASE_ACTION;

/**
 * First party only (owner, 27 Oct 2026): bChatX rooms. Exact origins; previews never get swaps.
 * chat.bwalletx.com is the same bChatX app on our private domain (added 28 Oct 2026 for the owner's swap test room).
 */
export const SWAP_ORIGINS: readonly string[] = [
  'https://www.bchatx.com',
  'https://bchatx.com',
  'https://chat.bwalletx.com',
];
export const isSwapOrigin = (origin: unknown): boolean => typeof origin === 'string' && SWAP_ORIGINS.includes(origin);

/** A $handle a swap sheet may show: letters, digits and . _ - only (it comes from the room, so it is checked). */
export const cleanHandle = (h: unknown): string | undefined => {
  if (typeof h !== 'string') return undefined;
  const t = h.trim().replace(/^\$/, '');
  return /^[\w.-]{1,64}$/.test(t) ? t : undefined;
};

/** The wallet's own pages only (background.ts): which private offers this device holds, and withdraw one. */
export const PRIVATE_OFFER_HELD = 'PRIVATE_OFFER_HELD';
export const PRIVATE_OFFER_WITHDRAW = 'PRIVATE_OFFER_WITHDRAW';

/** The seller's button for an open private offer (owner, 5 Dec 2026). */
export const WITHDRAW_OFFER_LABEL = "Withdraw offer (moves the tokens back to you so the old offer can't be used)";

/**
 * Telling the room (bit-sign #846, lib/offer-withdraw.ts): after the self-send, the seller's wallet signs this exact
 * text with its identity key (the contract's terms.sellerKey), BRC-43 protocol [2,'bwx offer withdraw'], keyID '1',
 * counterparty 'anyone', DER hex. The room verifies it and shows "Offer withdrawn" instead of an open offer.
 */
export const WITHDRAW_SIGN_PROTOCOL: [2, string] = [2, 'bwx offer withdraw'];
export const WITHDRAW_SIGN_KEY_ID = '1';
export const withdrawProofMessage = (ref: string, txid: string): string =>
  ['bwx-offer', 'v1', 'withdrawn', `ref=${ref}`, `txid=${String(txid).toLowerCase()}`].join('|');

/**
 * What withdrawSwap (mobile/p2p/swap/swapActions.ts) answers. `signature` is the room proof above (hex); missing only
 * when the wallet could not sign it, and then the room shows the offer until it expires (the chain still refuses it).
 */
export type WithdrawResult =
  | { withdrawn: true; txid: string; signature?: string }
  | { withdrawn: false; alreadyCompleted: boolean };

/** The fee a withdraw message carries (what the confirm step showed); null when missing or not whole sats ≥ 0. */
export const confirmedWithdrawFee = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

/**
 * The Withdraw message, carrying the indexer fee the confirm step showed as the most the wallet pays. null while that
 * fee couldn't be read: the person hasn't seen a fee, so Withdraw stays blocked (b-Aware 15 Dec 2026). Pure.
 */
export const withdrawRequest = (
  ref: string,
  feeSats: number | null,
): { action: typeof PRIVATE_OFFER_WITHDRAW; ref: string; maxFeeSats: number } | null => {
  const maxFeeSats = confirmedWithdrawFee(feeSats);
  return maxFeeSats === null ? null : { action: PRIVATE_OFFER_WITHDRAW, ref, maxFeeSats };
};

/** The confirm step when the indexer fee couldn't be read: no Withdraw, only Try again. */
export const WITHDRAW_FEE_UNKNOWN_LINE =
  "Couldn't read the token indexer's fee for this withdraw, so it can't go yet. Nothing was sent.";

/** The tokens are back, but the room hasn't heard yet (it is retried the next time the room opens). */
export const WITHDRAWN_ROOM_PENDING_LINE = 'Withdrawn. The room will update shortly.';

/** The banner's line after a Withdraw tap. Pure (swapAction.test.ts). */
export const withdrawResultLine = (r: { success?: boolean; data?: unknown; error?: unknown } | null | undefined) => {
  if (!r?.success)
    return `Couldn't withdraw the offer: ${typeof r?.error === 'string' && r.error ? r.error : 'no answer'}`;
  const d = r.data as Partial<WithdrawResult> | undefined;
  if (d?.withdrawn === true)
    return "Offer withdrawn. The tokens are back in your wallet, so the old offer can't be used.";
  if (d && 'alreadyCompleted' in d && d.alreadyCompleted)
    return 'The other party already completed this offer, so there was nothing to withdraw.';
  return 'This device holds nothing for this offer.';
};
