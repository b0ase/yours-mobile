import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { PublicKey } from '@bsv/sdk';
import { useServiceContext } from '../../hooks/useServiceContext';
import { onSessionReset } from '../../utils/sessionCaches';
import { onMinted } from '../mint/mint';
import { READERS } from './readers';
import { EMPTY, MintedStore } from './store';
import type { MintedItem, ReadWallet } from './types';

/** Coming back from bSheetsX or bWriterX, a new save may be waiting. Not asked more often than this. */
const REFRESH_MS = 10_000;
const TRIES = 5;

export function useMinted() {
  const { apiContext, chromeStorageService, isLocked, isSwitchingAccount } = useServiceContext();
  const account =
    isLocked || isSwitchingAccount
      ? ''
      : (chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ?? '');
  const wallet = apiContext.wallet;
  const [store] = useState(
    () =>
      new MintedStore(READERS, async (who) => {
        const { publicKey } = await wallet.getPublicKey({ identityKey: true });
        return PublicKey.fromString(publicKey).toAddress() === who;
      }),
  );
  const [tries, setTries] = useState(0);
  const reload = useCallback(() => {
    setTries(0);
    void store.load(wallet as ReadWallet, account);
  }, [store, wallet, account]);

  useEffect(() => {
    reload();
    let at = Date.now();
    const back = () => {
      if (document.visibilityState !== 'visible' || Date.now() - at < REFRESH_MS) return;
      at = Date.now();
      reload();
    };
    const offs = [onMinted(reload), onSessionReset(() => store.clear())];
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    return () => {
      offs.forEach((off) => off());
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
      store.clear();
    };
  }, [reload, store]);

  const get = useCallback(() => (account ? store.snapshot(account) : EMPTY), [store, account]);
  const snap = useSyncExternalStore(store.subscribe, get, get);
  // Just after a switch the wallet can still be on the account before: ask again shortly, a few times.
  useEffect(() => {
    if (snap.phase !== 'wrong' || tries >= TRIES) return;
    const t = setTimeout(() => {
      setTries((n) => n + 1);
      void store.load(wallet as ReadWallet, account);
    }, 1500);
    return () => clearTimeout(t);
  }, [snap.phase, tries, store, wallet, account]);

  const want = useCallback((items: MintedItem[]) => store.want(items), [store]);
  return useMemo(
    () => ({ ...snap, account, locked: isLocked, gaveUp: snap.phase === 'wrong' && tries >= TRIES, reload, want }),
    [snap, account, isLocked, tries, reload, want],
  );
}
