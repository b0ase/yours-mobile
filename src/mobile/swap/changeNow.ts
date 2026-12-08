/**
 * Swap other coins into BSV (owner, 8 Dec 2026): a plain link to ChangeNOW's own site. bWalletX does not arrange,
 * run, check or earn from a swap: no in-app swap flow, no proxy, no partner or referral id, no commission. The link
 * carries only the coin pair, never the user's address or anything else about them; they copy their own BSV address
 * and paste it on ChangeNOW. bWalletX only (SWAP_ENABLED, storeBuild.ts): a store build shows no swap card.
 *
 * Old in-app swap links (www.bwallet.space/swap?…, bwalletx://swap?…, /exchange/swap?…, an extension #/swap?… hash)
 * still open the app on the card: nothing in them is read. Pure (no Capacitor), unit-tested in changeNow.test.ts.
 */

/** ChangeNOW's own exchange page, BTC → BSV preselected. No affiliate, partner or referral parameter, ever. */
export const CHANGENOW_SWAP_URL = 'https://changenow.io/exchange?from=btc&to=bsv';

export const SWAP_LINK_TITLE = 'Swap other coins into BSV on ChangeNOW';
export const SWAP_LINK_SUB = 'Opens ChangeNOW’s own site';
export const SWAP_COPY_LABEL = 'Copy my BSV address';
export const SWAP_DISCLAIMER = 'ChangeNOW is a separate service. bWalletX doesn’t run, check or earn from swaps.';

/** Where the card lives: Exchange › Swap. Old swap links land here, with nothing from the link carried over. */
export const SWAP_CARD_ROUTE = '/m/exchange/swap';

const LINK_HOSTS = new Set(['www.bwallet.space', 'bwallet.space']);

/** An old in-app swap link (universal link or bwalletx://swap), whatever its query; false for anything else. */
export const isOldSwapLink = (link: string | null | undefined): boolean => {
  if (!link || link.length > 2048) return false;
  try {
    const u = new URL(link);
    return (
      (u.protocol === 'https:' && LINK_HOSTS.has(u.host) && u.pathname === '/swap') ||
      (u.protocol === 'bwalletx:' && (u.host === 'swap' || u.pathname.replace(/^\/+/, '') === 'swap'))
    );
  } catch {
    return false;
  }
};

/** Extension form: an .html page with a #/swap or #/swap?… hash. */
export const isOldExtensionSwapLink = (pathname: string, hash: string): boolean =>
  /\.html$/i.test(pathname) && /^#\/swap(?:\?.*)?$/.test(hash);
