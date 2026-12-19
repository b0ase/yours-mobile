import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Ticket } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useBackClose } from '../backStack';
import { openDappBrowser } from '../dappBrowser';
import { Panel } from '../home/modules';
import {
  BVX_MY_URL,
  ERROR_TEXT,
  REFRESH_MS,
  VoucherError,
  allowVouchers,
  cachedVouchers,
  fetchVouchers,
  onVouchersChange,
  saveVouchers,
  vouchersAllowed,
  type Voucher,
} from './api';
import { GoldCard, VoucherDetailView, VoucherRows } from './VoucherViews';
import './vouchers.css';

export const EMPTY_TEXT = 'Gift vouchers from bVoucherX shops show here.';

const refreshedThisSession = new Set<string>();

type Load = { k: 'idle' } | { k: 'loading' } | { k: 'error'; msg: string };

/** The current account's vouchers: cached list at once, a quiet refresh when it is stale, codes from memory only. */
const useVouchers = () => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const account = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ?? '';
  const [allowed, setAllowed] = useState(() => vouchersAllowed(account));
  const [list, setList] = useState<Voucher[]>(() => cachedVouchers(account).list);
  const [load, setLoad] = useState<Load>({ k: 'idle' });
  const busy = useRef(false);
  const wallet = apiContext?.wallet;

  const refresh = useCallback(
    async (quiet: boolean) => {
      // Re-check consent right before signing: a revoke since the last render must stop the fetch.
      if (!wallet || busy.current || !vouchersAllowed(account)) return;
      busy.current = true;
      if (!quiet) setLoad({ k: 'loading' });
      try {
        const fresh = await fetchVouchers(wallet);
        // The whole list (and its art URLs) is replaced on every fetch, so a stale URL never sticks.
        if (!vouchersAllowed(account)) return; // revoked while the fetch ran: keep nothing
        setList(fresh);
        saveVouchers(account, fresh);
        setLoad({ k: 'idle' });
      } catch (e) {
        setLoad(quiet ? { k: 'idle' } : { k: 'error', msg: e instanceof VoucherError ? e.message : ERROR_TEXT.failed });
      } finally {
        busy.current = false;
      }
    },
    [wallet, account],
  );

  useEffect(() => {
    setAllowed(vouchersAllowed(account));
    setList(cachedVouchers(account).list);
    return onVouchersChange(() => {
      const ok = vouchersAllowed(account);
      setAllowed(ok);
      if (!ok) setList([]);
    });
  }, [account]);

  useEffect(() => {
    if (!allowed || !wallet) return;
    const { at } = cachedVouchers(account);
    // Codes are never kept on the device: one quiet fetch per session brings them back; after that, when stale.
    if (refreshedThisSession.has(account) && Date.now() - at < REFRESH_MS) return;
    refreshedThisSession.add(account);
    void refresh(at !== 0);
  }, [allowed, wallet, account, refresh]);

  const allow = () => {
    allowVouchers(account);
    setAllowed(true);
    void refresh(false);
  };
  return { allowed, list, load, allow, refresh: () => void refresh(false), ready: !!wallet };
};

/** The Vouchers home module: rows with a preview, tap for the code. */
export const VouchersModule = () => {
  const { allowed, list, load, allow, refresh, ready } = useVouchers();
  const [open, setOpen] = useState<string | null>(null);
  const shown = list.find((v) => v.id === open) ?? null;
  return (
    <>
      <Panel
        title="Vouchers"
        icon={<Ticket size={16} className="bw-home-ico" aria-hidden="true" />}
        collapseKey="vouchers"
        action={
          allowed ? (
            <button
              type="button"
              className="bw-home-link bw-vx-refresh"
              aria-label="Refresh vouchers"
              disabled={load.k === 'loading'}
              onClick={refresh}
            >
              <RefreshCw size={13} className={load.k === 'loading' ? 'bw-vx-spin' : undefined} />
            </button>
          ) : undefined
        }
      >
        {!allowed ? (
          <div className="bw-vx-empty">
            <GoldCard />
            <p className="bw-home-sub m-0">{EMPTY_TEXT}</p>
            <button type="button" className="bw-vx-btn" disabled={!ready} onClick={allow}>
              Show my vouchers
            </button>
          </div>
        ) : list.length ? (
          <VoucherRows list={list} onOpen={setOpen} />
        ) : load.k === 'loading' ? (
          <div className="bw-vx-empty">
            <GoldCard />
            <p className="bw-home-sub m-0">Looking for your vouchers…</p>
          </div>
        ) : (
          <div className="bw-vx-empty">
            <GoldCard />
            <p className="bw-home-sub m-0">{EMPTY_TEXT}</p>
          </div>
        )}
        {load.k === 'error' && (
          <p className="bw-home-sub m-0 bw-vx-error" role="status">
            {load.msg}
          </p>
        )}
      </Panel>
      {shown && <VoucherDetail v={shown} onClose={() => setOpen(null)} onRefresh={refresh} />}
    </>
  );
};

// ── Detail ──────────────────────────────────────────────────────────────────────────────────────────────────

const VoucherDetail = ({ v, onClose, onRefresh }: { v: Voucher; onClose: () => void; onRefresh: () => void }) => {
  useBackClose(true, onClose);
  return createPortal(
    <VoucherDetailView
      v={v}
      onClose={onClose}
      onRefresh={onRefresh}
      onOpenSite={() => void openDappBrowser(BVX_MY_URL)}
    />,
    document.body,
  );
};

export default VouchersModule;
