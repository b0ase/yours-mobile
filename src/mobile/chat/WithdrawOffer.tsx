import { useEffect, useRef, useState } from 'react';
import { sendMessageAsync } from '../../utils/chromeHelpers';
import {
  PRIVATE_OFFER_HELD,
  PRIVATE_OFFER_WITHDRAW,
  WITHDRAWN_ROOM_PENDING_LINE,
  WITHDRAW_OFFER_LABEL,
  withdrawResultLine,
  type WithdrawResult,
} from '../../services/swapAction';
import { getChatAccount } from './chatAccount';
import { flushWithdrawNotices, notifyOfferWithdrawn, type SendNotice } from './offerWithdrawNotice';

type Held = { success?: boolean; data?: { held?: { ref: string }[]; feeSats?: number | null } };

/**
 * The seller's Withdraw on an open private offer (owner, 5 Dec 2026), under the room's offer banner. Shown only when
 * this device holds the offer's tokens (background PRIVATE_OFFER_HELD). One confirm step, then the wallet spends the
 * held output back to this wallet (swapActions withdrawSwap), so the signed half the room holds can't be completed.
 * Un-reserving alone would leave that half valid. bWalletX only (PendingDocBanner renders it behind
 * PRIVATE_OFFERS_ENABLED).
 *
 * Then the room is told (bit-sign #846, chat/offerWithdrawNotice.ts) so it shows "Offer withdrawn". When that can't
 * reach bChatX the withdraw still stands; the notice is sent again the next time a room opens.
 */
const WithdrawOffer = ({ offerRef, ticker, send }: { offerRef: string; ticker: string; send?: SendNotice }) => {
  const [held, setHeld] = useState(false);
  const [step, setStep] = useState<'idle' | 'confirm' | 'busy' | 'done'>('idle');
  const [line, setLine] = useState('');
  // The token indexer's fee for the withdraw (b-Aware 881): shown on the confirm step, and the most the wallet pays.
  const [feeSats, setFeeSats] = useState<number | null>(null);
  // Notices an earlier withdraw couldn't deliver go again whenever a room with an offer opens.
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const s = sendRef.current;
    if (s) void flushWithdrawNotices(s, getChatAccount());
  }, []);
  useEffect(() => {
    let live = true;
    sendMessageAsync<Held>({ action: PRIVATE_OFFER_HELD, ref: offerRef })
      .then((r) => {
        if (!live) return;
        setHeld(!!r?.success && !!r.data?.held?.some((h) => h.ref === offerRef));
        setFeeSats(typeof r?.data?.feeSats === 'number' ? r.data.feeSats : null);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [offerRef]);
  if (!held && step !== 'done') return null;

  const withdraw = async () => {
    setStep('busy');
    const r = await sendMessageAsync({
      action: PRIVATE_OFFER_WITHDRAW,
      ref: offerRef,
      ...(feeSats !== null ? { maxFeeSats: feeSats } : {}),
    }).catch((e: unknown) => ({
      success: false,
      error: e instanceof Error ? e.message : String(e),
    }));
    let text = withdrawResultLine(r);
    const d = (r as { data?: Partial<WithdrawResult> } | null)?.data;
    if (r?.success && d?.withdrawn === true && d.txid && d.signature) {
      const told =
        !!send &&
        (await notifyOfferWithdrawn(send, {
          ticker,
          ref: offerRef,
          txid: d.txid,
          signature: d.signature,
          account: getChatAccount(),
        }).catch(() => false));
      if (!told) text = WITHDRAWN_ROOM_PENDING_LINE;
    }
    setLine(text);
    setStep(r?.success ? 'done' : 'idle');
    if (r?.success) setHeld(false);
  };

  const quiet = { background: 'rgba(0,0,0,0.3)', color: 'var(--bw-accent-hi)' };
  return (
    <div className="mx-3 mt-1.5 flex flex-col gap-1.5" data-testid="withdraw-offer">
      {step === 'confirm' || step === 'busy' ? (
        <>
          <div className="text-[11px]" style={{ color: '#8a8f98' }}>
            The tokens move back to you in one small transaction (the wallet pays the network fee
            {feeSats ? `, plus the token indexer's fee of ${feeSats.toLocaleString()} sats` : ''}). The other party
            can't complete this offer after that.
          </div>
          <div className="flex gap-1.5">
            <button
              type="button"
              disabled={step === 'busy'}
              onClick={() => void withdraw()}
              className="flex-1 rounded-xl px-3 py-2 text-[13px] font-bold border-0"
              style={{ background: 'var(--bw-accent-hi)', color: '#1a1300' }}
            >
              {step === 'busy' ? 'Withdrawing…' : 'Withdraw now'}
            </button>
            <button
              type="button"
              disabled={step === 'busy'}
              onClick={() => setStep('idle')}
              className="flex-1 rounded-xl px-3 py-2 text-[13px] font-bold border-0"
              style={quiet}
            >
              Keep the offer
            </button>
          </div>
        </>
      ) : step === 'idle' ? (
        <button
          type="button"
          onClick={() => setStep('confirm')}
          className="rounded-xl px-3 py-2 text-[12px] font-bold border-0 text-left"
          style={quiet}
        >
          {WITHDRAW_OFFER_LABEL}
        </button>
      ) : null}
      {line && (
        <div className="text-[11px]" style={{ color: '#8a8f98' }} role="status">
          {line}
        </div>
      )}
    </div>
  );
};

export default WithdrawOffer;
