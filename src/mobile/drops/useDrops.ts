/**
 * The current account's drops wiring for the UI: engine dependencies, eligibility (contract §7) and the events the
 * host and the Drops screen talk over. Only reached through the lazy imports behind SCAMCITY_DROPS_ENABLED.
 */
import { useEffect, useMemo, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { SCAMCITY_DROPS_LIVE } from '../storeBuild';
import { getPaymail } from '../names/accountName';
import { loadConnectionLog } from '../wallet/connectionLog';
import { eligible, type EngineDeps, type RunResult } from './engine';
import { payDepsFor } from './pay';

/** Asks the host to check now (the Drops screen's "Check drops"). */
export const CHECK_EVENT = 'bwx-drops-check';
/** The host's last check, for the Drops screen. */
export const RESULT_EVENT = 'bwx-drops-result';
export type CheckSummary = { at: number; eligible: boolean; result: RunResult | null };

let lastSummary: CheckSummary | null = null;
export const lastCheck = () => lastSummary;
export const publishCheck = (s: CheckSummary) => {
  lastSummary = s;
  window.dispatchEvent(new CustomEvent(RESULT_EVENT));
};
export const requestCheck = () => window.dispatchEvent(new CustomEvent(CHECK_EVENT));

/** Hosts with a wallet connection grant (History › Connections) plus hosts in the connection log. */
export const connectedHosts = async (): Promise<string[]> => {
  const hosts = Object.keys(await loadConnectionLog());
  try {
    const c = (globalThis as { chrome?: { runtime?: { sendMessage?: (m: unknown) => Promise<unknown> } } }).chrome;
    const r = (await c?.runtime?.sendMessage?.({ action: 'PERMISSIONS_LIST_ALL' })) as {
      success?: boolean;
      data?: { groups?: { originator?: unknown }[] };
    } | null;
    if (r?.success)
      for (const g of r.data?.groups ?? []) if (typeof g.originator === 'string') hosts.push(g.originator);
  } catch {
    /* no background (tests, web edition): the log alone */
  }
  return hosts;
};

/** Whether this account may look for vouchers (contract §7); rechecked on every run. */
export const accountEligible = async (identityAddress: string) =>
  eligible(getPaymail(identityAddress), await connectedHosts());

/** Engine dependencies for the unlocked account, or null while locked / no account. */
export const useDropsDeps = (): EngineDeps | null => {
  const { apiContext, isLocked, chromeStorageService } = useServiceContext();
  const account = chromeStorageService?.getCurrentAccountObject?.()?.account;
  const identityAddress = account?.addresses?.identityAddress;
  const idKey = account?.pubKeys?.identityPubKey;
  return useMemo(() => {
    if (isLocked || !apiContext?.wallet || !identityAddress || !idKey) return null;
    return {
      account: identityAddress,
      idKey,
      wallet: apiContext.wallet,
      fetch: (u: string, i?: RequestInit) => fetch(u, i),
      pay: SCAMCITY_DROPS_LIVE ? payDepsFor(apiContext) : null,
      live: SCAMCITY_DROPS_LIVE,
    };
  }, [apiContext, isLocked, identityAddress, idKey]);
};

/** Re-render on drops state changes (store.ts saveDrops) and on each finished check. */
export const useDropsTick = () => {
  const [n, set] = useState(0);
  useEffect(() => {
    const bump = () => set((x) => x + 1);
    window.addEventListener('bwx-drops-changed', bump);
    window.addEventListener(RESULT_EVENT, bump);
    return () => {
      window.removeEventListener('bwx-drops-changed', bump);
      window.removeEventListener(RESULT_EVENT, bump);
    };
  }, []);
  return n;
};
