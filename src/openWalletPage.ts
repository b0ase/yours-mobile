/**
 * Page side of `window.CWI.openWallet()` (services/openWalletSite.ts): a site's "Open wallet" button shows the
 * person their own wallet (the side panel, or the wallet's own window).
 *
 *   await window.CWI.openWallet() → { opened: 'panel' | 'popup' | 'window' }
 *
 *   await window.CWI.openWallet({ toggle: true }) → the same, or { closed: true } when it was open in this window
 *     (services/walletToggle.ts). It stays open, and says so, while something in it waits for the person.
 *
 * The page can't choose a page, a URL or a screen, only "open", or "open, or close it again". It reveals nothing and moves
 * nothing, so there is no sheet. It must come from a tap on the page (content.ts) and is rate-limited (background).
 */
import { OPEN_WALLET_ACTION } from './services/openWalletAction';

export const attachOpenWallet = (
  target: Record<string, unknown>,
  transport: (action: string, params: unknown) => Promise<unknown>,
) => {
  target.openWallet = (o?: { toggle?: unknown }) =>
    transport(OPEN_WALLET_ACTION, o?.toggle === true ? { toggle: true } : {});
};
