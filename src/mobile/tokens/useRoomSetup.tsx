import { useEffect, useRef, useState } from 'react';
import { SendConfirmation } from '../../components/SendConfirmation';
import { useApprovedPayments } from '../../hooks/useApprovedPayments';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useTheme } from '../../hooks/useTheme';
import { useSnackbar } from '../../hooks/useSnackbar';
import { indexAutoPay } from './indexAutoPay';
import { markIndexingPaid } from './pendingIndexing';
import {
  getFundRecord,
  indexPayKey,
  indexPayPending,
  needsIndexFunding,
  overlayStatus,
  resolveIndexPay,
  txNote,
  type OverlayStatus,
} from './indexFund';
import { STILL_SENDING_TEXT, clearPending, getPending, isStillSending, onSettled } from '../payWait';
import {
  chargeUsd,
  fetchServerSetupFee,
  freeRoomNote,
  payRoomSetup,
  setupFeeFor,
  setupFeeSats,
  setupTotal,
  type ServerSetupFee,
} from './roomSetup';
import { money, moneyWithSats, useBsvUsd } from '../money/money';
import { TOKEN_ROOMS_ENABLED } from '../storeBuild';

/**
 * The shared "List $X on 1Sat" flow (roomSetup.ts; rooms themselves are free, RB 6 Dec 2026) for the Wallet card, Settings › My tokens and
 * Chat: reads the overlay status (read-only), prices indexer + bCorp fee, and pays only after a tap:
 * one tap under Settings → Payments → "Index own tokens" (indexAutoPay), else the confirm sheet.
 * `status` undefined = loading, null = the indexer didn't answer (offer nothing).
 */
