import './utils/abortSignalPolyfill'; // AbortSignal.timeout / any on iOS 15 (utils/abortTimeout.ts): before anything else
import { installWocLimiter } from './services/wocLimiter';
import { Buffer } from 'buffer';
import process from 'process';
import { useState, useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { SweepApp, configureServices, type LegacyKeys } from '@1sat/sweep-ui';
import { createCWI, OneSatServices } from '@1sat/wallet-browser';
import { createContext } from '@1sat/actions';
import { decrypt } from './utils/crypto';
import { cancelOwnedOrdLockListings } from './utils/cancelOrdLockListings';
import { BetaGate } from './mobile/sweep/BetaGate';
import './sweep-tab.css';
import { guardGround } from './pages/requests/ground';
import { BPulse } from './components/BPulse';
import { makeResilientTransport } from './utils/resilientChromeTransport';
import { createAccountWatch } from './mobile/account/accountWatch';
import { IS_EXTENSION } from './mobile/extension';

// WhatsOnChain requests share the app's one ~3/s budget (services/wocLimiter.ts).
installWocLimiter();
global.Buffer = Buffer;
global.process = process;
window.Buffer = Buffer;

const SERVICES_BASE_URL = 'https://api.1sat.app';

function SweepTab() {
  const [keys, setKeys] = useState<LegacyKeys | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // What is swept here goes to the account this page was opened for, never to one switched to since.
  const [watch] = useState(createAccountWatch);
  const [wallet] = useState(() =>
    createCWI(
      makeResilientTransport(undefined, undefined, IS_EXTENSION ? watch : undefined) as Parameters<typeof createCWI>[0],
    ),
  );

  useEffect(() => {
    configureServices(SERVICES_BASE_URL);
    const stop = watch.watch(chrome.storage.onChanged as never);

    chrome.storage.local.get(null, async (storage) => {
      try {
        watch.started(storage.selectedAccount as string | undefined);
        watch.setLocked(false);
        // Check for an externally-provided WIF (e.g. from Sweep Private Key in Tools)
        const sessionData = await chrome.storage.session.get('sweepExternalWif');
        const externalWif = sessionData.sweepExternalWif as string | undefined;
        if (externalWif) {
          // Clear it immediately so it doesn't persist
          chrome.storage.session.remove('sweepExternalWif');
          setKeys({ payPk: externalWif, ordPk: externalWif });
          setLoading(false);
          return;
        }

        // Otherwise, load legacy keys from the current account
        const { accounts, selectedAccount, isLocked } = storage;

        // passKey lives in session storage (memory-only), not local storage
        const session = await chrome.storage.session.get('passKey');
        const passKey = session.passKey as string | undefined;

        if (isLocked || !passKey) {
          setError('Wallet is locked. Please unlock your wallet and try again.');
          setLoading(false);
          return;
        }

        if (!accounts || !selectedAccount) {
          setError('No account found.');
          setLoading(false);
          return;
        }

        const account = accounts[selectedAccount];
        if (!account?.encryptedKeys) {
          setError('No encrypted keys found.');
          setLoading(false);
          return;
        }

        const decrypted = JSON.parse(await decrypt(account.encryptedKeys, passKey));
        if (!decrypted.walletWif && !decrypted.ordWif) {
          setError('No legacy keys found in this account.');
          setLoading(false);
          return;
        }

        setKeys({
          payPk: decrypted.walletWif,
          ordPk: decrypted.ordWif,
          identityPk: decrypted.identityWif || undefined,
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load keys');
      }
      setLoading(false);
    });
    return stop;
  }, [watch]);

  // OPL-4696: cancel wallet-owned OrdLock listings once when sweep tab unlocks.
  // Hooks must run unconditionally (before early returns).
  useEffect(() => {
    if (loading || error || !keys) return;
    let cancelled = false;
    (async () => {
      try {
        const services = new OneSatServices('main');
        const apiContext = createContext(wallet, { chain: 'main', services, isBaseWallet: false });
        if (cancelled) return;
        const res = await cancelOwnedOrdLockListings(apiContext, {
          sessionKey: 'sweep-tab-load',
        });
        if (res.cancelled > 0) {
          console.log('[sweep-tab] auto-cancelled OrdLock listings', res);
        }
      } catch (err) {
        console.warn('[sweep-tab] OrdLock auto-cancel failed (continuing)', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loading, error, keys, wallet]);

  if (loading) {
    return (
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: '#a1a1aa' }}
      >
        <BPulse size={40} />
      </div>
    );
  }

  if (error) {
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          color: '#ef4444',
          textAlign: 'center',
          padding: '2rem',
        }}
      >
        {error}
      </div>
    );
  }

  if (!keys) return null;

  // Beta (15 Oct 2026): one-tap "start small" notice before the sweep UI.
  return (
    <BetaGate>
      <SweepApp legacyKeys={keys} wallet={wallet} sweepOnly />
    </BetaGate>
  );
}

guardGround();
const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
ReactDOM.createRoot(root).render(<SweepTab />);
