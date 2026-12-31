/**
 * Buying a player's listing: a context for buyBsv21 whose createAction is checked (verify.ts verifyPurchaseArgs)
 * against what the buy sheet showed: the exact price to the seller, the token amount to our key, and fees no more
 * than shown. bCorp takes no fee on a trade (8 Dec 2026): the only extra output a buy may carry is a reward token's
 * index-fund fee (p2p/fundFee.ts, to GorillaPool) when the sheet showed it, plus the token's own overlay fee. Pass the SAME tokenId and outpoint strings to buyBsv21 (its receive key is derived from them).
 * checkedOrdinalPurchaseContext does the same for buyOrdinal (verifyOrdinalPurchaseArgs).
 *
 * Every Market / Exchange / agent buy goes through one of these: the listing's own script decides what the
 * wallet pays, so without the check the wallet would sign whatever the listing asks, not the price shown.
 */
import { BSV21_BASKET, OPNS_BASKET, ORDINALS_BASKET, type OneSatContext } from '@1sat/actions';
import { P1SAT_PROTOCOL } from '../../utils/onesatKeys';
import { BSV21 } from '@1sat/templates';
import { P2PKH, PublicKey } from '@bsv/sdk';
import { checkedServedFeeAddress, MAX_OVERLAY_FEE_PER_OUTPUT, OVERLAY_FEE_REFUSAL } from '../wallet/send/tokenFee';
import { checkedContext } from './checkedWallet';
import { verifyOrdinalPurchaseArgs, verifyPurchaseArgs } from './verify';
import { assertNotDirectoryOnly } from '../exchange/directoryOnly';

export type PurchaseShown = {
  tokenId: string;
  outpoint: string;
  amount: bigint;
  priceSats: number;
  /** Indexing fee shown on the sheet (sats). Default: the token's own fee per output (what buyBsv21 adds). */
  maxOverlayFee?: number;
  /** The fee output the sheet showed (only the 5% index-fund fee, to GorillaPool); default none. */
  fee?: { address: string; sats: number; required?: boolean } | null;
};

type Details = { status?: { fee_address?: string; fee_per_output?: number } };

export async function checkedPurchaseContext<C extends OneSatContext>(ctx: C, shown: PurchaseShown): Promise<C> {
  // Every in-app token buy comes through here: a directory-only token (exchange/directoryOnly.ts) is refused.
  assertNotDirectoryOnly(shown.tokenId);
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID: `${shown.tokenId}-${shown.outpoint}`,
    counterparty: 'self',
    forSelf: true,
  });
  const receiveScript = BSV21.transfer(shown.tokenId, shown.amount)
    .lock(new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()))
    .toHex();
  const details = await tokenDetails(ctx, shown.tokenId);
  // The indexer's fee address only if it is the token's own (review of b-Aware row 123); otherwise refused here.
  const feeAddress = checkedServedFeeAddress(shown.tokenId, details?.status?.fee_address);
  return checkedContext(ctx, (args) =>
    verifyPurchaseArgs(args, {
      tokenId: shown.tokenId,
      outpoint: shown.outpoint,
      amount: shown.amount,
      priceSats: shown.priceSats,
      receiveScript,
      basket: BSV21_BASKET,
      marketFee: shown.fee ?? null,
      feeAddress,
      // A sheet's shown fee is held to the same cap: it was read from the same indexer (b-Aware 878).
      maxOverlayFee: overlayFeeOf(
        shown.maxOverlayFee === undefined ? details : { status: { fee_per_output: shown.maxOverlayFee } },
      ),
    }),
  );
}

const tokenDetails = async (ctx: OneSatContext, tokenId: string): Promise<Details | null> => {
  const bsv21 = (ctx.services as unknown as { bsv21?: { getTokenDetails(id: string): Promise<unknown> } } | undefined)
    ?.bsv21;
  return bsv21 ? ((await bsv21.getTokenDetails(tokenId).catch(() => null)) as Details | null) : null;
};

/**
 * The indexer's fee for one token output, which a buy pays on top of the price. The indexer serves it at buy time, so
 * above MAX_OVERLAY_FEE_PER_OUTPUT it is refused, not paid (b-Aware 878): clamping would only fail at the indexer.
 */
export const overlayFeeOf = (d: Details | null): number => {
  const f = d?.status?.fee_per_output;
  if (typeof f !== 'number' || !(f > 0)) return 0;
  if (!Number.isSafeInteger(f) || f > MAX_OVERLAY_FEE_PER_OUTPUT) throw new Error(OVERLAY_FEE_REFUSAL);
  return f;
};

/** The overlay fee (sats) a buy of `tokenId` pays, capped as overlayFeeOf; 0 when the indexer can't be read. */
export const purchaseOverlayFee = async (ctx: OneSatContext, tokenId: string): Promise<number> =>
  overlayFeeOf(await tokenDetails(ctx, tokenId));

export type OrdinalPurchaseShown = {
  outpoint: string;
  priceSats: number;
};

/** buyOrdinal's context, checked against the sheet: seller's price and our ordinal only, no fee output at all. */
export async function checkedOrdinalPurchaseContext<C extends OneSatContext>(
  ctx: C,
  shown: OrdinalPurchaseShown,
): Promise<C> {
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID: shown.outpoint,
    counterparty: 'self',
    forSelf: true,
  });
  const receiveScript = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex();
  return checkedContext(ctx, (args) =>
    verifyOrdinalPurchaseArgs(args, {
      outpoint: shown.outpoint,
      priceSats: shown.priceSats,
      receiveScript,
      baskets: [ORDINALS_BASKET, OPNS_BASKET],
      marketFee: null,
    }),
  );
}
