/* eslint-disable @typescript-eslint/no-explicit-any */
import { listen } from '@tauri-apps/api/event';
import { getCurrent } from '@tauri-apps/plugin-deep-link';
import { offerPairLink } from '../pair/links';
import { offerSubscribeLink } from '../pots/subscribeLink';
import { offerAppLink } from '../spaces/inviteLinks';
import { SUBSCRIPTIONS_ENABLED } from '../storeBuild';
import { LOCK_NOW_EVENT } from '../../utils/lockTimeout';
import { isAppUrl } from './links';

/**
 * bWalletX Desktop (Tauri) after the UI has loaded (main.ts):
 * - bwalletx:// links (at launch, and while running via the `app-url` event from src-tauri/src/lib.rs) go to the
 *   same handlers the phone apps feed from Capacitor's appUrlOpen (pair/links.ts, spaces/inviteLinks.ts,
 *   pots/subscribeLink.ts), so each link type keeps one parser. Each handler ignores links that are not its kind.
 * - Tray › Lock wallet drops the session passKey and expires the session. The background lets go of the keys at
 *   once (WALLET_LOCKED, as the lock button does), and so does the lock screen come up (LOCK_NOW_EVENT).
 */
export const routeAppUrl = (url: string) => {
  if (!isAppUrl(url)) return;
  offerPairLink(url);
  if (SUBSCRIPTIONS_ENABLED && offerSubscribeLink(url)) return;
  offerAppLink(url);
};

/** Tray › Lock wallet. */
export const lockFromTray = async (chrome: any, page: EventTarget = window) => {
  await chrome.storage.session.remove('passKey');
  await chrome.storage.local.set({ lastActiveTime: 0 });
  void Promise.resolve(chrome.runtime.sendMessage({ action: 'WALLET_LOCKED' })).catch(() => undefined);
  page.dispatchEvent(new Event(LOCK_NOW_EVENT));
};

export const initDesktop = async (chrome: any) => {
  await listen<string[]>('app-url', (e) => e.payload.forEach(routeAppUrl));
  try {
    const launch = await getCurrent();
    launch?.forEach(routeAppUrl);
  } catch (e) {
    console.warn('[desktop] launch link unavailable', e);
  }
  await listen('tray-lock', () => lockFromTray(chrome));
};
