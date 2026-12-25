import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { SWAP_ENABLED } from '../storeBuild';
import { SWAP_CARD_ROUTE, isOldExtensionSwapLink, isOldSwapLink } from './changeNow';
import { launchUrlOnce } from '../launchUrl';

/**
 * Old in-app swap links (www.bwallet.space/swap?…, bwalletx://swap?…, an extension #/swap?… hash) open Exchange ›
 * Swap, which is now only the ChangeNOW link card. Nothing in the link is read or carried over. In the store edition
 * (SWAP_ENABLED false) the link is ignored and the app stays on Home.
 */
let pending = false;
const listeners = new Set<() => void>();
const offer = (link?: string | null) => {
  if (!SWAP_ENABLED || !isOldSwapLink(link)) return;
  pending = true;
  listeners.forEach((l) => l());
};
if (SWAP_ENABLED && Capacitor.isNativePlatform()) {
  void CapApp.addListener('appUrlOpen', ({ url }) => offer(url));
  void launchUrlOnce().then((url) => offer(url));
} else if (SWAP_ENABLED && typeof window !== 'undefined' && window.location) {
  pending = isOldExtensionSwapLink(window.location.pathname, window.location.hash);
}

export function OldSwapLinkHost() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!SWAP_ENABLED) return;
    const go = () => {
      if (!pending) return;
      pending = false;
      navigate(SWAP_CARD_ROUTE);
    };
    go();
    listeners.add(go);
    return () => void listeners.delete(go);
  }, [navigate]);
  return null;
}
