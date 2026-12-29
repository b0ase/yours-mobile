/**
 * CWI (Chrome Wallet Interface) - BRC-100 WalletInterface implementation
 * Re-exports from @1sat/wallet-remote for browser page context
 */

import type { WalletInterface } from '@bsv/sdk';
import { createCWI, CWIEventName } from '@1sat/wallet-browser';
import { replyError } from './services/userDenied';
import { attachSpendingAuthorization } from './spendingAuthPage';
import { attachMintPrivate } from './mintPrivatePage';
import { attachTwetch } from './twetchPage';
import { attachSwap } from './swapPage';
import { attachThemeOffer } from './themeOfferPage';
import { attachBalanceSummary } from './balanceSummaryPage';
import { attachCollectiblesSummary } from './collectiblesSummaryPage';
import { attachProveCollectible } from './collectibleProofPage';
import { attachOpenWallet } from './openWalletPage';

// Re-export for backwards compatibility
export { CWIEventName };

/**
 * Upstream's CustomEvent transport (the 'YoursRequest' page event), but a refusal by the user rejects with the
 * standard denial error (code ERR_PERMISSION_DENIED, services/userDenied.ts) instead of a bare Error.
 */
const transport = (action: string, params: unknown) =>
  new Promise((resolve, reject) => {
    const messageId = `${action}-${Date.now()}-${Math.random()}`;
    self.addEventListener(
      messageId,
      (e) => {
        const detail = (e as CustomEvent<{ success: boolean; data?: unknown; error?: string; code?: unknown }>).detail;
        if (detail.success) resolve(detail.data);
        else reject(replyError(detail));
      },
      { once: true },
    );
    self.dispatchEvent(new CustomEvent('YoursRequest', { detail: { messageId, type: action, params } }));
  });

// Create the CWI instance for browser pages (uses CustomEvent pattern)
export const CWI: WalletInterface = createCWI(transport as Parameters<typeof createCWI>[0]);
// bWalletX extension: streaming spending grants (services/streamGrants.ts, docs/STREAMING-PERMISSIONS.md).
attachSpendingAuthorization(CWI as unknown as Record<string, unknown>);
// bWalletX: wallet.mintPrivate (services/mintPrivateSite.ts).
attachMintPrivate(CWI as unknown as Record<string, unknown>, transport);
// bWalletX: window.CWI.twetch.{status, loginSign, buildPost, signRequest} (services/twetchSite.ts).
attachTwetch(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.swap.{offer, accept} (services/swapSite.ts): bChatX contract swaps, origin from Chrome.
attachSwap(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.theme.offer (services/themeOfferSite.ts): a family site offers its look, one sheet, origin from Chrome.
attachThemeOffer(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getBalanceSummary() (services/balanceSummary.ts): totals only, behind a read-only grant per site.
attachBalanceSummary(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getCollectiblesSummary() (services/collectiblesSummary.ts): NFTs by origin only, behind its own read-only grant.
attachCollectiblesSummary(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.proveCollectible() (services/collectibleProof.ts): the wallet signs that one collectible is held, for this site.
attachProveCollectible(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.openWallet() (services/openWalletSite.ts): a site's "Open wallet" tap shows the wallet, and with { toggle: true } closes it again; no sheet.
attachOpenWallet(CWI as unknown as Record<string, unknown>, transport);

// Inject CWI on window. In a sub-frame only once the content script says the background allowed this frame
// (https frame inside an https top; services/frameAccess.ts).
if (typeof window !== 'undefined') {
  const expose = () => {
    (window as unknown as { CWI: WalletInterface }).CWI = CWI;
  };
  if (window.top === window) expose();
  else self.addEventListener('bwalletx:frame-ok', expose, { once: true });
}
