import { useCallback, useEffect, useState } from 'react';
import { TopNav } from '../../components/TopNav';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useSnackbar } from '../../hooks/useSnackbar';
import { openDappBrowser } from '../dappBrowser';
import { KYC_PAGE_URL } from '../kyc/config';
import { cachedKyc, importKycCertificate } from '../kyc/kycWallet';
import { useKyc } from '../kyc/useKyc';
import { BidxView, type BidxViewProps } from './BidxView';
import { addErrorText, addedText, BIDENTITYX_TRY_URL, bidxState } from './model';
import { forgetProofs, loadProofs, PROOF_LOG_KEY, type ProofEntry } from './proofLog';

type StorageEvents = {
  addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => void;
  removeListener: (fn: (changes: Record<string, unknown>, area: string) => void) => void;
};
const storageEvents = () =>
  (globalThis as { chrome?: { storage?: { onChanged?: StorageEvents } } }).chrome?.storage?.onChanged;

const useOnline = () => {
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const read = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', read);
    window.addEventListener('offline', read);
    return () => {
      window.removeEventListener('online', read);
      window.removeEventListener('offline', read);
    };
  }, []);
  return online;
};

/** Still going after SLOW_MS: say so and offer another go, instead of a spinner that never explains itself. */
const SLOW_MS = 8000;
const useSlow = (loading: boolean) => {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) return setSlow(false);
    const t = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(t);
  }, [loading]);
  return slow;
};

/** This account's share list, re-read whenever the background adds to it. */
const useProofs = (account: string) => {
  const [proofs, setProofs] = useState<ProofEntry[] | null>(null);
  const read = useCallback(() => {
    loadProofs(account).then(setProofs, () => setProofs([]));
  }, [account]);
  useEffect(() => {
    read();
    const on = (changes: Record<string, unknown>) => void (PROOF_LOG_KEY in changes && read());
    const events = storageEvents();
    events?.addListener(on);
    return () => events?.removeListener(on);
  }, [read]);
  return { proofs, read };
};

/**
 * bIDX (/m/bidx, every edition): the wallet's side of bidentityx.com. The ID check itself, its certificate and its
 * checks are kyc/ (Settings › Identity uses the same ones); this screen shows the card and who it was shown to.
 */
const BidxPage = () => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const { addSnackbar } = useSnackbar();
  const { identityKey, kyc, loading, failed, refresh } = useKyc();
  const current = chromeStorageService.getCurrentAccountObject().account;
  const account = current?.addresses?.identityAddress ?? '';
  // The account's own key from storage, so the card shows before the wallet has finished opening.
  const key = identityKey || current?.pubKeys?.identityPubKey || '';
  const { proofs, read } = useProofs(account);
  const online = useOnline();
  const slow = useSlow(loading);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<BidxViewProps['message']>(null);

  const open = (url: string) =>
    void openDappBrowser(url).catch(() => addSnackbar('Couldn’t open the page. Try again.', 'error'));

  const add = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const { text, next } = addedText(await importKycCertificate(apiContext), Date.now());
      setMessage({ text, next, tone: next === 'check' ? 'error' : 'ok' });
    } catch (e) {
      setMessage({ text: addErrorText(e, navigator.onLine !== false), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    // Own scroll container inside the app shell, as bTrust: room for the fixed top bar and the tab bar.
    <div
      className="w-full h-full overflow-y-auto"
      style={{ paddingTop: '3.5rem', paddingBottom: 'calc(var(--dock-h, 3.75rem) + 3rem)' }}
    >
      <TopNav />
      <BidxView
        state={bidxState({
          loading,
          failed,
          kyc,
          last: key ? cachedKyc(key) : null,
          nowMs: Date.now(),
        })}
        slow={slow}
        online={online}
        busy={busy}
        message={message}
        proofs={proofs}
        onCheck={() => open(KYC_PAGE_URL)}
        onAdd={() => void add()}
        onTry={() => open(BIDENTITYX_TRY_URL)}
        onRetry={() => void refresh()}
        onClear={() => void forgetProofs(account).then(read, () => addSnackbar('Couldn’t clear the list.', 'error'))}
      />
    </div>
  );
};

export default BidxPage;
