import { useCallback, useEffect, useState } from 'react';
import { Smartphone } from 'lucide-react';
import {
  moveNoticeShows,
  moveStatusSend,
  moveTroubleText,
  nextTryText,
  noticePollMs,
  retryButtonText,
  retryNote,
  shownRetryNote,
} from './moveToDevice';
import { DEVICE_DATA_COPY } from '../services/localFirst';

/** What the background says about moving this account's records to this device (STORAGE_MOVE_STATUS). */
export type MoveStatus = {
  onDevice: boolean;
  moving: boolean;
  failures: number;
  nextRetryAt: number;
  reason: string | null;
  /** The move's counts while it runs (background moveStatus), null before any are known. */
  progress?: { done: number; total: number; startedAt?: number } | null;
  /** An instant restore is loading (services/spendableFirst.ts): the notice stays hidden. */
  snapshotLoading?: boolean;
  /** A move or restore copy holds the storage right now (payments wait), whichever store is active. */
  copying?: boolean;
};

type Answer = { success?: boolean; data?: MoveStatus; error?: string } | undefined;

/**
 * Review 4 Nov 2026 (F4): no payment builds change while this account is still on the online backup store
 * (services/localFirst.ts). If the move to this device hasn't finished, say so plainly and offer the retry now, never a
 * silent refusal. Renders nothing once the account is on this device.
 */
export const MoveToDeviceNotice = ({
  send = moveStatusSend,
  pollMs = 60_000,
}: {
  send?: (m: object) => Promise<Answer>;
  pollMs?: number;
}) => {
  const [status, setStatus] = useState<MoveStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const r = await send({ action: 'STORAGE_MOVE_STATUS' }).catch((): Answer => undefined);
    if (r?.success && r.data) setStatus(r.data);
  }, [send]);

  // Asks at once, then every 5 s until the account is known to be on this device, then every pollMs (moveToDevice.ts).
  const every = noticePollMs(status, pollMs);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const t = setInterval(() => void load(), every);
    return () => clearInterval(t);
  }, [load, every]);

  if (!status || !moveNoticeShows(status)) return null;

  const retry = async () => {
    setBusy(true);
    setNote('Loading…');
    const r = await send({ action: 'STORAGE_MOVE_TO_DEVICE' }).catch(
      (e: unknown): Answer => ({ success: false, error: e instanceof Error ? e.message : String(e) }),
    );
    if (r?.data) setStatus(r.data);
    setNote(retryNote(r));
    setBusy(false);
  };

  return (
    <div
      role="status"
      className="rounded-xl p-3 mt-2 mb-2 text-xs leading-relaxed"
      style={{
        background: 'rgba(245,158,11,0.10)',
        border: '1px solid rgba(245,158,11,0.4)',
        color: 'var(--bw-text, #FFFFFF)',
      }}
    >
      <div className="flex items-start gap-2">
        <Smartphone size={16} color="#F59E0B" aria-hidden="true" style={{ flexShrink: 0 }} />
        {/* One plain line (owner, 6 Dec 2026): what is happening and what they can do; never where records are kept. */}
        <span>
          {DEVICE_DATA_COPY.remote}
          {!status.moving && status.failures > 0 ? ` ${nextTryText(status.nextRetryAt)}` : ''}
        </span>
      </div>
      {moveTroubleText(status) && (
        <p className="m-0 mt-1 font-semibold" style={{ color: '#F59E0B' }}>
          {moveTroubleText(status)}
        </p>
      )}
      <button
        type="button"
        onClick={() => void retry()}
        disabled={busy || status.moving}
        className="mt-2 w-full min-h-[36px] cursor-pointer rounded-lg border-0 text-xs font-bold disabled:opacity-50"
        style={{ background: 'linear-gradient(180deg,#FFD84D,#E8A100)', color: '#111' }}
      >
        {retryButtonText(busy, status)}
      </button>
      {shownRetryNote(note, status.moving) && (
        <p className="m-0 mt-1" style={{ color: 'var(--bw-muted, #98A2B3)' }}>
          {shownRetryNote(note, status.moving)}
        </p>
      )}
      {/* The technical reason, for support only: folded away (b gets it too, services/moveFailureReport.ts). */}
      {!status.moving && status.failures > 0 && status.reason ? (
        <details className="mt-1" style={{ color: 'var(--bw-muted, #98A2B3)' }}>
          <summary className="cursor-pointer">Details</summary>
          <p className="m-0 mt-1 break-words">{status.reason}</p>
        </details>
      ) : null}
    </div>
  );
};
