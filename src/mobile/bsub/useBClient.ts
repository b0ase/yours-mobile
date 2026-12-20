import { useCallback, useEffect, useRef, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { ChatApiError, loadSession, saveSession, type BchatClient } from '../chat/api';
import { kycClient, signedInClient } from '../kyc/kycWallet';
import { B_BALANCE_EVENT } from '../agent/paid';
import { bFailure, fetchBStatus, openBManage, openOutside, parseCredits, startBSubscribe, type BStatus } from './bsub';

/** The signed-in bit-sign client for b credits calls, signing in again once with the wallet's key on a stale session. */
export const useBClient = () => {
  const { apiContext } = useServiceContext();
  return useCallback(
    async <T>(fn: (c: BchatClient) => Promise<T>): Promise<T> => {
      if (!apiContext) throw new Error('Unlock your wallet first.');
      try {
        return await fn(await signedInClient(apiContext));
      } catch (e) {
        if (!(e instanceof ChatApiError) || e.status !== 401) throw e;
        saveSession(null);
        return fn(await signedInClient(apiContext, kycClient()));
      }
    },
    [apiContext],
  );
};

/**
 * The user's b credits status, read when shown, again whenever the app comes back to the front (after Stripe's page), and
 * updated from each credit-paid Ask b turn's `balance` (B_BALANCE_EVENT). null while loading, or when the wallet is
 * locked or the server cannot be reached (nothing is shown then). `signIn: false` (the Wallet's card) only asks when
 * already signed in to bit-sign: opening the Wallet never signs in.
 */
export const useBStatus = ({ signIn = true }: { signIn?: boolean } = {}) => {
  const withClient = useBClient();
  const [status, setStatus] = useState<BStatus | null>(null);
  const known = useRef(false);
  useEffect(() => {
    known.current = status !== null;
  }, [status]);
  const refresh = useCallback(
    async () =>
      !signIn && !loadSession()
        ? null
        : withClient(fetchBStatus).then(
            (s) => {
              setStatus(s);
              return s;
            },
            () => null,
          ),
    [withClient, signIn],
  );
  useEffect(() => {
    void refresh();
    const onShow = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const onBalance = (e: Event) => {
      const units = parseCredits((e as CustomEvent<unknown>).detail);
      if (units === null) return;
      if (known.current) setStatus((s) => (s ? { ...s, units } : s));
      else void refresh(); // not read yet (or the server was away): read the whole status
    };
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener(B_BALANCE_EVENT, onBalance);
    return () => {
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener(B_BALANCE_EVENT, onBalance);
    };
  }, [refresh]);
  return { status, refresh, withClient };
};

/**
 * Status plus the Subscribe / Manage button, shared by the Ask b card and the Wallet's b credits card. `plan` says which
 * button shows: Manage for an active or past-due plan (or after the server says already_subscribed), else Subscribe.
 * `closed` (503 not_configured): subscribing isn't open yet, so no button at all.
 */
export const useBPlan = (opts: { signIn?: boolean } = {}) => {
  const { status, refresh, withClient } = useBStatus(opts);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [closed, setClosed] = useState(false);
  const [forced, setForced] = useState<'manage' | 'subscribe' | null>(null);
  const live = !!status && (status.subscribed || status.status === 'past_due');
  const plan = forced ? forced === 'manage' : live;
  const go = useCallback(async () => {
    setBusy(true);
    setErr('');
    try {
      openOutside(await withClient(plan ? openBManage : startBSubscribe));
    } catch (e) {
      const f = bFailure(e);
      if (f.kind === 'closed') setClosed(true);
      else if (f.kind === 'error') setErr(f.text);
      else {
        setForced(f.kind);
        void refresh();
      }
    } finally {
      setBusy(false);
    }
  }, [plan, withClient, refresh]);
  // A fresh status settles which button shows.
  useEffect(() => setForced(null), [status]);
  return { status, refresh, plan, busy, err, closed, go };
};
