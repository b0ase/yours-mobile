/** Settings › Backup: when it last worked, what is in it, older copies, and the switch. */
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, CloudUpload, X } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { Heading, Item, Line, Main, Plain } from '../accountSync/AccountSync';
import { accountNamesFor } from '../names/accountNames';
import { useBackClose } from '../backStack';
import type { CopyInfo } from './client';
import { acceptShrunk, backUpNow, bringBack, leftOut, olderCopies, turnOff, turnOn } from './engine';
import { walletBackupAvailable } from './flag';
import { BACKUP_EVENT, stateOf } from './state';
import {
  arrivedText,
  BACKUP_TITLE,
  countLines,
  dateText,
  errorText,
  leftOutText,
  LOCKED_LINE,
  NOT_IN_IT,
  shrunkText,
  statusLine,
  STOPPED_LINE,
} from './status';

const MUTED = '#98A2B3';
const RED = '#FDA29B';

const useWalletBackup = () => {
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

export const WalletBackupSheet = ({ onClose }: { onClose: () => void }) => {
  const { store, state, usbOn } = useWalletBackup();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [asking, setAsking] = useState(false);
  const [copies, setCopies] = useState<CopyInfo[] | null>(null);
  const [picked, setPicked] = useState<CopyInfo | null>(null);
  useBackClose(true, onClose);

  const act = useCallback(async (run: () => Promise<string | null>) => {
    setBusy(true);
    setMessage(null);
    try {
      const text = await run();
      if (text) setMessage({ text });
    } catch (e) {
      setMessage({ text: errorText(e), bad: true });
    } finally {
      setBusy(false);
    }
  }, []);

  const owner = (store?.getAllAccounts() ?? []).find((a) => a.addresses.identityAddress === state.owner?.address);
  const names = owner && accountNamesFor(owner.addresses.identityAddress, owner.name, '');
  const others = store?.storage?.accounts
    ? leftOut({ storage: store.storage, accounts: store.storage.accounts }, state)
    : 0;
  const shrunk = shrunkText(state);
  const good = state.shrunk?.good;

  const back = (n: number) =>
    act(async () => {
      const r = await bringBack({ store }, n);
      setPicked(null);
      setCopies(null);
      return arrivedText(r.arrived) ?? 'Everything in that backup is already here.';
    });
  const off = (deleteSaved: boolean) =>
    act(async () => {
      await turnOff({ store }, { deleteSaved });
      setAsking(false);
      setCopies(null);
      return null;
    });

  const older = picked ? (
    <>
      <Heading>Bring back {dateText(picked.at)}?</Heading>
      <Line>What was in that backup comes back, as it was then. Things you added since stay. {STOPPED_LINE}</Line>
      <Main label={busy ? 'Working…' : 'Bring back'} disabled={busy} onClick={() => void back(picked.n)} />
      <Plain label="Cancel" disabled={busy} onClick={() => setPicked(null)} />
    </>
  ) : copies ? (
    <>
      <Heading>Older backups</Heading>
      {copies.length === 0 && <Line>There are none yet.</Line>}
      {copies.map((c) => (
        <Item key={c.n} name={dateText(c.at)} right="Bring back" onClick={busy ? undefined : () => setPicked(c)} />
      ))}
    </>
  ) : (
    <Plain
      label="Older backups"
      disabled={busy}
      onClick={() =>
        void act(async () => {
          setCopies(await olderCopies({ store }));
          return null;
        })
      }
    />
  );

  const onView = (
    <>
      {shrunk && good !== undefined && (
        <div role="alert" className="flex flex-col gap-2">
          <Line color="#fff">{shrunk}</Line>
          <Main
            label={busy ? 'Working…' : 'Bring back the one before'}
            disabled={busy}
            onClick={() => void back(good)}
          />
          <Plain label="That's right, keep this one" disabled={busy} onClick={() => void acceptShrunk(store)} />
        </div>
      )}
      {names && <Line>Main account: {names.paymail || names.displayName || names.label || owner?.name}</Line>}
      {state.counts && (
        <>
          <Heading>What's in it</Heading>
          {countLines(state.counts).map((l) => (
            <Line key={l} color="#fff">
              {l}
            </Line>
          ))}
        </>
      )}
      {!!state.counts?.payments && <Line>{STOPPED_LINE}</Line>}
      <Line>{NOT_IN_IT}</Line>
      {others > 0 && <Line>{leftOutText(others)}</Line>}
      {asking ? (
        <>
          <Heading>Turn the backup off?</Heading>
          <Line>Nothing on this device changes. Deleting the backups turns this off on your other devices too.</Line>
          <Plain label="Turn off on this device only" disabled={busy} onClick={() => void off(false)} />
          <Plain label="Turn off and delete every backup" disabled={busy} onClick={() => void off(true)} />
          <Plain label="Keep it on" disabled={busy} onClick={() => setAsking(false)} />
        </>
      ) : (
        <>
          <Main
            label={busy ? 'Working…' : 'Back up now'}
            disabled={busy}
            onClick={() => void act(async () => arrivedText((await backUpNow({ store })).arrived))}
          />
          {older}
          <Plain label="Turn off" disabled={busy} onClick={() => setAsking(true)} />
        </>
      )}
    </>
  );
  const offView = (
    <>
      <Line>{NOT_IN_IT}</Line>
      <Main
        label={busy ? 'Working…' : 'Turn on'}
        disabled={busy}
        onClick={() => void act(async () => arrivedText((await turnOn({ store })).arrived))}
      />
      {state.owner && state.offBecause !== 'deleted' && (
        <Plain label="Delete every backup" disabled={busy} onClick={() => void off(true)} />
      )}
    </>
  );

  return createPortal(
    <div
      role="dialog"
      aria-label={BACKUP_TITLE}
      className="fixed inset-0 z-[1100] flex flex-col"
      style={{ background: 'var(--bw-bg)' }}
    >
      <div className="flex items-center gap-2 px-4 pb-2" style={{ paddingTop: 'max(env(safe-area-inset-top), 14px)' }}>
        <span className="flex-1 text-base font-bold text-white">{BACKUP_TITLE}</span>
        <button type="button" aria-label="Close" onClick={onClose} className="border-0 bg-transparent p-1">
          <X size={18} color={MUTED} />
        </button>
      </div>
      <div
        className="mx-auto flex w-full max-w-[480px] flex-1 flex-col gap-2 overflow-y-auto px-4"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 24px)' }}
      >
        <Line color="#fff">{statusLine(state, Date.now(), usbOn)}</Line>
        <Line>{LOCKED_LINE}</Line>
        {message && (
          <div role={message.bad ? 'alert' : 'status'}>
            <Line color={message.bad ? RED : '#fff'}>{message.text}</Line>
          </div>
        )}
        {usbOn ? null : state.on ? onView : offView}
      </div>
    </div>,
    document.body,
  );
};

/** The row that opens it, in Settings. Nothing while the feature is off. */
export const WalletBackupRow = () => {
  const { state, usbOn } = useWalletBackup();
  const [open, setOpen] = useState(false);
  if (!walletBackupAvailable()) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="wallet-backup-row"
        className="flex w-full items-center gap-3 rounded-xl border-0 px-3 py-3 text-left active:bg-white/5"
        style={{ background: '#17191E' }}
      >
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
          style={{ background: '#2b2f36', color: '#fff' }}
        >
          <CloudUpload size={16} />
        </span>
        <span className="min-w-0 flex-1">
          {/* A <p>: Settings search finds a row on its main page by its label (pages/Settings.tsx openSettingsEntry). */}
          <p className="m-0 text-sm font-semibold text-white">{BACKUP_TITLE}</p>
          <span className="block text-xs" style={{ color: MUTED }}>
            {statusLine(state, Date.now(), usbOn)}
          </span>
        </span>
        <ChevronRight size={16} color={MUTED} />
      </button>
      {open && <WalletBackupSheet onClose={() => setOpen(false)} />}
    </>
  );
};
