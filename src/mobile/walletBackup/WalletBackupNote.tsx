/**
 * Home: told once that the wallet backs up (nothing leaves the device before that), and a warning after three days without
 * a good backup. Nothing while the feature is off.
 */
import { lazy, Suspense, useEffect, useState } from 'react';
import { useInPeek } from '../phone/pageEl';
import { listSubs, onPotsChange, saveSub } from '../pots/pots';
import { answerOnly, markNoticed, toldDeleted, toldKept } from './engine';
import { walletBackupAvailable } from './flag';
import {
  deletedWarning,
  errorText,
  homeWarning,
  keptWarning,
  movedWarning,
  NOTICE,
  ONLY_ASK,
  whichWarning,
} from './status';
import { useWalletBackup } from './useWalletBackup';
import { WalletBackupSheet } from './WalletBackup';

const PotsScreen = lazy(() => import('../pots/PotsScreen'));

/** On screen this long is shown. */
const SEEN_MS = 1_500;

const Note = () => {
  const { store, state, usbOn } = useWalletBackup();
  const offScreen = useInPeek();
  const [open, setOpen] = useState(false);
  const [pots, setPots] = useState(false);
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

  const [, redraw] = useState(0);
  useEffect(() => onPotsChange(() => redraw((x) => x + 1)), []);
  const subs = listSubs().filter((s) => s.status !== 'cancelled' && s.status !== 'ended');

  const [onlyBad, setOnlyBad] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  const answer = (yes: boolean) => {
    if (answering || !store) return;
    setAnswering(true);
    setOnlyBad(null);
    answerOnly({ store }, yes)
      .catch((e: unknown) => setOnlyBad(errorText(e)))
      .finally(() => setAnswering(false));
  };
  const deleted = deletedWarning(state);
  const kept = usbOn ? null : keptWarning(state);
  const moved = movedWarning(subs);
  const which = whichWarning(subs.filter((s) => s.status !== 'paused'));
  // One question at a time: which device pays comes first, and "the other one" answers this too.
  const only = ready && state.on && !!state.noticedAt && state.askOnly && subs.length > 0 && !which;
  const words = closed || !state.on ? null : first ? NOTICE : homeWarning(state, Date.now(), usbOn);
  return (
    <>
      {deleted && (
        <Row
          words={deleted}
          action={{ label: 'Settings', run: () => setOpen(true) }}
          onClose={() => void toldDeleted(store)}
        />
      )}
      {kept && <Row words={kept} onClose={() => void toldKept(store)} />}
      {only && (
        <Row
          words={onlyBad ? `${ONLY_ASK} ${onlyBad}` : ONLY_ASK}
          calm
          action={{ label: 'Yes', run: () => answer(true) }}
          other={{ label: 'No', run: () => answer(false) }}
        />
      )}
      {which && <Row words={which} action={{ label: 'Choose', run: () => setPots(true) }} />}
      {moved && (
        <Row
          words={moved}
          action={{ label: 'Open', run: () => setPots(true) }}
          onClose={() =>
            listSubs().forEach((s) => s.movedTo && saveSub({ ...s, movedTo: { ...s.movedTo, seen: true } }))
          }
        />
      )}
      {words && (
        <Row
          words={words}
          calm={first}
          action={{ label: first ? 'Settings' : 'See why', run: () => setOpen(true) }}
          onClose={() => setClosed(true)}
        />
      )}
      {pots && (
        <Suspense fallback={null}>
          <PotsScreen onClose={() => setPots(false)} />
        </Suspense>
      )}
      {open && <WalletBackupSheet onClose={() => setOpen(false)} />}
    </>
  );
};

const Row = ({
  words,
  calm,
  action,
  other,
  onClose,
}: {
  words: string;
  calm?: boolean;
  action?: { label: string; run: () => void };
  other?: { label: string; run: () => void };
  onClose?: () => void;
}) => (
  <div
    role={calm ? 'status' : 'alert'}
    data-testid="wallet-backup-note"
    className="mt-2 flex items-center gap-2 rounded-xl px-3 py-2"
    style={{ background: '#17191E', border: `1px solid ${calm ? '#2b2f36' : '#FDB022'}` }}
  >
    <span className="min-w-0 flex-1 text-xs text-white">{words}</span>
    {[action, other].map(
      (a) =>
        a && (
          <button
            key={a.label}
            type="button"
            onClick={a.run}
            className="shrink-0 border-0 bg-transparent p-1 text-xs font-bold"
            style={{ color: 'var(--bw-accent)' }}
          >
            {a.label}
          </button>
        ),
    )}
    {onClose && (
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="shrink-0 border-0 bg-transparent p-1 text-xs font-bold"
        style={{ color: '#98A2B3' }}
      >
        ✕
      </button>
    )}
  </div>
);

export const WalletBackupNote = () => (walletBackupAvailable() ? <Note /> : null);
