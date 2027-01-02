import type { MenuItems } from '../../contexts/BottomMenuContext';
import { MARKET_PAGE_ENABLED } from '../storeBuild';

/**
 * Mobile tab ids. Upstream's MenuItems plus the mobile-only Market, Media, b (Ask b), Feed and Chat tabs; the
 * swapped useBottomMenu/BottomMenu understand all of them.
 * Upstream ids keep working: 'ords' opens Wallet on its NFTs view, 'media' the Media page,
 * 'tools' opens Settings › Tools, and 'browser' still opens the Apps page (no longer a bar tab: Apps is the
 * top-right button, TopNav bw-topnav-apps).
 * Settings is not on the bar; it opens from the account drawer (TopNav).
 */
export type MobileTab = MenuItems | 'market' | 'media' | 'askb' | 'feed' | 'chat';

/** The middle tab: the gold b, opening Ask b. */
export const ASK_B_TAB: MobileTab = 'askb';
export const ASK_B_ROUTE = '/m/ask-b';

/** Window event fired on every bottom-bar tap (useBottomMenu routes it even if the tab is already selected). */
export const TAB_TAP = 'bwallet:tab-tap';
/** Window event asking for a tab's screen without the bar being tapped: it goes there and resets nothing on it. */
export const TAB_SHOW = 'bwallet:tab-show';

/** Owner rule: the bottom bar always has five tabs. A gate swaps a tab for another one, it never drops it. */
export const TAB_COUNT = 5;

/** What would take the Market tab's place if it were ever gated: Media (music, video and NFTs you hold). */
export const MARKET_STAND_IN: MobileTab = 'media';

/**
 * Bottom bar order, left to right: Wallet · Market · b · Feed · Chat (RB, 9 Dec 2026). Wallet first and the default
 * tab; the gold b (Ask b) in the centre. The Exchange tab shows in every region (the UK gets the UK shape inside,
 * region.ts exchangeShape).
 */
// One app (RB, 9 Dec 2026): the same bar in every build, App Store and Play included.
export const TAB_ORDER: MobileTab[] = ['bsv', 'market', ASK_B_TAB, 'feed', 'chat'];

/**
 * The bar a visitor actually sees. `market` is the Market tab gate (useExchangeTab / exchangeTabShown): true in every
 * region and every build today. If it is ever false, Media takes the tab's slot, so the bar keeps five tabs.
 */
export const visibleTabs = (market: boolean, order: readonly MobileTab[] = TAB_ORDER): MobileTab[] =>
  market
    ? [...order]
    : order.map((t) => (t === 'market' ? MARKET_STAND_IN : t)).filter((t, n, all) => all.indexOf(t) === n);

export const asMenuItem = (tab: MobileTab) => tab as MenuItems;

/**
 * Go to a tab from a notification. Selecting a tab that is already the selected one changes nothing, so a page opened
 * over it (Notifications, Documents, Signed) would stay: TAB_SHOW routes that case. Not TAB_TAP: a tap on the bar also
 * closes the open room, or a half-filled Send form, and nobody tapped the bar.
 */
export const showTab = (tab: MobileTab, select: (tab: MobileTab) => void): void => {
  select(tab);
  try {
    window.dispatchEvent(new CustomEvent(TAB_SHOW, { detail: tab }));
  } catch {
    /* no window (tests) */
  }
};

/** Is this path already that tab's screen? A room has its own address under Chat's. */
export const onTabRoute = (path: string, route: string): boolean =>
  path === route || (route === '/m/chat' && path.startsWith(`${route}/`));

/** Ids that open Wallet on its NFTs (media) view instead of Tokens. */
export const opensWalletNfts = (selected: string | null) => selected === 'ords';

/** Which bottom-bar tab is lit for a selected id. */
export const tabFor = (selected: string | null, market: boolean = MARKET_PAGE_ENABLED): MobileTab => {
  switch (selected) {
    case 'tools':
    case 'settings':
      return 'settings';
    case 'market':
      return market ? 'market' : 'bsv';
    case 'media':
      // Lit only where Media is on the bar (in place of a gated Exchange); otherwise Media sits under Wallet.
      return visibleTabs(market).includes('media') ? 'media' : 'bsv';
    // 'browser' (Apps) is not on the bar any more: returned as-is, so no bar tab lights up on the Apps page.
    case 'browser':
    case 'askb':
    case 'feed':
    case 'chat':
      return selected;
    default:
      return 'bsv';
  }
};

/** Route for a selected id (mobile layout). Pass the effective market gate where the UK gate applies. */
export const routeFor = (selected: string | null, market: boolean = MARKET_PAGE_ENABLED): string | null => {
  switch (selected) {
    case 'bsv':
    case 'ords':
      return '/bsv-wallet';
    case 'media':
      return '/m/media';
    case 'market':
      return market ? '/m/exchange' : '/bsv-wallet';
    case 'browser':
      return '/browser';
    case 'askb':
      return ASK_B_ROUTE;
    case 'feed':
      return '/m/feed';
    case 'chat':
      return '/m/chat';
    case 'settings':
    case 'tools':
      return '/m/settings';
    default:
      return null;
  }
};
