/** Settings › Backup: when it last worked, what is in it, older copies, and the switch. */
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, CloudUpload, X } from 'lucide-react';
import { Heading, Item, Line, Main, Plain } from '../accountSync/AccountSync';
import { accountNamesFor } from '../names/accountNames';
import { useBackClose } from '../backStack';
import type { CopyInfo } from './client';
import {
  acceptShrunk,
  backUpNow,
  bringBack,
  deletableOlds,
  deleteOldCopies,
  includeInBackup,
  keepOldCopies,
  leftOut,
  markNoticed,
  olderCopies,
  startAgainHere,
  startFrom,
  turnOff,
  turnOn,
} from './engine';
import { BackupError } from './protocol';
import { walletBackupAvailable } from './flag';
import {
  arrivedText,
  BACKUP_TITLE,
  countLines,
  dateText,
  errorText,
  isQuiet,
  LOCKED_LINE,
  LATER_LINE,
  NOT_IN_IT,
  NOT_SAVED_LINES,
  NOTICE,
  shrunkText,
  START_AGAIN_LINE,
  statusLine,
  STOPPED_LINE,
} from './status';
import { useWalletBackup } from './useWalletBackup';

const MUTED = '#98A2B3';
const RED = '#FDA29B';

export const WalletBackupSheet = ({ onClose }: { onClose: () => void }) => {
  const { store, state, usbOn } = useWalletBackup();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [asking, setAsking] = useState(false);
  const [copies, setCopies] = useState<CopyInfo[] | null>(null);
  const [again, setAgain] = useState(false);
  const [picked, setPicked] = useState<CopyInfo | null>(null);
  useBackClose(true, onClose);
  // Opening this is being told: the first time, the notice is the first line.
  const [told] = useState(!!state.noticedAt);
  useEffect(() => {
    if (store) void markNoticed({ store }).catch(() => undefined);
  }, [store]);

  const act = useCallback(async (run: () => Promise<string | null>) => {
    setBusy(true);
    setMessage(null);
    try {
      const text = await run();
      if (text) setMessage({ text });
    } catch (e) {
      const quiet = e instanceof BackupError && isQuiet(e.code);
      setMessage(quiet ? { text: LATER_LINE } : { text: errorText(e), bad: true });
    } finally {
      setBusy(false);
    }
  }, []);

  const nameOf = (id?: string): string | undefined => {
    const a = (store?.getAllAccounts() ?? []).find((x) => x.addresses.identityAddress === id);
    if (!a || !id) return undefined;
    const n = accountNamesFor(id, a.name, '');
    return n.paymail || n.displayName || n.label || a.name;
  };
  const main = nameOf(state.owner?.address);
  const here = store?.storage?.accounts ? { storage: store.storage, accounts: store.storage.accounts } : null;
  const others = here && state.owner ? leftOut(here, state) : [];
  const olds = here ? deletableOlds(here, state) : [];
  const damaged = state.problem === 'damaged';
  const shrunk = shrunkText(state);
  const good = state.shrunk?.good;

  const back = (n: number) =>
    act(async () => {
      const r = await (damaged ? startFrom : bringBack)({ store }, n);
      setPicked(null);
      setCopies(null);
      return arrivedText(r.arrived) ?? (damaged ? 'Backed up again.' : 'Everything in that backup is already here.');
    });
  const off = (deleteSaved: boolean) =>
    act(async () => {
      await turnOff({ store }, { deleteSaved });
      setAsking(false);
      setCopies(null);
      return null;
    });

  // The first one is the one that can't be opened.
  const listed = damaged ? (copies ?? []).slice(1) : (copies ?? []);
  const older = picked ? (
    <>
      <Heading>
        {damaged ? 'Start from' : 'Bring back'} {dateText(picked.at)}?
      </Heading>
      <Line>
        {damaged
          ? 'That backup and what is on this device become the newest backup. The later change wins. No backup is deleted.'
          : 'What was in that backup comes back, as it was then. Things you added since stay. Where a contact has changed since, both notes are kept, and whoever you blocked stays blocked.'}{' '}
        {STOPPED_LINE}
      </Line>
      <Main
        label={busy ? 'Working…' : damaged ? 'Start from this one' : 'Bring back'}
        disabled={busy}
        onClick={() => void back(picked.n)}
      />
      <Plain label="Cancel" disabled={busy} onClick={() => setPicked(null)} />
    </>
  ) : copies ? (
    <>
      <Heading>Older backups</Heading>
      {listed.length === 0 && <Line>There are none yet.</Line>}
      {listed.map((c) => (
        <Item
          key={c.n}
          name={dateText(c.at)}
          right={damaged ? 'Start from this' : 'Bring back'}
          onClick={busy ? undefined : () => setPicked(c)}
        />
      ))}
    </>
  ) : (
    <Plain
      label={damaged ? 'Start from an older backup' : 'Older backups'}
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
      {state.problem === 'older' &&
        (again ? (
          <>
            <Heading>Start again from this device?</Heading>
            <Line>{START_AGAIN_LINE}</Line>
            <Main
              label={busy ? 'Working…' : 'Start again'}
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const r = await startAgainHere({ store });
                  setAgain(false);
                  return arrivedText(r.arrived) ?? 'Backed up again.';
                })
              }
            />
            <Plain label="Cancel" disabled={busy} onClick={() => setAgain(false)} />
          </>
        ) : (
          <Plain label="Start again from this device" disabled={busy} onClick={() => setAgain(true)} />
        ))}
      {main && <Line>Main account: {main}</Line>}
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
      <Heading>What's not in it</Heading>
      {NOT_SAVED_LINES.map((l) => (
        <Line key={l}>{l}</Line>
      ))}
      {others.length > 0 && (
        <>
          <Heading>Accounts left out</Heading>
          <Line>
            They were restored or imported here, so they may be someone else's. Their contacts are left out too.
          </Line>
          {others.map((id) => (
            <Item
              key={id}
              name={nameOf(id) ?? 'Account'}
              right="This one is mine too, include it"
              onClick={
                busy
                  ? undefined
                  : () =>
                      void act(async () => arrivedText((await includeInBackup({ store }, id)).arrived) ?? 'Included.')
              }
            />
          ))}
        </>
      )}
      {olds.map((o) => (
        <div key={o.address} className="flex flex-col gap-2">
          <Heading>Old backups of {nameOf(o.address) ?? 'your last main account'}</Heading>
          <Line>
            Your new main account has its own backup now. Deleting the old ones turns the backup off on devices that
            still use the old main account.
          </Line>
          <Plain label="Keep them" disabled={busy} onClick={() => void keepOldCopies(store, o.address)} />
          <Plain
            label="Delete the old backups"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await deleteOldCopies({ store }, o.address);
                return 'The old backups are deleted.';
              })
            }
          />
        </div>
      ))}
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
        {!told && !usbOn && <Line color="#fff">{NOTICE}</Line>}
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
