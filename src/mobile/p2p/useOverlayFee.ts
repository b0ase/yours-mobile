import { useEffect, useState } from 'react';
import type { OneSatContext } from '@1sat/actions';
import { overlayFeePerOutput } from '../sell/sellActions';

/**
 * A token's indexing (overlay) fee per output for a buy sheet: undefined while it loads, null when there is none or no
 * token (an NFT). The sheet shows it, adds it to the total and passes it as maxOverlayFee, so the wallet never pays
 * more than the sheet showed (b-Aware 878; the same as TradeView). Keep the buy button off while it is undefined.
 */
export function useOverlayFee(ctx: OneSatContext, tokenId: string | null | undefined): number | null | undefined {
  const [fee, setFee] = useState<{ tokenId: string; sats: number | null } | null>(null);
  useEffect(() => {
    if (!tokenId) return;
    let live = true;
    void overlayFeePerOutput(ctx, tokenId)
      .catch(() => null)
      .then((sats) => live && setFee({ tokenId, sats }));
    return () => {
      live = false;
    };
  }, [ctx, tokenId]);
  if (!tokenId) return null;
  return fee?.tokenId === tokenId ? fee.sats : undefined;
}
