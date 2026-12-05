import { Wallet, Store, LayoutGrid, Music, Newspaper, MessageCircle } from 'lucide-react';
import Menu, { type BottomMenuProps } from '../../components/BottomMenu';
import { useServiceContext } from '../../hooks/useServiceContext';
import { usePendingIndexing } from '../tokens/pendingIndexing';
import { indexingEnabled, marketLabel } from '../storeBuild';
import { asMenuItem, TAB_TAP, tabFor, visibleTabs } from './tabs';
import { useMarketAllowed } from '../region/useRegion';
import { usePhoneLayout } from '../phone/flag';
import { WIDE_ON } from '../wide/flag';
import { onTabRetap } from './tabRetap';
import { badgeLabel, badgeText, walletBadgeLabel } from './tabBadges';
import { useTabBadges } from './useTabBadges';

/**
 * Mobile swap for BottomMenu's export (vite.config.mobile.ts). Always five tabs:
 * Wallet · Market · Apps · Feed · Chat, with Media in Market's slot where Market is gated (store build, UK).
 * Settings lives in the account drawer. Reuses upstream's Menu item.
 */
const TAB_INFO: Record<string, { label: string; icon: typeof Wallet }> = {
  bsv: { label: 'Wallet', icon: Wallet },
  market: { label: marketLabel(), icon: Store },
  media: { label: 'Media', icon: Music },
  browser: { label: 'Apps', icon: LayoutGrid },
  feed: { label: 'Feed', icon: Newspaper },
  chat: { label: 'Chat', icon: MessageCircle },
};

export type { BottomMenuProps };
export default Menu;

export const BottomMenu = ({ selected, handleSelect, theme }: BottomMenuProps) => {
  const phone = usePhoneLayout();
  // UK gate (region/region.ts), fail closed while the lookup runs: Media takes the Exchange tab's slot for a
  // restricted visitor. Always five tabs (tabs.ts TAB_COUNT): a gate swaps a tab, it never drops one.
  const market = useMarketAllowed();
  const active = tabFor(selected, market);
  const shown = visibleTabs(market);
  const tabs = shown.map((id) => ({ id, ...TAB_INFO[id] }));
  // Own tokens whose room isn't set up (or 1Sat hasn't seen yet): count on the Wallet tab.
  const { apiContext, chromeStorageService } = useServiceContext();
  // Includes tokens whose Wallet card got "Not now": the badge and the token-row chip stay (RB, 5 Dec 2026).
  const pending = usePendingIndexing(
    apiContext,
    chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress,
    { includeDismissed: true },
  ).length;
  // Unread on Chat and Feed (tabBadges.ts). Wallet keeps only its rooms-to-set-up count: new tokens show in bMail.
  const unread = useTabBadges();
  const count = (id: string) => (id === 'chat' ? unread.chat : id === 'feed' ? unread.feed : 0);
  // Phone layout test switch on: the dock (phone/PhoneShell.tsx) replaces this bar.
  if (phone || WIDE_ON) return null;
  return (
    <>
      <div
        data-bw-bottom-nav
        className="flex items-center w-full absolute bottom-0 z-[100]"
        style={{
          height: '3.75rem',
          backgroundColor: theme.color.component.bottomMenuBackground,
          borderTop: '1px solid #1C1C1E',
        }}
      >
        {tabs.map((t) => (
          <Menu
            key={t.id}
            label={t.label}
            theme={theme}
            icon={t.icon}
            onClick={() => {
              const again = active === t.id;
              handleSelect(asMenuItem(t.id));
              // Re-tapping the lit tab (e.g. from Media or the b agent) must still navigate back to it.
              window.dispatchEvent(new CustomEvent(TAB_TAP, { detail: t.id }));
              // Already on this tab: back to the top, or refresh when at the top (tabRetap.ts).
              if (again) onTabRetap();
            }}
            isSelected={active === t.id}
            ariaLabel={
              t.id === 'bsv' && pending && indexingEnabled()
                ? walletBadgeLabel(t.label, pending)
                : badgeLabel(t.label, count(t.id))
            }
            badge={
              t.id === 'bsv' && pending && indexingEnabled() ? String(pending) : badgeText(count(t.id)) || undefined
            }
          />
        ))}
      </div>
    </>
  );
};
