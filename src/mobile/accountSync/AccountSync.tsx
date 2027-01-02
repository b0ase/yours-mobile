import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, RefreshCw, X } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useBackClose } from '../backStack';
import { isAgentAccount } from '../agents/agentAccounts';
import { accountNamesFor } from '../names/accountNames';
import {
  accountsInCopy,
  accountSyncAvailable,
  bringBack,
  canBeMain,
  hasSavedCopy,
  withMain,
  includeAccount,
  isIncluded,
  syncNow,
  takeOut,
  turnOff,
  turnOn,
} from './engine';
import type { InCopy } from './engine';
import { stateOf, SYNC_EVENT } from './state';
import {
  errorText,
  ONLY_HERE_NOTE,
  statusLine,
  SYNC_TITLE,
  TAKE_OUT,
  takeOutText,
  IN_COPY_NOTE,
  notOutText,
  allStay,
  OLDER_DEVICE_NOTE,
  beforeOn,
  WILL_SYNC_NOTE,
  WORDS_WARNING,
} from './status';

const MUTED = '#98A2B3';
const GOLD = 'var(--bw-accent)';
const LINE = '#2b2f36';
const CARD = '#17191E';
const RED = '#FDA29B';
const ELLIPSIS = 'overflow-hidden text-ellipsis whitespace-nowrap';

type Row = { id: string; name: string };

/** The state and the account list, read again whenever a sync writes. */
const useAccountSync = () => {
  const { chromeStorageService: store } = useServiceContext();
  const [, redraw] = useState(0);
  useEffect(() => {
    const again = () => redraw((n) => n + 1);
    window.addEventListener(SYNC_EVENT, again);
    return () => window.removeEventListener(SYNC_EVENT, again);
  }, []);
  const state = stateOf(store?.storage?.accountSync);
  const rows: Row[] = (store?.getAllAccounts() ?? []).map((a) => {
    const id = a.addresses.identityAddress;
    const n = accountNamesFor(id, a.name, a.settings?.socialProfile?.displayName ?? '');
    return { id, name: n.paymail || n.displayName || n.label || a.name };
  });
  return {
    store,
    state,
    rows,
    current: store?.storage ? store.getCurrentAccountObject().selectedAccount : undefined,
    usbOn: !!store?.getUsbSecurity()?.enabled,
  };
};

const Line = ({ children, color = MUTED }: { children: ReactNode; color?: string }) => (
  <p className="m-0 text-[13px] leading-snug" style={{ color }}>
    {children}
  </p>
);

const Heading = ({ children }: { children: ReactNode }) => (
  <div className="pt-2 text-sm font-bold text-white">{children}</div>
);

const Item = ({ name, right, onClick, on }: { name: string; right?: string; onClick?: () => void; on?: boolean }) => (
  <button
    type="button"
    disabled={!onClick}
    aria-pressed={on}
    onClick={onClick}
    className="flex w-full items-center gap-3 rounded-xl border px-3 py-3 text-left"
    style={{ background: CARD, borderColor: on ? GOLD : LINE }}
  >
    <span className={`min-w-0 flex-1 text-sm font-semibold text-white ${ELLIPSIS}`}>{name}</span>
    {right && (
      <span className="shrink-0 text-xs font-bold" style={{ color: onClick ? GOLD : MUTED }}>
        {right}
      </span>
    )}
    {on && <Check size={16} style={{ color: GOLD }} />}
  </button>
);

const Main = ({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="w-full rounded-xl border-0 py-3 font-bold"
    style={{ background: GOLD, color: '#010101', opacity: disabled ? 0.5 : 1 }}
  >
    {label}
  </button>
);

const Plain = ({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="w-full rounded-xl border-0 py-3 text-sm font-semibold text-white"
    style={{ background: LINE, opacity: disabled ? 0.5 : 1 }}
  >
    {label}
  </button>
);

/** One function, so it runs when the message appears and not on every redraw. */
const intoView = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: 'nearest' });

