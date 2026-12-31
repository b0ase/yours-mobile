/**
 * A wallet database last opened by a newer version of the app.
 *
 * The storage library's patch (patches/@bopen-io__wallet-toolbox-client*.patch, bwxOpenWalletDb) opens our version 6
 * and the one newer version we know, 7. Anything else it leaves alone and throws this message, the only thing a person
 * can act on. It covers every edition and the USB backup reader, which all open the database through StorageIdb.
 */
import { within } from '../utils/settleWithin';

export const NEWER_DATABASE_MESSAGE =
  'This wallet was last used by a newer version of the app. Update the app to open it. Nothing was changed.';

/** Lock screen: said instead of offering to remove the wallet, whose database may hold records nothing else has. */
export const NEWER_DATABASE_KEEP =
  "This wallet was last used by a newer version of the app, so it can't be removed from here: some of its records may be only on this device. Update the app first, then unlock it. If you can't update, email support@bwalletx.com.";
/** One more line on the usual removal sheet when the version can't be told. */
export const NEWER_DATABASE_UNKNOWN =
  "We couldn't check whether a newer version of the app has used this wallet. If one has, update the app before you remove anything.";
/** The removal was started without that line, and by then the version could not be told. */
export const NEWER_DATABASE_ASK_AGAIN = "Couldn't check the wallet's records, so nothing was removed.";

/** Every database the storage library makes for a wallet ('wallet-toolbox-mainnet' in every edition today). */
export const isWalletDatabase = (name?: string): name is string => !!name?.startsWith('wallet-toolbox-');

export type NewerCheck = {
  idb?: Partial<Pick<IDBFactory, 'databases'>>;
  /** Is this database one the app can't open? Looks only; undefined when it can't be told (the library patch). */
  isNewer?: (name: string) => Promise<boolean | undefined>;
  /** For each look. */
  ms?: number;
};
const askLibrary = async (name: string): Promise<boolean | undefined> => {
  const { StorageIdb } = await import('@bsv/wallet-toolbox-client');
  return (
    StorageIdb as unknown as { bwxDatabaseIsNewer: (n: string) => Promise<boolean | undefined> }
  ).bwxDatabaseIsNewer(name);
};

/** Has a newer app used any wallet database on this device? 'yes' when one has, whatever the others say. */
export const newerDatabaseHere = async ({
  idb = globalThis.indexedDB,
  isNewer = askLibrary,
  ms = 8_000,
}: NewerCheck = {}): Promise<'yes' | 'no' | 'unknown'> => {
  let names: string[];
  try {
    if (typeof idb?.databases !== 'function') return 'unknown';
    names = (await within(async () => idb.databases!(), ms, 'Listing databases'))
      .map((d) => d.name)
      .filter(isWalletDatabase);
  } catch {
    return 'unknown';
  }
  const answers = await Promise.all(
    names.map((name) => within(() => isNewer(name), ms, 'Checking a database').catch(() => undefined)),
  );
  if (answers.includes(true)) return 'yes';
  return answers.every((a) => a === false) ? 'no' : 'unknown';
};

/** Also true for the text of one, which is all that crosses from the background to a page. */
export const isNewerDatabase = (error: unknown): boolean =>
  (error instanceof Error ? error.message : typeof error === 'string' ? error : '').includes(NEWER_DATABASE_MESSAGE);
