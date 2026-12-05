import { Sparkles } from 'lucide-react';
import { money } from '../money/money';
import { dismissRoomSetup } from './roomSetup';
import { useRoomSetup } from './useRoomSetup';
import { INDEXING_ENABLED, TOKEN_ROOMS_ENABLED } from '../storeBuild';

/**
 * "Set up $X's room": for a token this wallet minted whose room isn't set up yet (1Sat indexing
 * unfunded). Minting no longer pays this; the card offers it, with "Not now" to hide it for that
 * token (Settings › My tokens and Chat still offer it). Price and payment: useRoomSetup /
 * roomSetup.ts. Nothing is sent without a tap; nothing shows while the indexer doesn't answer.
 */
type Props = {
  tokenId: string;
  ticker: string;
  onFunded?: () => void;
  compact?: boolean;
  /** USD per BSV; 0 = use the live rate (unknown = no bCorp fee, always confirm). */
  exchangeRate?: number;
  dismissible?: boolean;
  /**
   * A just-minted token (Mint › done, RB 5 Dec 2026), or an own token 1Sat answered 404 for (Wallet card): say it
   * isn't indexed yet while the indexer doesn't know it, and keep asking, so the payment card appears as soon as it
   * can be priced. Otherwise unknown shows nothing.
   */
  justMinted?: boolean;
};

/** Nothing in a store build: no paid indexing there (storeBuild.ts INDEXING_ENABLED; Rollup drops the card). */
export const FinishIndexing = (props: Props) => (INDEXING_ENABLED ? <FinishIndexingInner {...props} /> : null);

const FinishIndexingInner = ({
  tokenId,
  ticker,
  onFunded,
  compact = false,
  exchangeRate = 0,
  dismissible = true,
  justMinted = false,
}: Props) => {
  const s = useRoomSetup(tokenId, ticker, { exchangeRate, onDone: onFunded, retryUnknown: justMinted });
  if (justMinted && !s.status)
    return (
      <div
        className="flex flex-col gap-1 rounded-2xl px-4 py-3"
        style={{ background: 'var(--bw-surface)', border: '1px solid #3a2f0c' }}
      >
        <span className="text-sm font-bold" style={{ color: 'var(--bw-accent-hi)' }}>
          ${ticker} isn't indexed yet
        </span>
        <p className="text-[11px] m-0" style={{ color: '#98A2B3' }}>
          Other wallets can't see or receive ${ticker} until its indexing deposit with 1Sat is paid. The button to pay
          it appears here once the indexer sees your mint, usually after the next block. You can also do it later in
          Settings › My tokens.
        </p>
        {dismissible && (
          <button
            type="button"
            onClick={() => dismissRoomSetup(tokenId)}
            className="self-start h-8 px-3 mt-1 rounded-xl text-xs font-semibold bg-transparent cursor-pointer"
            style={{ color: '#98A2B3', border: '1px solid #2a2d35' }}
          >
            Not now
          </button>
        )}
      </div>
    );
  // Unknown (indexer slow or hasn't seen the token): say nothing rather than ask for money.
  if (!s.status || !s.total || (!s.needs && !s.msg)) return null;

  return (
    <div
      className={`flex flex-col gap-2 rounded-2xl ${compact ? 'px-3 py-2.5' : 'px-4 py-3'}`}
      style={{ background: 'var(--bw-surface)', border: '1px solid #3a2f0c' }}
    >
      <div className="flex items-center gap-2">
        <Sparkles size={15} color="var(--bw-accent-hi)" />
        <span className="text-sm font-bold" style={{ color: 'var(--bw-accent-hi)' }}>
          {TOKEN_ROOMS_ENABLED ? `Set up $${ticker}'s room` : `Index $${ticker}`}
        </span>
      </div>
      <p className="text-[11px] m-0" style={{ color: '#98A2B3' }}>
        {TOKEN_ROOMS_ENABLED
          ? `Setting up lists $${ticker} in other wallets and the Market and opens its chat room.`
          : `Indexing lets other wallets see $${ticker}.`}{' '}
        One payment of about {money(s.total.totalSats, s.rate)}, most of which is a prepaid deposit with the 1Sat
        indexer, not a fee: it stays as ${ticker}'s balance there and pays for its transfers.
      </p>
      {s.needs && s.freeNote && (
        <p className="text-[11px] font-semibold m-0" style={{ color: 'var(--bw-accent-hi)' }}>
          {s.freeNote}
        </p>
      )}
      {s.needs ? (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={s.busy}
            onClick={s.start}
            className="flex-1 h-10 rounded-xl text-sm font-bold border-0 cursor-pointer disabled:opacity-40"
            style={{ background: 'var(--bw-accent-hi)', color: '#000' }}
          >
            {`${TOKEN_ROOMS_ENABLED ? 'Set up' : 'Index'} · ${money(s.total.totalSats, s.rate)}`}
          </button>
          {dismissible && (
            <button
              type="button"
              disabled={s.busy}
              onClick={() => dismissRoomSetup(tokenId)}
              className="h-10 px-4 rounded-xl text-sm font-semibold bg-transparent cursor-pointer disabled:opacity-40"
              style={{ color: '#98A2B3', border: '1px solid #2a2d35' }}
            >
              Not now
            </button>
          )}
        </div>
      ) : null}
      {s.msg && (
        <p className="text-[11px] m-0" style={{ color: '#98A2B3' }}>
          {s.msg}
        </p>
      )}
      {s.sheet}
    </div>
  );
};
