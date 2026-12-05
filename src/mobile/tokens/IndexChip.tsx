import { useEffect, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { INDEXING_ENABLED } from '../storeBuild';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useSnackbar } from '../../hooks/useSnackbar';
import { pendingFor, recheckPendingIndexing, usePendingIndexing, type PendingToken } from './pendingIndexing';
import { useRoomSetup } from './useRoomSetup';

/**
 * Token rows (Wallet › Tokens, Bsv21TokensList): a small "Not indexed · Index" chip on the user's OWN tokens that
 * 1Sat doesn't list yet (RB, 5 Dec 2026: Settings was the only place to pay; it must be on the token itself). It
 * shows for every pending own token (usePendingIndexing), including one whose Wallet card got "Not now". Tapping
 * it opens the same pay flow as the Wallet card (useRoomSetup: price, confirm sheet, one tx). A token 1Sat hasn't
 * seen yet reads "Not indexed" and says why on tap until the indexer can price it. Tokens you didn't issue: no chip
 * (their token page keeps TokenIndexButton). Nothing in a store build (INDEXING_ENABLED).
 */
export const IndexChip = (props: { tokenId?: string; ticker: string }) =>
  INDEXING_ENABLED ? <Inner {...props} /> : null;

const Inner = ({ tokenId }: { tokenId?: string; ticker: string }) => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const identityAddress = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;
  const list = usePendingIndexing(apiContext, identityAddress, { includeDismissed: true });
  const p = pendingFor(list, tokenId);
  return p ? <Chip token={p} identityAddress={identityAddress} /> : null;
};

/** Keep a tap on the chip (or its sheet, a portal) from also opening, swiping or dragging the row. */
const stop = (e: SyntheticEvent) => e.stopPropagation();
const guard = { onClick: stop, onPointerDown: stop, onMouseDown: stop, onTouchStart: stop, onKeyDown: stop };

const Chip = ({ token, identityAddress }: { token: PendingToken; identityAddress?: string }) => {
  const { apiContext } = useServiceContext();
  const { addSnackbar } = useSnackbar();
  const s = useRoomSetup(token.tokenId, token.ticker, {
    retryUnknown: !!token.unseen,
    onDone: () => {
      addSnackbar(`Paid. $${token.ticker} will show in other wallets within a minute.`, 'success');
      void recheckPendingIndexing(apiContext, identityAddress);
    },
  });
  // A failed payment keeps the chip; say why (a success is announced in onDone).
  useEffect(() => {
    if (s.msg && !s.waiting && !s.busy) addSnackbar(s.msg, 'error');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.msg]);

  const canPay = s.needs && !!s.total;
  const onTap = (e: SyntheticEvent) => {
    e.stopPropagation();
    if (canPay) return s.start();
    if (s.busy) return;
    addSnackbar(
      s.status === undefined
        ? `Checking $${token.ticker} with the 1Sat indexer…`
        : token.unseen && !s.status
          ? `1Sat hasn't seen $${token.ticker} yet. Index appears here once it does, usually after the next block.`
          : `Couldn't reach the 1Sat indexer. Try again in a minute.`,
      'info',
    );
  };

  return (
    <>
      <button
        type="button"
        {...guard}
        onClick={onTap}
        disabled={s.busy}
        aria-label={canPay ? `$${token.ticker} is not indexed. Index it` : `$${token.ticker} is not indexed yet`}
        className="text-[9px] font-bold rounded px-1.5 py-0.5 ml-1.5 border-0 cursor-pointer whitespace-nowrap disabled:opacity-50"
        style={{
          background: canPay ? 'var(--bw-accent-hi)' : 'rgb(var(--bw-accent-rgb)/0.13)',
          color: canPay ? '#000' : 'var(--bw-accent)',
          letterSpacing: '0.02em',
        }}
      >
        {canPay ? 'Not indexed · Index' : 'Not indexed'}
      </button>
      {/* The confirm sheet fills its positioned parent: give it the whole screen, outside the row's transforms. */}
      {s.confirming &&
        createPortal(
          <div {...guard} style={{ position: 'fixed', inset: 0, zIndex: 1000 }}>
            {s.sheet}
          </div>,
          document.body,
        )}
    </>
  );
};
