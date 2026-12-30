import { useMemo, useSyncExternalStore } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { openAccountId } from '../../services/openedNotice';
import { seenBy, type NotifyItem } from './notify';
import { getItems, subscribeItems } from './store';

/** The account that is open now: '' while locked or changing account. */
export function useOpenAccount(): string {
  const { chromeStorageService, isLocked, isSwitchingAccount } = useServiceContext();
  if (isLocked || isSwitchingAccount) return '';
  return openAccountId(chromeStorageService?.getCurrentAccountObject?.() ?? {});
}

/**
 * The notification list as the open account sees it. Worked out while drawing, so another account's note is not there
 * from the first frame after a switch.
 */
export function useNotifyItems(): NotifyItem[] {
  const account = useOpenAccount();
  const all = useSyncExternalStore(subscribeItems, getItems, getItems);
  return useMemo(() => all.filter(seenBy(account)), [all, account]);
}
