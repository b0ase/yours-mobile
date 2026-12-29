/**
 * Home: told once that the wallet backs up (nothing leaves the device before that), and a warning after three days without
 * a good backup. Nothing while the feature is off.
 */
import { useEffect, useState } from 'react';
import { useInPeek } from '../phone/pageEl';
import { markNoticed } from './engine';
import { walletBackupAvailable } from './flag';
import { homeWarning, NOTICE } from './status';
import { useWalletBackup } from './useWalletBackup';
import { WalletBackupSheet } from './WalletBackup';

/** On screen this long is shown. */
const SEEN_MS = 1_500;

const Note = () => {
  const { store, state, usbOn } = useWalletBackup();
  const offScreen = useInPeek();
  const [open, setOpen] = useState(false);
  const [closed, setClosed] = useState(false);
  // Decided once: it stays up while this screen does, and is gone the next time.
  const [first, setFirst] = useState(false);
  const ready = !!store?.storage && !usbOn;
  const due = ready && state.on && !state.noticedAt;

  useEffect(() => {
    if (!due || offScreen) return;
    setFirst(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible')
        timer = setTimeout(() => void markNoticed({ store }).catch(() => undefined), SEEN_MS);
    };
    wait();
    document.addEventListener('visibilitychange', wait);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wait);
    };
  }, [due, offScreen, store]);

  const warning = homeWarning(state, Date.now(), usbOn);
  const words = closed || !state.on ? null : first ? NOTICE : warning;
  return (
    <>
      {words && (
        <div
          role={first ? 'status' : 'alert'}
          data-testid="wallet-backup-note"
          className="mt-2 flex items-center gap-2 rounded-xl px-3 py-2"
          style={{ background: '#17191E', border: `1px solid ${first ? '#2b2f36' : '#FDB022'}` }}
        >
          <span className="min-w-0 flex-1 text-xs text-white">{words}</span>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="shrink-0 border-0 bg-transparent p-1 text-xs font-bold"
            style={{ color: 'var(--bw-accent)' }}
          >
            {first ? 'Settings' : 'See why'}
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={() => setClosed(true)}
            className="shrink-0 border-0 bg-transparent p-1 text-xs font-bold"
            style={{ color: '#98A2B3' }}
          >
            ✕
          </button>
        </div>
      )}
      {open && <WalletBackupSheet onClose={() => setOpen(false)} />}
    </>
  );
};

export const WalletBackupNote = () => (walletBackupAvailable() ? <Note /> : null);
