import type { ReactNode } from 'react';
import {
  NOT_IN_UK_LABEL,
  REGION_UNKNOWN_LABEL,
  REGION_GATE_ON,
  gateView,
  retryRegionCheck,
  type RegionGateKind,
} from './region';
import { useRegionStatus } from './useRegion';

const MUTED = '#98A2B3';

export type RegionBlockedView = 'checking' | 'uk' | 'unknown';

/**
 * The calm line shown where a gated button would be. Nothing for a visitor who is allowed (or while still checking).
 * An unknown region is closed like the UK, but says so, with a Retry. Store builds ask for the region too (their Market
 * is view-only), so a place whose button isn't in the build must leave the line out itself. No link anywhere else.
 * `what`: the thing that isn't available, where the place alone doesn't say it.
 */
export const NotInRegion = ({ className = '', what }: { className?: string; what?: string }) => {
  const s = useRegionStatus();
  if (!REGION_GATE_ON || (s !== 'uk' && s !== 'unknown')) return null;
  return (
    <div
      className={`flex items-center justify-center gap-2 text-xs ${className}`}
      style={{ color: MUTED }}
      data-bw-region-note
    >
      <span>
        {s === 'unknown' ? REGION_UNKNOWN_LABEL : what ? `${what}: not available in the UK` : NOT_IN_UK_LABEL}
      </span>
      {s === 'unknown' && (
        <button
          type="button"
          onClick={() => void retryRegionCheck()}
          className="px-2 py-1 rounded-lg border-0 cursor-pointer text-xs font-bold"
          style={{ background: 'var(--bw-surface)', color: 'var(--bw-accent)' }}
        >
          Retry
        </button>
      )}
    </div>
  );
};

/** Plain screen for a deep link to a gated page (Exchange, Swap, Buy) from a restricted visitor. */
export const RegionBlocked = ({ view }: { view: RegionBlockedView }) => (
  <div
    className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center w-full h-full"
    data-bw-region-blocked={view}
  >
    {view === 'checking' ? (
      <p className="m-0 text-sm" style={{ color: MUTED }}>
        Checking your region…
      </p>
    ) : (
      <>
        <p className="m-0 text-base font-bold text-white">
          {view === 'unknown' ? REGION_UNKNOWN_LABEL : NOT_IN_UK_LABEL}
        </p>
        <p className="m-0 text-sm max-w-xs" style={{ color: MUTED }}>
          Holding, sending and receiving work as usual.
        </p>
        {view === 'unknown' && (
          <button
            type="button"
            onClick={() => void retryRegionCheck()}
            className="px-4 py-2 rounded-xl border-0 cursor-pointer text-sm font-bold"
            style={{ background: 'var(--bw-surface)', color: 'var(--bw-accent)' }}
          >
            Retry
          </button>
        )}
      </>
    )}
  </div>
);

/** Route guard: the page only for a visitor the lookup placed outside the UK; otherwise RegionBlocked. */
export const RegionGate = ({ kind, children }: { kind: RegionGateKind; children: ReactNode }) => {
  const s = useRegionStatus();
  const v = gateView(kind, s);
  if (v === 'page') return <>{children}</>;
  if (v === 'off') return null;
  return <RegionBlocked view={v} />;
};