export const AccountSyncSheet = ({ onClose }: { onClose: () => void }) => {
  const { store, state, rows, current, usbOn } = useAccountSync();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [asking, setAsking] = useState(false);
  /** The synced account the user tapped, asked about before it leaves the copy. */
  const [taking, setTaking] = useState<string | null>(null);
  const people = rows.filter((r) => canBeMain(r.id));
  const [picked, setPicked] = useState<string | null>(null);
  /** Accounts tapped, so the other way round from how they came. */
  const [tapped, setTapped] = useState<string[]>([]);
  /** Before turning on: accounts the copy holds already that this screen hasn't settled, and which of them stay. */
  const [found, setFound] = useState<{ accounts: InCopy[]; keep: string[] } | null>(null);
  useBackClose(true, onClose);

  const fallback = state.main?.address ?? current;
  const mainId = picked ?? people.find((p) => p.id === fallback)?.id ?? people[0]?.id;
  const others = rows.filter((r) => r.id !== mainId);
  // A different main account starts afresh (engine.ts turnOn): accounts picked for the last one are asked about again.
  const included = mainId ? withMain(state, mainId) : state;
  const isOn = (id: string) => isIncluded(included, id) !== tapped.includes(id);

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

  const added = (n: number) => (n ? `Added ${n} account${n === 1 ? '' : 's'} from your other devices.` : null);
  const off = (deleteSaved: boolean) =>
    act(async () => {
      await turnOff({ store }, { deleteSaved });
      setAsking(false);
      return deleteSaved ? 'Off. The saved copy is deleted.' : 'Off on this device.';
    });

  /** Turn on, with what is ticked here and, when the copy held more, what is ticked of that. */
  const start = async () => {
    const asked = new Set((found?.accounts ?? []).map((a) => a.id));
    const keep = (id: string) => (asked.has(id) ? !!found?.keep.includes(id) : isOn(id));
    const here = others.map((r) => r.id);
    const r = await turnOn(
      { store },
      mainId as string,
      [...new Set([...here, ...asked])].filter((id) => keep(id) && !isIncluded(included, id) && here.includes(id)),
      [...new Set([...here, ...asked])].filter((id) => !keep(id)),
    );
    setFound(null);
    return added(r.added) ?? 'On. Now turn this on, on your other devices, with the same main account.';
  };
  const askOrStart = async () => {
    const inCopyNow = await accountsInCopy({ store }, mainId as string).catch((e: unknown) => {
      throw beforeOn(e);
    });
    const inIt = inCopyNow.filter((a) => !others.some((r) => r.id === a.id && isOn(r.id)));
    if (!inIt.length) return start();
    setFound({ accounts: inIt, keep: allStay(inIt) });
    return null;
  };
  const foundView = found && (
    <>
      <Heading>Already in your saved copy</Heading>
      <Line>{IN_COPY_NOTE}</Line>
      {found.accounts.map((a) => {
        const on = found.keep.includes(a.id);
        return (
          <Item
            key={a.id}
            name={others.find((r) => r.id === a.id)?.name ?? a.name}
            on={on}
            right={on ? 'Stays in the copy' : 'Taken out'}
            onClick={() =>
              setFound({ ...found, keep: on ? found.keep.filter((x) => x !== a.id) : [...found.keep, a.id] })
            }
          />
        );
      })}
      {found.keep.length < found.accounts.length && <Line color="#fff">{OLDER_DEVICE_NOTE}</Line>}
      <Main label={busy ? 'Working…' : 'Turn on'} disabled={busy} onClick={() => void act(start)} />
      <Plain label="Back" disabled={busy} onClick={() => setFound(null)} />
    </>
  );

  const offView = (
    <>
      <Line>
        Your accounts are locked with your main account's key, then saved on our server so your other devices can add
        them. We can't open them.
      </Line>
      <Line color="#fff">{WORDS_WARNING}</Line>
      <Heading>Main account</Heading>
      <Line>Pick the same one on every device.</Line>
      {people.map((p) => (
        <Item key={p.id} name={p.name} on={p.id === mainId} onClick={() => (setPicked(p.id), setTapped([]))} />
      ))}
      {others.length > 0 && (
        <>
          <Heading>Other accounts here</Heading>
          <Line>Tap an account to include it or leave it out. Leave out any that belong to someone else.</Line>
          {others.map((r) => (
            <Item
              key={r.id}
              name={r.name}
              on={isOn(r.id)}
              right={isOn(r.id) ? 'Included' : 'Left out'}
              onClick={() => setTapped((t) => (t.includes(r.id) ? t.filter((x) => x !== r.id) : [...t, r.id]))}
            />
          ))}
        </>
      )}
      <Line>
        Agent accounts and pots arrive stopped until you resume them. Subscriptions stay on the device that made them.
      </Line>
      <Main label={busy ? 'Working…' : SYNC_TITLE} disabled={busy || !mainId} onClick={() => void act(askOrStart)} />
      {hasSavedCopy(state) && (
        <>
          <Line>A saved copy is still on the server.</Line>
          <Plain label="Delete the saved copy" disabled={busy} onClick={() => void off(true)} />
        </>
      )}
    </>
  );

  // One left out here can still be in the copy, from another device.
  const inCopy = (id: string) => isIncluded(state, id) || !!state.base[id] || !!state.takeOut?.[id];
  const notOutYet = Object.keys(state.takeOut ?? {});
  const synced = others.filter((r) => inCopy(r.id));
  const onlyHere = others.filter((r) => !inCopy(r.id));
  const removed = Object.entries(state.removed);
  const rightOf = (id: string) => {
    if (state.takeOut?.[id]) return 'Still in the copy';
    if (state.skipped?.includes(id)) return "Can't be synced";
    if (isAgentAccount(id) && state.pausedHere[id]) return 'Synced · stopped here';
    return state.base[id] ? 'Synced' : 'Waiting';
  };
  const onView = (
    <>
      <Line>Main account: {rows.find((r) => r.id === state.main?.address)?.name ?? 'not on this device'}</Line>
      <Line color="#fff">{WORDS_WARNING}</Line>
      {notOutYet.length > 0 && <Line color={RED}>{notOutText(notOutYet.length)}</Line>}
      {synced.map((r) => (
        <Fragment key={r.id}>
          <Item
            name={r.name}
            right={rightOf(r.id)}
            onClick={busy ? undefined : () => setTaking((t) => (t === r.id ? null : r.id))}
          />
          {taking === r.id && (
            <>
              <Line color="#fff">{takeOutText(r.name)}</Line>
              <Plain
                label={TAKE_OUT}
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    setTaking(null);
                    await takeOut({ store }, r.id);
                    return `${r.name} is out of your copy. It is still on this device.`;
                  })
                }
              />
              <Plain label="Keep it in" disabled={busy} onClick={() => setTaking(null)} />
            </>
          )}
        </Fragment>
      ))}
      {onlyHere.length > 0 && (
        <>
          <Heading>Only on this device</Heading>
          <Line>Leave out any account that belongs to someone else.</Line>
          {onlyHere.map((r) => (
            <Item
              key={r.id}
              name={r.name}
              right="Include"
              onClick={
                busy ? undefined : () => void act(async () => added((await includeAccount({ store }, r.id)).added))
              }
            />
          ))}
        </>
      )}
      {removed.length > 0 && (
        <>
          <Heading>Removed from this device</Heading>
          {removed.map(([id, r]) => (
            <Item
              key={id}
              name={r.name}
              right="Bring back"
              onClick={busy ? undefined : () => void act(async () => added((await bringBack({ store }, id)).added))}
            />
          ))}
        </>
      )}
      {asking ? (
        <>
          <Heading>Turn this off?</Heading>
          <Line>
            Accounts already on your devices stay there. Deleting the saved copy turns this off on your other devices
            too.
          </Line>
          <Plain label="Turn off and delete the saved copy" disabled={busy} onClick={() => void off(true)} />
          <Plain label="Turn off on this device only" disabled={busy} onClick={() => void off(false)} />
          <Plain label="Keep it on" disabled={busy} onClick={() => setAsking(false)} />
        </>
      ) : (
        <>
          <Main
            label={busy ? 'Syncing…' : 'Sync now'}
            disabled={busy}
            onClick={() => void act(async () => added((await syncNow({ store })).added))}
          />
          <Plain label="Turn off" disabled={busy} onClick={() => setAsking(true)} />
        </>
      )}
    </>
  );

  return createPortal(
    <div
      role="dialog"
      aria-label={SYNC_TITLE}
      className="fixed inset-0 z-[1100] flex flex-col"
      style={{ background: 'var(--bw-bg)' }}
    >
      <div className="flex items-center gap-2 px-4 pb-2" style={{ paddingTop: 'max(env(safe-area-inset-top), 14px)' }}>
        <span className="flex-1 text-base font-bold text-white">{SYNC_TITLE}</span>
        <button type="button" aria-label="Close" onClick={onClose} className="border-0 bg-transparent p-1">
          <X size={18} color={MUTED} />
        </button>
      </div>
      <div
        className="mx-auto flex w-full max-w-[480px] flex-1 flex-col gap-2 overflow-y-auto px-4"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 24px)' }}
      >
        <Line>{statusLine(state, Date.now(), usbOn)}</Line>
        {message && (
          // At the top of a list that may be scrolled to its button: brought into view when it appears.
          <div key={message.text} role={message.bad ? 'alert' : 'status'} ref={intoView}>
            <Line color={message.bad ? RED : '#fff'}>{message.text}</Line>
          </div>
        )}
        {usbOn ? null : state.on ? onView : (foundView ?? offView)}
      </div>
    </div>,
    document.body,
  );
};

