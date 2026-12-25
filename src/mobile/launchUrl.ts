/**
 * The link the phone app was opened with, handed over once.
 *
 * iOS (and Android's intent) keep returning the LAST opened link from getLaunchUrl() for as long as the app runs, and
 * an account switch reloads the page, so every link handler read the same link again. A website QR code scanned
 * earlier came back as "Couldn't connect. This code has expired", with nothing on screen to explain it (owner,
 * 25 Dec 2026). A link that was already dealt with is remembered for this run of the app (sessionStorage survives a
 * reload, not a restart). Tapping or scanning the same link again arrives through appUrlOpen, which is not filtered.
 */
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

export type LaunchApp = Pick<typeof CapApp, 'getLaunchUrl'>;
const DONE = 'bwallet.launchUrl.done';

const read = async (app: LaunchApp): Promise<string | undefined> => (await app.getLaunchUrl())?.url || undefined;

/** The launch link, or undefined when there is none or it was already dealt with before a reload. */
export const launchUrlOnce = async (app: LaunchApp = CapApp): Promise<string | undefined> => {
  const url = await read(app);
  if (!url) return undefined;
  try {
    if (sessionStorage.getItem(DONE) === url) return undefined;
  } catch {
    /* no session storage: as before */
  }
  return url;
};

/** Before a reload that ends what the user was doing (an account switch): the last link must not open again. */
export const markLaunchUrlDone = async (app?: LaunchApp): Promise<void> => {
  if (!app && !Capacitor.isNativePlatform()) return;
  try {
    // Never hold a reload up: the bridge normally answers in a few milliseconds.
    const url = await Promise.race([read(app ?? CapApp), new Promise<undefined>((r) => setTimeout(r, 500))]);
    if (url) sessionStorage.setItem(DONE, url);
  } catch {
    /* not native, or no session storage */
  }
};
