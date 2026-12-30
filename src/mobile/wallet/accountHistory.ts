/**
 * Which account a loaded history belongs to. The wallet's account can be switched in another tab or the side panel while
 * this page is open, so rows are only ever kept with the key of the account they were read for, and only shown (or saved
 * to a file) while that is the account on screen.
 */
import { accountWatch } from '../account/accountWatch';
import type { LoadedHistory } from './historyCache';
import type { HistoryRow } from './txHistory';
import type { Progress } from './txHistoryFetch';

/** A value kept with the account it is about. */
export type Keyed<T> = { key: string; value: T };
/** The value, if it is about this account; otherwise null. */
export const forKey = <T>(held: Keyed<T> | null, key: string): T | null =>
  held && held.key === key ? held.value : null;

export class AccountSwitched extends Error {
  constructor() {
    super('The wallet had another account open while this was loading. Try again.');
    this.name = 'AccountSwitched';
  }
}

type Addresses = { bsvAddress?: string; ordAddress?: string; identityAddress?: string };
type AccountStore = {
  getAndSetStorage: () => Promise<unknown>;
  getCurrentAccountObject: () => { account?: { addresses?: Addresses } };
};

/** An account's own addresses, each once: what its history is read by. */
export const historyAddresses = (a: Addresses | undefined): string[] => [
  ...new Set([a?.bsvAddress, a?.ordAddress, a?.identityAddress].filter((x): x is string => !!x)),
];

/**
 * Loads an account's rows and makes sure they are all its own. Labels, app names and some transactions come from the
 * wallet that is open, which can be switched in another page at any moment. So the open wallet itself is asked who it is
 * (before and after its log is read, through the check `load` is given, and again at the end); the saved selection is
 * read afresh; and any change of it in between counts, even there and back. Otherwise none of what was read is used.
 */
export const forSameAccount = async <T>(
  {
    store,
    addresses,
    openAccount,
    changes = accountWatch.changes,
  }: {
    store: AccountStore;
    addresses: readonly string[];
    /** The identity address of the wallet that is open now (ServiceContext). */
    openAccount: () => Promise<string>;
    changes?: () => number;
  },
  load: (sameAccount: () => Promise<void>) => Promise<T>,
): Promise<T> => {
  const before = changes();
  const own = store.getCurrentAccountObject().account?.addresses;
  const id = own?.identityAddress;
  const check = async () => {
    if (!id || changes() !== before || (await openAccount()) !== id || changes() !== before)
      throw new AccountSwitched();
  };
  if (historyAddresses(own).join(',') !== addresses.join(',')) throw new AccountSwitched();
  const out = await load(check);
  await store.getAndSetStorage();
  const now = historyAddresses(store.getCurrentAccountObject().account?.addresses);
  if (now.join(',') !== addresses.join(',')) throw new AccountSwitched();
  await check();
  return out;
};

/** Signed-but-never-sent payments the wallet holds (not on chain, so not listed). */
export type Unsent = { count: number; sats: number };
export type HistoryState = {
  key: string;
  /** The load this state listens to; anything a different one says is dropped. */
  run: number;
  data: LoadedHistory | null;
  progress: Progress | null;
  refreshing: boolean;
  error: string;
  unsent: Unsent | null;
};

type Read = (key: string) => LoadedHistory | null;
export const freshHistory = (key: string, read: Read): HistoryState => ({
  key,
  run: 0,
  data: read(key),
  progress: null,
  refreshing: false,
  error: '',
  unsent: null,
});
/** What to show for this account now. State still held for another account counts as nothing. */
export const historyFor = (s: HistoryState, key: string, read: Read): HistoryState =>
  s.key === key ? s : freshHistory(key, read);

export type HistoryAction =
  | { type: 'start'; key: string; run: number; manual: boolean; read: Read }
  | { type: 'progress'; run: number; progress: Progress }
  | { type: 'unsent'; run: number; unsent: Unsent }
  | { type: 'done'; run: number; data: LoadedHistory }
  | { type: 'failed'; run: number; error: string };

export const historyReducer = (s: HistoryState, a: HistoryAction): HistoryState => {
  if (a.type === 'start') {
    const now = historyFor(s, a.key, a.read);
    // On open with a cached copy on screen, refresh quietly: no progress bar over rows the person is reading.
    const quiet = !a.manual && !!now.data;
    return {
      ...now,
      run: a.run,
      error: '',
      refreshing: a.manual,
      progress: quiet ? null : { phase: 'Starting', done: 0, total: 1 },
    };
  }
  if (a.run !== s.run) return s; // a late word from an earlier load, or another account's
  switch (a.type) {
    case 'progress':
      return s.progress ? { ...s, progress: a.progress } : s;
    case 'unsent':
      return { ...s, unsent: a.unsent };
    case 'done':
      return { ...s, data: a.data, progress: null, refreshing: false };
    case 'failed':
      return { ...s, error: a.error, progress: null, refreshing: false };
  }
};

/** One load of one account's history. `latest` is false once another load has started: then nothing is shown or kept. */
export const loadHistoryInto = async ({
  key,
  run,
  manual,
  dispatch,
  latest,
  load,
  read,
  write,
  now = Date.now,
}: {
  key: string;
  run: number;
  manual: boolean;
  dispatch: (a: HistoryAction) => void;
  latest: () => boolean;
  /** Reads the rows and checks the account is still the same one (forSameAccount). */
  load: (on: { progress: (p: Progress) => void; unsent: (u: Unsent) => void; now: number }) => Promise<HistoryRow[]>;
  read: Read;
  write: (key: string, v: LoadedHistory) => void;
  now?: () => number;
}): Promise<void> => {
  dispatch({ type: 'start', key, run, manual, read });
  let unsent: Unsent | null = null;
  try {
    const at = now();
    const rows = await load({
      progress: (progress) => dispatch({ type: 'progress', run, progress }),
      unsent: (u) => {
        unsent = u; // shown with the rows, once the account has been checked
      },
      now: at,
    });
    if (!latest()) return;
    const data = { rows, at };
    write(key, data);
    if (unsent) dispatch({ type: 'unsent', run, unsent });
    dispatch({ type: 'done', run, data });
  } catch (e) {
    dispatch({ type: 'failed', run, error: `Couldn't refresh history: ${e instanceof Error ? e.message : String(e)}` });
  }
};

/** Said beside the export buttons while they can't be used. */
export const notReadyText = (s: Pick<HistoryState, 'data' | 'error'>): string =>
  s.data
    ? ''
    : s.error
      ? 'This account’s history didn’t load, so there is nothing to save yet. Press Retry above.'
      : 'This account’s history is still loading. You can save it when it’s here.';
