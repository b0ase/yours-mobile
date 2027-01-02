/**
 * What this device remembers about account syncing: root key `accountSync` of storage.local, beside `accounts`, so a
 * wiped or restored wallet never keeps one without the other. No keys and nothing secret is in it.
 */
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import type { Meta } from './bundle';
import type { SyncProblem } from './protocol';

export type AccountSyncState = {
  v: 1;
  on: boolean;
  /** The account whose key locks the copy. */
  main?: { address: string; key: string };
  /** Number of the last copy this device read or saved. null = none yet since it was turned on. */
  version: number | null;
  lastSyncedAt?: number;
  lastTriedAt?: number;
  problem?: SyncProblem | null;
  /** Turned off here because the copy was deleted from another device. */
  offBecause?: 'deleted' | null;
  /** Turned off here, copy left on the server. */
  copyKept?: boolean;
  /** Per account: the copy this device last saw (merge.ts). */
  base: Record<string, Meta>;
  /** Accounts this device has had in sync. One gone from storage without being in `removed` was lost: it comes back. */
  known: Record<string, true>;
  /** Removed on this device by the user (Delete account): never added back by itself. */
  removed: Record<string, { name: string; at: number }>;
  /** Accounts made on this device by Add account (fresh words), so they are the user's own. */
  made: Record<string, true>;
  /** Other accounts the user chose to include. */
  chosen: Record<string, true>;
  /** Accounts the user left out when turning it on, whoever made them. Until they are included they are never sent. */
  leftOut?: Record<string, true>;
  /** Taken out of the copy on this device, and not saved yet: the next save drops them. */
  takeOut?: Record<string, true>;
  /** Accounts the copy says were taken out, as far as this device has seen. */
  outSeen?: Record<string, true>;
  /** Accounts that came from a copy, and the main account of that copy. */
  arrived?: Record<string, string>;
  /** Earlier main accounts of this device whose copy was left on the server when another one was picked. */
  left?: string[];
  /** Agent accounts and pots that arrived stopped and haven't been resumed here. */
  pausedHere: Record<string, true>;
  /** Accounts that couldn't be added here or sent from here, by id. */
  skipped?: string[];
};

export const emptyState = (): AccountSyncState => ({
  v: 1,
  on: false,
  version: null,
  base: {},
  known: {},
  removed: {},
  made: {},
  chosen: {},
  pausedHere: {},
});

export const stateOf = (stored: AccountSyncState | null | undefined): AccountSyncState => ({
  ...emptyState(),
  ...(stored?.v === 1 ? stored : {}),
});

export const SYNC_EVENT = 'bwallet:account-sync';

/** Re-read, change, write the whole record (nested removals must stick, so no merge). */
export const updateState = async (
  store: ChromeStorageService,
  change: (s: AccountSyncState) => AccountSyncState,
): Promise<AccountSyncState> => {
  const next = change(stateOf((await store.getAndSetStorage())?.accountSync));
  await store.replaceTopLevel({ accountSync: next });
  try {
    window.dispatchEvent(new Event(SYNC_EVENT));
  } catch {
    /* no window */
  }
  return next;
};

/** Add account made this one with fresh words (CreateAccount). A note on this device only; nothing is sent. */
export const noteAccountMade = async (store: ChromeStorageService, id: string): Promise<void> => {
  await updateState(store, (s) => ({ ...s, made: { ...s.made, [id]: true } }));
};

const without = <T>(r: Record<string, T>, id: string): Record<string, T> => {
  const { [id]: _gone, ...rest } = r;
  return rest;
};

/**
 * The user is removing this account from this device (engine.ts removeAccountHere), so syncing must not put it back. Only this
 * counts as removed: an account that goes missing any other way was lost, and the next sync brings it back.
 */
export const noteAccountRemoved = async (store: ChromeStorageService, id: string, now = Date.now()): Promise<void> => {
  const name = store.getAllAccounts().find((a) => a.addresses?.identityAddress === id)?.name;
  await updateState(store, (s) => ({
    ...s,
    removed: { ...s.removed, [id]: { name: name || s.base[id]?.name || 'Account', at: now } },
    known: without(s.known, id),
    base: without(s.base, id),
    pausedHere: without(s.pausedHere, id),
  }));
};
