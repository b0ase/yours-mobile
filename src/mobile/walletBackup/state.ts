/**
 * What this device remembers about the backup: root key `walletBackup` of storage.local, beside `accounts`, so a wiped or
 * restored wallet never keeps one without the other. No keys and nothing from inside a copy is in it.
 */
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import type { BackupProblem } from './protocol';
import type { Counts, Tally } from './records';

export type Owner = { address: string; key: string };
export type WalletBackupState = {
  v: 1;
  /** When the person was told about the backup on this device. Nothing leaves it before that. */
  noticedAt?: number;
  /** Accounts restored or imported here that the person said are theirs. */
  mine?: Record<string, true>;
  /** Main accounts this device backed up for before. Their copies are still on the server. */
  olds?: Owner[];
  /** This backup has held something from another device: without an answer from it, no payment is made by itself. */
  shared?: true;
  /** The first copy read here had things from another device: a new one, or this one after a reinstall. Asked once. */
  askOnly?: true;
  /**
   * "This is my only device": the last date seen from every other device then. Payments go on without an answer until
   * anything later than that, or from a device not in it, turns up.
   */
  only?: Record<string, number>;
  /** The highest copy number ever seen. A server that gives a lower one is giving an old copy. */
  top?: number;
  /** After a delete elsewhere: pots and subscriptions (RUN ids) the person said this device runs. */
  here?: Record<string, true>;
  /** The new main account's copy was saved and read back: only then may an old one's copies be deleted. */
  readBack?: boolean;
  /** On for everyone until they turn it off. */
  on: boolean;
  /** The account whose key locks the copies. Picked once, then kept (engine.ts ownerOf). */
  owner?: Owner;
  /** This device's random id in records. */
  dev?: string;
  /** Number of the last copy this device read or saved. null = none yet since it was turned on. */
  n: number | null;
  lastSavedAt?: number;
  lastTriedAt?: number;
  problem?: BackupProblem | null;
  /** Turned off because the backup was deleted, here or on another device. */
  offBecause?: 'deleted' | null;
  /** …and it wasn't this device that deleted it. 'told': the person has closed the message about it on Home. */
  deletedElsewhere?: 'new' | 'told' | null;
  /** The person turned it on again after a delete: the next copy may be saved over it. */
  startAgain?: boolean;
  counts?: Counts;
  /**
   * Left out of the backup, because it holds what looks like a private key or recovery words: what to call each, by record.
   */
  kept?: Record<string, string>;
  /** …and those the person has closed the message about on Home. */
  keptTold?: string[];
  /** The address book as it was when it was last backed up (engine.ts cardsMark). */
  cards?: string;
  /** A copy with under half of what the one before (`good`) had. Until the person answers. */
  shrunk?: { good: number; before: Tally; after: Tally } | null;
};

export const emptyState = (): WalletBackupState => ({ v: 1, on: true, n: null });
export const stateOf = (stored: WalletBackupState | null | undefined): WalletBackupState => ({
  ...emptyState(),
  ...(stored?.v === 1 ? stored : {}),
});

export const BACKUP_EVENT = 'bwallet:wallet-backup';

/** One at a time in this window and, where the browser has locks, in every window of the wallet. */
export const oneAtATime = (name: string) => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
    const task = () => (typeof locks?.request === 'function' ? (locks.request(name, run) as Promise<T>) : run());
    const result = tail.then(task, task);
    tail = result.catch(() => undefined);
    return result;
  };
};
const inTurn = oneAtATime('bwx-wallet-backup-state');

/** Re-read, change, write the whole record. In turn: a payment check and a backup write here at the same time. */
export const updateState = async (
  store: ChromeStorageService,
  change: (s: WalletBackupState) => WalletBackupState,
): Promise<WalletBackupState> => {
  const next = await inTurn(async () => {
    const changed = change(stateOf((await store.getAndSetStorage())?.walletBackup));
    await store.replaceTopLevel({ walletBackup: changed });
    return changed;
  });
  try {
    window.dispatchEvent(new Event(BACKUP_EVENT));
  } catch {
    /* no window */
  }
  return next;
};