/** The row that opens it: in the account menu and Settings › Manage accounts. Nothing while the feature is off. */
export const AccountSyncRow = ({ boxed = false }: { boxed?: boolean }) => {
  const { state, usbOn } = useAccountSync();
  const [open, setOpen] = useState(false);
  if (!accountSyncAvailable()) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="account-sync-row"
        className="flex w-full items-center gap-3 rounded-xl border-0 bg-transparent px-3 py-3 text-left active:bg-white/5"
        style={boxed ? { background: CARD } : undefined}
      >
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
          style={{ background: LINE, color: '#fff' }}
        >
          <RefreshCw size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-white">{SYNC_TITLE}</span>
          <span className="block text-xs" style={{ color: MUTED }}>
            {usbOn ? 'Off while your USB security key is on' : statusLine(state, Date.now())}
          </span>
        </span>
        <ChevronRight size={16} color={MUTED} />
      </button>
      {open && <AccountSyncSheet onClose={() => setOpen(false)} />}
    </>
  );
};

/** Add account, beside the new 12 words: whether this account will be anywhere else. */
export const NewAccountSyncNote = () => {
  const { state, usbOn } = useAccountSync();
  const syncs = accountSyncAvailable() && state.on && !usbOn;
  return (
    <p className="m-0 mb-3 px-6 text-center text-xs font-semibold" style={{ color: '#fff' }}>
      {syncs ? WILL_SYNC_NOTE : ONLY_HERE_NOTE}
    </p>
  );
};
