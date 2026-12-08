import { ArrowLeft } from 'lucide-react';
import { TokenIcon } from './TokenIcon';
import type { DirectoryEntry } from './directoryOnly';

const MUTED = '#98A2B3';
/** Exchange and Market only (bWalletX); never in a store edition, so the plain words stay. */
// Holders may sell to each other in the rooms (Holder Terms 8.3, 8 Dec 2026), so the line is about the issuer only.
const NOT_PRICED_LINE = 'Not sold or priced by the issuer.';
const CARD = 'rounded-2xl bg-[var(--bw-surface)] border border-[#2b2f36]';

/**
 * A directory-only token's page (directoryOnly.ts): its name, its issuer, its public room and "Not sold or priced by the issuer". No
 * chart, price, order book, listings, Buy, Sell, List or Swap, and nothing that reads a market. No hooks, so the
 * Exchange's /exchange/<id> and the phone Market's token page render it the same way.
 */
export const DirectoryCard = ({ entry, onBack }: { entry: DirectoryEntry; onBack?: () => void }) => (
  <div className="flex flex-col gap-4 w-full" data-testid="directory-card">
    {onBack && (
      <button
        type="button"
        onClick={onBack}
        aria-label="Back"
        className="w-9 h-9 grid place-items-center rounded-full bg-[var(--bw-surface)] border-0 cursor-pointer"
      >
        <ArrowLeft size={18} color="#fff" />
      </button>
    )}
    <div className={`${CARD} p-4 flex flex-col gap-3`}>
      <div className="flex items-center gap-3">
        <TokenIcon icon={null} sym={entry.ticker} size={44} />
        <div className="min-w-0">
          <div className="text-lg font-extrabold text-white">${entry.ticker}</div>
          <div className="text-xs" style={{ color: MUTED }}>
            Issued by {entry.issuer}
          </div>
        </div>
      </div>
      <p className="text-sm m-0 text-white">{NOT_PRICED_LINE}</p>
      <a
        href={entry.roomUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="text-sm font-bold no-underline"
        style={{ color: 'var(--bw-accent)' }}
      >
        Public room: {entry.roomLabel}
      </a>
      <div className="text-[11px] font-mono break-all" style={{ color: MUTED }}>
        {entry.id}
      </div>
    </div>
  </div>
);
