import { useEffect, useSyncExternalStore } from 'react';
import { BUY_CRYPTO_ENABLED, MARKET_ENABLED, SWAP_ENABLED } from '../storeBuild';
import {
  REGION_GATE_ON,
  getRegionStatus,
  exchangeAllowed,
  isRestrictedStatus,
  startRegionCheck,
  subscribeRegion,
  type RegionStatus,
} from './region';

/** The visitor's region status; starts the (once per run) lookup on first use. */
export const useRegionStatus = (): RegionStatus => {
  const s = useSyncExternalStore(subscribeRegion, getRegionStatus, getRegionStatus);
  useEffect(() => {
    void startRegionCheck();
  }, []);
  return s;
};

/** The one gate, as a hook: re-renders when the region answer arrives. */
export const useExchangeAllowed = (): boolean => exchangeAllowed(useRegionStatus());

/** Exchange / Market (and everything that leads to it). */
export const useMarketAllowed = (): boolean => useExchangeAllowed() && MARKET_ENABLED;

/** Swap into BSV. */
export const useSwapAllowed = (): boolean => useExchangeAllowed() && SWAP_ENABLED;

/** Buy BSV (card / bank on-ramps). */
export const useBuyCryptoAllowed = (): boolean => useExchangeAllowed() && BUY_CRYPTO_ENABLED;

/**
 * Price charts (BSV and tokens). Store builds keep theirs exactly as before (the gate is off there); bWalletX hides
 * them from a restricted visitor, so holdings read as plain balances.
 */
export const useChartsAllowed = (): boolean => {
  const s = useRegionStatus();
  return !REGION_GATE_ON || !isRestrictedStatus(s);
};
