/**
 * The tiny, dependency-free part of `window.CWI.openWallet()` (services/openWalletSite.ts): the message type only.
 * Page scripts (inject.js) and the content script import this, never the window code.
 */
export const OPEN_WALLET_ACTION = 'bwxOpenWallet';
export const isOpenWalletAction = (type: unknown): boolean => type === OPEN_WALLET_ACTION;
