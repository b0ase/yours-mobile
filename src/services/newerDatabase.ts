/**
 * A wallet database last opened by a newer version of the app.
 *
 * The storage library's patch (patches/@bopen-io__wallet-toolbox-client*.patch, bwxOpenWalletDb) opens our version 6
 * and the one newer version we know, 7. Anything else it leaves alone and throws this message, the only thing a person
 * can act on. It covers every edition and the USB backup reader, which all open the database through StorageIdb.
 */
export const NEWER_DATABASE_MESSAGE =
  'This wallet was last used by a newer version of the app. Update the app to open it. Nothing was changed.';

/** Lock screen: said instead of offering to remove the wallet, whose database may hold records nothing else has. */
export const NEWER_DATABASE_KEEP =
  "This wallet was last used by a newer version of the app, so it can't be removed from here: some of its records may be only on this device. Update the app first, then unlock it. If you can't update, email support@bwalletx.com.";
/** Asks the background whether the wallet's database is newer than this app can open. Looks only. */
export const NEWER_DATABASE_ACTION = 'WALLET_DATABASE_NEWER';

type Runtime = { sendMessage: (m: { action: string }) => Promise<unknown> };
/** False when it can't be told (an old browser, no answer in time): the usual warning is then shown. */
export const databaseIsNewer = async (runtime: Runtime, ms = 4_000): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      runtime.sendMessage({ action: NEWER_DATABASE_ACTION }),
      new Promise((done) => (timer = setTimeout(done, ms))),
    ]);
    return (answer as { data?: { newer?: unknown } } | undefined)?.data?.newer === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

/** Also true for the text of one, which is all that crosses from the background to a page. */
export const isNewerDatabase = (error: unknown): boolean =>
  (error instanceof Error ? error.message : typeof error === 'string' ? error : '').includes(NEWER_DATABASE_MESSAGE);
