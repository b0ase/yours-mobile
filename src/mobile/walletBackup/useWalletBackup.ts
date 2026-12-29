/** The backup's state, for a screen: drawn again when it changes. */
import { useEffect, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { BACKUP_EVENT, stateOf } from './state';

export const useWalletBackup = () => {
  const { chromeStorageService: store } = useServiceContext();
  const [, redraw] = useState(0);
  useEffect(() => {
    const again = () => redraw((n) => n + 1);
    window.addEventListener(BACKUP_EVENT, again);
    return () => window.removeEventListener(BACKUP_EVENT, again);
  }, []);
  const state = stateOf(store?.storage?.walletBackup);
  return { store, state, usbOn: !!store?.getUsbSecurity()?.enabled };
};