export const useRoomSetup = (
  tokenId: string,
  ticker: string,
  {
    exchangeRate = 0,
    onDone,
    issuer = true,
    retryUnknown = false,
  }: {
    exchangeRate?: number;
    onDone?: () => void;
    /** false: a holder, not the issuer: no bCorp fee. */ issuer?: boolean;
    /** Ask the indexer again every 30 s (up to 30 min) while it doesn't know the token: a just-minted one. */
    retryUnknown?: boolean;
  } = {},
) => {
  const { addSnackbar } = useSnackbar();
  const { apiContext: wallet } = useServiceContext();
  const { apiContext, once } = useApprovedPayments(wallet);
  const { theme } = useTheme();
  const live = useBsvUsd();
  const rate = exchangeRate > 0 ? exchangeRate : live;
  const [status, setStatus] = useState<OverlayStatus | null | undefined>(undefined);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState(false);
  // The server decides the bCorp fee (first 1,000 rooms free). Loading or failed = free.
  const [serverFee, setServerFee] = useState<ServerSetupFee | undefined>(undefined);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (!issuer) return;
    let on = true;
    void fetchServerSetupFee().then((f) => on && setServerFee(f));
    return () => {
      on = false;
    };
  }, [issuer]);

  useEffect(() => {
    let on = true;
    overlayStatus(apiContext, tokenId)
      .then((s) => on && setStatus(s))
      .catch(() => on && setStatus(null));
    return () => {
      on = false;
    };
  }, [apiContext, tokenId, tries]);

  useEffect(() => {
    if (!retryUnknown || status !== null || tries >= 60) return;
    const t = window.setTimeout(() => setTries((n) => n + 1), 30_000);
    return () => window.clearTimeout(t);
  }, [retryUnknown, status, tries]);

  // A payment that didn't answer in time (mobile/payWait.ts): "Still sending" until the wallet or the chain settles it,
  // and never a second payment meanwhile, across reloads too (RB, 6 Dec 2026).
  const [sending, setSending] = useState(() => indexPayPending(tokenId));
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const settled = (outcome: 'sent' | 'none', txid?: string, error?: string, waiting?: string) => {
    if (!mounted.current) return;
    setSending(false);
    if (outcome === 'sent') {
      setDone(true);
      setMsg(waiting ?? `Sent. It landed${txNote(txid)}. $${ticker} will show within a minute.`);
      if (!waiting) addSnackbar(`Your payment for $${ticker} landed`, 'success');
      markIndexingPaid(tokenId);
      setTries((n) => n + 1);
      onDone?.();
    } else {
      setMsg(error && /Nothing was (sent|paid)/i.test(error) ? error : `Nothing was sent. ${error ?? ''}`.trim());
    }
  };
  // 1Sat lists the token now, and this payment was what lists it: it landed, whatever the wallet still says.
  useEffect(() => {
    if (!sending || !status || needsIndexFunding(status)) return;
    const p = getPending(indexPayKey(tokenId));
    if (p && !p.activates) return; // a top-up of a listed token: the chain or credits check settles it
    clearPending(indexPayKey(tokenId));
    settled('sent');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sending, status, tokenId]);
  useEffect(() => {
    let on = true;
    const key = indexPayKey(tokenId);
    const off = onSettled((s) => s.key === key && on && settled(s.outcome, s.txid, s.error, s.waiting));
    // Opened (or reloaded) with one unresolved: ask the wallet and the chain now, then every 30 s while it stays so.
    let t: number | undefined;
    const check = async () => {
      if (!indexPayPending(tokenId)) return;
      setSending(true);
      setMsg(STILL_SENDING_TEXT);
      const r = await resolveIndexPay(apiContext, tokenId);
      if (!on) return;
      if (r.state === 'sent') settled('sent', r.txid);
      else if (r.state === 'none') settled('none', undefined, 'Nothing was sent. You can pay again.');
      else if (r.state === 'pending') {
        setTries((n) => n + 1); // and look at 1Sat again (the effect above clears "Sending" once it lists the token)
        t = window.setTimeout(() => void check(), 30_000);
      } else if (on) setSending(false);
    };
    void check();
    return () => {
      on = false;
      off();
      if (t) window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiContext, tokenId]);

  // Already paid from this device and waiting for the indexer: never offer to pay twice.
  const paid = !!getFundRecord(tokenId);
  const needs = !!status && needsIndexFunding(status) && !paid && !done && !sending;
  /** Paid (here or earlier on this device), the indexer not caught up yet. */
  const waiting = !!status && needsIndexFunding(status) && (paid || done);
  const open = !!status && !needsIndexFunding(status);
  // Priced once per render; the confirm sheet freezes it (quote) so what is shown is what is paid.
  const [quote, setQuote] = useState<ReturnType<typeof setupTotal> | null>(null);
  const total = status ? setupTotal(status, setupFeeFor(setupFeeSats(chargeUsd(serverFee), rate), issuer)) : null;

  const pay = async (t: NonNullable<typeof total>, oneTap = false) => {
    if (!status) return setConfirming(false);
    setBusy(true);
    setMsg('');
    try {
      const r = await payRoomSetup(apiContext, tokenId, ticker, status, t.feeSats);
      setDone(true);
      setMsg(
        r.waiting
          ? r.waiting
          : TOKEN_ROOMS_ENABLED
            ? `Done. $${ticker} will show in other wallets and the Market within a minute${txNote(r.txid)}.`
            : `Done. $${ticker} will show in other wallets within a minute${txNote(r.txid)}.`,
      );
      if (oneTap && !r.waiting)
        addSnackbar(
          TOKEN_ROOMS_ENABLED
            ? `Paid ${moneyWithSats(t.totalSats, rate)} to list $${ticker} on 1Sat`
            : `Paid ${moneyWithSats(t.totalSats, rate)} to index $${ticker}`,
          'success',
        );
      markIndexingPaid(tokenId);
      onDone?.();
    } catch (e) {
      // No answer in time: it may still go out. Say so, and hold the button until it is settled (onSettled above).
      if (isStillSending(e)) setSending(true);
      setMsg(
        e instanceof Error
          ? e.message
          : TOKEN_ROOMS_ENABLED
            ? 'Could not send the listing payment'
            : 'Could not send the indexing payment',
      );
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const start = () => {
    if (!total || busy) return;
    if (sending || indexPayPending(tokenId)) {
      setSending(true);
      setMsg(STILL_SENDING_TEXT);
      return;
    }
    setQuote(total);
    // One tap under the threshold (total incl. network fee); otherwise the confirm sheet.
    if (indexAutoPay.take(total.totalSats, rate).ok) void once(() => pay(total, true));
    else setConfirming(true);
  };

  const sheet = (
    <SendConfirmation
      show={confirming && !!quote}
      theme={theme}
      lineItems={
        quote
          ? [
              // Exact sats for every part, so what is shown is what is signed.
              { address: 'Deposit (1Sat)', amount: moneyWithSats(quote.indexSats, rate) },
              // SendConfirmation truncates labels over 16 characters: keep them short.
              ...(quote.feeSats > 0
                ? [{ address: 'Listing (bCorp)', amount: moneyWithSats(quote.feeSats, rate) }]
                : []),
              { address: 'Network fee', amount: moneyWithSats(quote.networkSats, rate) },
            ]
          : []
      }
      total={moneyWithSats(quote?.totalSats ?? 0, rate)}
      isProcessing={busy}
      onConfirm={(id) => quote && void once(() => pay(quote), id)}
      onCancel={() => !busy && setConfirming(false)}
    />
  );

  /** "No bCorp fee: one of the first 1,000 tokens listed (N left)" for the issuer while the offer lasts, else ''. */
  const freeNote = issuer ? freeRoomNote(serverFee) : '';

  return { status, needs, waiting, open, total, rate, busy, msg, start, sheet, freeNote, confirming, sending };
};

/** "List on 1Sat · $1.93" (rooms themselves are free: RB, 6 Dec 2026) */
export const setupLabel = (totalSats: number, rate: number, prefix = TOKEN_ROOMS_ENABLED ? 'List on 1Sat' : 'Index') =>
  `${prefix} · ${money(totalSats, rate)}`;
