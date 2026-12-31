/**
 * A wallet database last opened by a newer version of the app.
 *
 * The storage library's patch (patches/@bopen-io__wallet-toolbox-client*.patch, bwxOpenWalletDb) opens our version 6
 * and the one newer version we know, 7. Anything else it leaves alone and throws this message, the only thing a person
 * can act on. It covers every edition and the USB backup reader, which all open the database through StorageIdb.
 */
export const NEWER_DATABASE_MESSAGE =
  'This wallet was last used by a newer version of the app. Update the app to open it. Nothing was changed.';

/** Also true for the text of one, which is all that crosses from the background to a page. */
export const isNewerDatabase = (error: unknown): boolean =>
  (error instanceof Error ? error.message : typeof error === 'string' ? error : '').includes(NEWER_DATABASE_MESSAGE);
