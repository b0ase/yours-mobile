import { lazy, Suspense, useEffect, useMemo, useRef } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useIdentity } from '../../hooks/useIdentity';
import { useAccountNames } from '../names/accountNames';
import { usePrefs } from '../settings/usePrefs';
import { loadSession } from '../chat/api';
import { mentionNames } from './notify';
import { startBook } from '../book/store';
import { SYNC_EVENT } from '../accountSync/state';
import { startNotify, stopNotify } from './engine';
import { startOpenedNotices } from './openedNotices';
import { useOpenAccount } from './useNotifyItems';
import { useSnackbar } from '../../hooks/useSnackbar';
import { startPots, stopPots } from '../pots/potsEngine';
import { startAccountSync, stopAccountSync } from '../accountSync/start';
import { PAY_STREAM_ENABLED, SCAMCITY_DROPS_ENABLED } from '../storeBuild';
import { linkAuthorAtUnlock } from '../feed/authorBinding';

/** Scam City drops checker (drops/DropsHost.tsx): not even in the bundle unless the flag is on. */
const DropsHost = SCAMCITY_DROPS_ENABLED ? lazy(() => import('../drops/DropsHost')) : null;
/** Names sent to this wallet: one Accept / Deny sheet per offer (names/NameOffersHost.tsx). */
const NameOffersHost = lazy(() => import('../names/NameOffersHost'));
/** More than one payment of a standing order is due: which are paid (pots/BillsDueHost.tsx). */
const BillsDueHost = lazy(() => import('../pots/BillsDueHost'));

/**
 * App-wide, renders nothing: keeps the notification poller (engine.ts) running for the unlocked
 * account with its current addresses, BAP id, names and Twetch id. Mounted next to CallScreen
 * (vite.config.mobile.ts), which App renders only while unlocked.
 */
const NotifyEngine = () => {
  const { apiContext, isLocked, chromeStorageService } = useServiceContext();
  const account = chromeStorageService?.getCurrentAccountObject?.()?.account;
  const a = account?.addresses;
  const identity = useIdentity(apiContext, chromeStorageService);
  const { paymail, handle } = useAccountNames(a?.identityAddress, '', '', false);
  const [prefs] = usePrefs();
  const addresses = useMemo(
    () => [a?.identityAddress, a?.bsvAddress, a?.ordAddress].filter((x): x is string => !!x),
    [a?.identityAddress, a?.bsvAddress, a?.ordAddress],
  );
  const chatHandle = loadSession()?.handle ?? null;
  const names = useMemo(
    () => mentionNames([paymail, handle, chatHandle, identity.profile.name]),
    [paymail, handle, chatHandle, identity.profile.name],
  );
  useEffect(() => {
    if (isLocked || !apiContext?.wallet || !addresses.length) return stopNotify();
    startNotify({
      addresses,
      bapId: identity.bapId,
      names,
      twetchUserId: prefs.twetchUserId || null,
      ctx: apiContext,
    });
  }, [apiContext, isLocked, addresses, identity.bapId, names, prefs.twetchUserId]);
  useEffect(() => stopNotify, []);
  const { addSnackbar } = useSnackbar();
  const openAccount = useOpenAccount();
  // Started again only for another account: a restart in the middle would leave a note unsaid.
  const say = useRef(addSnackbar);
  useEffect(() => void (say.current = addSnackbar), [addSnackbar]);
  useEffect(() => {
    if (!openAccount) return;
    return startOpenedNotices(chrome.storage as never, openAccount, (text) => say.current(text, 'info'));
  }, [openAccount]);
  // Feed-author binding (feed/authorBinding.ts): once the wallet is unlocked, and again when the account changes,
  // link an account that has posted to its $name. Never while locked; fire-and-forget, so unlock never waits on it.
  const identityAddress = a?.identityAddress;
  useEffect(() => {
    if (isLocked || !apiContext?.wallet || !identityAddress) return;
    linkAuthorAtUnlock(apiContext, identityAddress);
  }, [apiContext, isLocked, identityAddress]);
  // The address book: one for the person, whichever account is open (book/store.ts). Again when an account is added
  // or the main account of account syncing changes.
  useEffect(() => {
    if (isLocked || !chromeStorageService || !identityAddress) return;
    const open = () =>
      void startBook(chromeStorageService).catch((e) => console.warn('[address book] could not be opened', e));
    open();
    window.addEventListener(SYNC_EVENT, open);
    return () => window.removeEventListener(SYNC_EVENT, open);
  }, [isLocked, chromeStorageService, identityAddress]);
  // Pots: pay standing orders that are due on open / resume (pots/payDue.ts).
  useEffect(() => {
    if (isLocked || !chromeStorageService) return stopPots();
    startPots({ store: chromeStorageService });
  }, [isLocked, chromeStorageService]);
  useEffect(() => stopPots, []);
  // Accounts kept on all the user's devices (accountSync/engine.ts). Off unless they turned it on.
  useEffect(() => {
    if (isLocked || !chromeStorageService) return stopAccountSync();
    startAccountSync(chromeStorageService);
  }, [isLocked, chromeStorageService]);
  useEffect(() => stopAccountSync, []);
  // Pay-per-second streaming: sweep any session key a closed page left funded (media/stream/session.ts).
  useEffect(() => {
    const wallet = apiContext?.wallet;
    if (!PAY_STREAM_ENABLED || isLocked || !wallet) return;
    void import('../media/stream/session')
      .then((s) => (s.listSessions().length ? s.recoverSessions(wallet) : null))
      .catch((e) => console.warn('[bmusic] session recovery failed', e));
  }, [apiContext, isLocked]);
  if (isLocked) return null;
  return (
    <Suspense fallback={null}>
      {apiContext?.wallet && <NameOffersHost />}
      <BillsDueHost />
      {DropsHost && <DropsHost />}
    </Suspense>
  );
};

export default NotifyEngine;
