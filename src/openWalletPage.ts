/**
 * Page side of `window.CWI.openWallet()` (services/openWalletSite.ts): a site's "Open wallet" button shows the
 * person their own wallet (the side panel, or the wallet's own window).
 *
 *   await window.CWI.openWallet() → { opened: 'panel' | 'popup' | 'window' }
 *
 * It takes no arguments: the page can't choose a page, a URL or a screen, only "open". It reveals nothing and moves
 * nothing, so there is no sheet. It must come from a tap on the page (content.ts) and is rate-limited (background).
 */
import { OPEN_WALLET_ACTION } from './services/openWalletAction';

export const attachOpenWallet = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.openWallet = () => transport(OPEN_WALLET_ACTION, {});
};
