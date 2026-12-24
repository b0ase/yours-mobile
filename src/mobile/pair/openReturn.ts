import { Capacitor } from '@capacitor/core';
import {
  returnTarget,
  returnUrlFor,
  type ReturnExtra,
  type ReturnPlan,
  type ReturnPlatform,
} from '../../pair/returnTo';
import { YoursNative, type YoursNativePlugin } from '../native';

/** Which opener this shell uses: the phone apps by OS; the web wallet (and anything else) opens the https URL. */
export const returnPlatform = (): ReturnPlatform => {
  const p = Capacitor.getPlatform();
  return p === 'ios' || p === 'android' ? p : 'web';
};

/** The URL that sends the user back for a claimed plan (fragment `#bwx=ok&rid=…`), for this shell. */
export const returnHref = (plan: NonNullable<ReturnPlan>, platform = returnPlatform(), extra?: ReturnExtra) =>
  returnUrlFor(returnTarget(plan.ret, plan.rid, extra), plan.b, platform);

/**
 * Send the user back to the site, in the browser they came from. In the phone apps an https URL must never go through
 * window.open: routeWindowOpen (dappBrowser.ts) sends that to the wallet's own dApp browser, which doesn't have the
 * pairing the site saved in Safari / Chrome, so the sign-in was lost there.
 * - iOS: https through the native opener; googlechromes:// and firefox:// through window.open (the system opens them).
 * - Android: intent:// through the native opener; a browser we don't know gets an intent with no package (the default).
 * - Web wallet: a new tab, so this wallet tab stays alive for the site's requests.
 * Rejects when no browser opened; the "done" screen keeps its Return button.
 */
export async function openReturn(
  plan: NonNullable<ReturnPlan>,
  extra?: ReturnExtra,
  platform = returnPlatform(),
  native: Pick<YoursNativePlugin, 'openInBrowser' | 'openIntentUri'> = YoursNative,
): Promise<void> {
  const href = returnHref(plan, platform, extra);
  if (platform === 'android') {
    const plain = `intent://${href.slice('https://'.length)}#Intent;scheme=https;end`;
    return native.openIntentUri!({ uri: href.startsWith('intent://') ? href : plain });
  }
  if (platform === 'ios' && href.startsWith('https://')) return native.openInBrowser!({ url: href });
  window.open(href, '_blank', 'noopener');
}
