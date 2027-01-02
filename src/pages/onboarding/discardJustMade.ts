/**
 * Back on the first step of "Create wallet" leaves. The wallet was stored when its words were made, so what was stored
 * then is taken away again, if it is certain that nobody has it: otherwise the page just leaves it where it is.
 * Pressing Generate again is the same question: one run of Create makes one account (makeRoom).
 *
 * ⚠ This clears everything the wallet stores, with no warning. So all of it is asked of storage now, never of this
 * page's own copy: another window may have opened the wallet, or added an account, since this page last looked.
 */
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { withStoredKeys } from '../../utils/keyLock';

const OPENED = (id: string) => `bwx.walletOpened.${id}`;
/** The pages before a wallet is entered. Any other one shows the wallet, and may show an address of it. */
const BEFORE_ENTERING = new Set(['/', '/create-wallet', '/restore-wallet', '/import-wallet', '/master-restore']);

/** Called on every page change. Written at once (localStorage), where every window of this wallet can see it. */
export const noteWalletOpened = (id: string | undefined, path: string): void => {
  if (!id || BEFORE_ENTERING.has(path)) return;
  try {
    if (!localStorage.getItem(OPENED(id))) localStorage.setItem(OPENED(id), '1');
  } catch {
    /* no storage: then discardJustMade can't read it either, and leaves the wallet */
  }
};

type Store = Pick<ChromeStorageService, 'getAndSetStorage' | 'clear'>;
export type JustMade = { id: string; stored: string };
/** What is stored about all accounts, read now. Undefined: it can't be read. */
const accountsNow = async (cs: Store): Promise<Record<string, unknown> | undefined> => {
  const s = await cs.getAndSetStorage();
  return s?.accounts as Record<string, unknown> | undefined;
};

/** The account this page has just made, as it was stored. Null: it isn't the only one, so it is never taken away. */
export const justMade = async (cs: Store, id: string): Promise<JustMade | null> => {
  const all = await accountsNow(cs).catch(() => undefined);
  return all && Object.keys(all).length === 1 && all[id] ? { id, stored: JSON.stringify(all[id]) } : null;
};

/**
 * Clears what was stored, only if the one account there is the one this page made, it is exactly as it was made, and no
 * window has opened it. Under the lock every new account is written with. False: nothing was touched.
 */
export const discardJustMade = (cs: Store, made: JustMade | null): Promise<boolean> =>
  withStoredKeys(async () => {
    if (!made) return false;
    try {
      const all = await accountsNow(cs);
      if (!all || Object.keys(all).join() !== made.id || JSON.stringify(all[made.id]) !== made.stored) return false;
      // Last, and with nothing waited for between it and the clearing.
      if (localStorage.getItem(OPENED(made.id))) return false;
    } catch {
      return false;
    }
    await cs.clear();
    await cs.getAndSetStorage().catch(() => undefined); // this page's copy goes too
    return true;
  });

/**
 * Before new words are made for a new wallet. 'empty': nothing is here. 'replaced': this page's own, untouched account
 * was, and is gone, so its words no longer count. 'here': somebody has a wallet here, and nothing was touched.
 * `keep`: a backup file or a passkey of this page's account was saved, so it stays.
 */
export const makeRoom = async (
  cs: Store & Pick<ChromeStorageService, 'getAllAccounts'>,
  made: JustMade | null,
  keep: boolean,
): Promise<'empty' | 'replaced' | 'here'> => {
  if (!keep && (await discardJustMade(cs, made))) return 'replaced';
  await cs.getAndSetStorage();
  return cs.getAllAccounts().length ? 'here' : 'empty';
};

/**
 * The same question without touching anything: would makeRoom make room? Asked before something else is made for the
 * new wallet (a passkey), which can still be cancelled; the earlier words must still count then.
 */
export const hasRoom = async (
  cs: Store & Pick<ChromeStorageService, 'getAllAccounts'>,
  made: JustMade | null,
  keep: boolean,
): Promise<boolean> => {
  const all = (await accountsNow(cs)) ?? {};
  if (!Object.keys(all).length) return true;
  if (keep || !made || Object.keys(all).join() !== made.id || JSON.stringify(all[made.id]) !== made.stored)
    return false;
  return !localStorage.getItem(OPENED(made.id));
};

/** What opens after this page: the account whose words it showed, another one, or is that account 'gone'? */
export const openNext = async (cs: Store, id: string): Promise<'this' | 'other' | 'gone'> => {
  const s = await cs.getAndSetStorage();
  if (!id || !(s?.accounts as Record<string, unknown> | undefined)?.[id]) return 'gone';
  return s?.selectedAccount === id ? 'this' : 'other';
};
