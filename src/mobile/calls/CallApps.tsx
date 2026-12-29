import { useCallback, useEffect, useState } from 'react';
import { MonitorSmartphone, Phone } from 'lucide-react';
import {
  CALL_APPS_END,
  CALL_APPS_HANG_UP,
  CALL_APPS_LIST,
  CALL_APPS_RUNNING,
  callAppName,
  type CallAppRow,
  type RunningCall,
} from '../../services/callSessionAction';
import { IS_EXTENSION } from '../extension';

const MUTED = '#98A2B3';
const RED = '#F97066';

const send = async <T,>(action: string, id?: string): Promise<T> => {
  const r = (await chrome.runtime.sendMessage({ action, ...(id ? { id } : {}) })) as
    | { success?: boolean; data?: T; error?: string }
    | undefined;
  if (!r?.success) throw new Error(r?.error || 'The wallet did not answer. Try again.');
  return r.data as T;
};

const ago = (iso: string | null): string => {
  const min = iso ? Math.floor((Date.now() - Date.parse(iso)) / 60_000) : NaN;
  if (!Number.isFinite(min)) return '';
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
};
const rowText = (r: CallAppRow): string =>
  [
    `${r.deviceName || 'A browser'}${r.here ? ' (this one)' : ''}`,
    ago(r.startedAt) && `started ${ago(r.startedAt)}`,
    ago(r.lastUsedAt) && `used ${ago(r.lastUsedAt)}`,
  ]
    .filter(Boolean)
    .join(' · ');

const EndButton = ({
  busy,
  label,
  name,
  onClick,
}: {
  busy: boolean;
  label: string;
  name: string;
  onClick: () => void;
}) => (
  <button
    onClick={onClick}
    disabled={busy}
    aria-label={name}
    className="shrink-0 rounded-lg px-3 min-h-[36px] text-[13px] font-semibold"
    style={{ color: RED, border: '1px solid #F9706655', opacity: busy ? 0.5 : 1 }}
  >
    {busy ? 'Ending…' : label}
  </button>
);

/** The apps that can make and answer calls as this account now, on any device, each with End. Nothing open: nothing shown. */
export const CallApps = ({ onEnded }: { onEnded?: () => void }) => {
  const [rows, setRows] = useState<CallAppRow[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [unread, setUnread] = useState(false);
  const load = useCallback(async () => {
    if (!IS_EXTENSION) return;
    const next = await send<CallAppRow[]>(CALL_APPS_LIST).catch(() => null);
    if (next) setRows(next);
    setUnread(!next);
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => document.visibilityState === 'visible' && void load(), 20_000);
    return () => window.clearInterval(t);
  }, [load]);

  const end = async (id?: string) => {
    setBusy(id ?? 'all');
    setError('');
    try {
      setRows(await send<CallAppRow[]>(CALL_APPS_END, id));
      onEnded?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy('');
  };

  if (!rows.length)
    return unread ? (
      <div role="status" className="mt-3 flex items-center gap-3 text-[13px]" style={{ color: MUTED }}>
        <span className="flex-1">Couldn’t check which apps can call as you.</span>
        <button onClick={() => void load()} className="shrink-0 px-3 min-h-[36px] text-white underline">
          Try again
        </button>
      </div>
    ) : null;
  return (
    <section
      data-testid="call-apps"
      className="mt-3 rounded-xl px-3 py-3 flex flex-col gap-3"
      style={{ background: '#17191E', border: '1px solid #2b2f36' }}
    >
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-[14px] font-semibold text-white">Apps that can call as you</h2>
        {rows.length > 1 && (
          <EndButton busy={busy === 'all'} label="End all" name="End all" onClick={() => void end()} />
        )}
      </div>
      {rows.map((r) => (
        <div key={r.id} className="flex items-center gap-3">
          <MonitorSmartphone size={18} color={MUTED} className="shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-white">{callAppName(r.app)}</div>
            <div className="text-[12px]" style={{ color: MUTED }}>
              {rowText(r)}
            </div>
            {r.call && (
              <div className="text-[12px]" style={{ color: 'var(--bw-accent-hi)' }}>
                In a call with {r.call}
              </div>
            )}
          </div>
          <EndButton
            busy={busy === r.id}
            label="End"
            name={`End ${callAppName(r.app)}`}
            onClick={() => void end(r.id)}
          />
        </div>
      ))}
      <p className="text-[12px]" style={{ color: MUTED }}>
        End stops it at once and hangs up a call it is in.
      </p>
      {error && (
        <p role="alert" className="text-[12px]" style={{ color: RED }}>
          {error}
        </p>
      )}
    </section>
  );
};

/**
 * A call an app was in goes on when the wallet locks or moves to another account. This says so, over whatever the wallet
 * shows, and hangs it up.
 */
export const CallStillRunning = () => {
  const [calls, setCalls] = useState<RunningCall[]>([]);
  const [busy, setBusy] = useState('');
  useEffect(() => {
    let live = true;
    const look = () =>
      send<RunningCall[]>(CALL_APPS_RUNNING).then(
        (c) => live && setCalls(c),
        () => undefined,
      );
    void look();
    const t = window.setInterval(() => document.visibilityState === 'visible' && void look(), 4000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, []);
  const hangUp = async (id: string) => {
    setBusy(id);
    await send(CALL_APPS_HANG_UP, id).catch(() => undefined);
    setCalls(await send<RunningCall[]>(CALL_APPS_RUNNING).catch(() => calls));
    setBusy('');
  };
  if (!calls.length) return null;
  return (
    <div
      className="fixed top-0 inset-x-0 z-[210] p-2 flex flex-col gap-2"
      role="status"
      data-testid="call-still-running"
    >
      {calls.map((c) => (
        <div
          key={c.id}
          className="flex items-center gap-3 rounded-xl px-3 py-2"
          style={{ background: '#17191E', border: '1px solid #2b2f36', boxShadow: '0 8px 24px #000a' }}
        >
          <Phone size={18} color="#22c55e" className="shrink-0" />
          <span className="flex-1 text-[13px] text-white">A call is still running in {callAppName(c.app)}</span>
          <EndButton busy={busy === c.id} label="End" name="End the call" onClick={() => void hangUp(c.id)} />
        </div>
      ))}
    </div>
  );
};
