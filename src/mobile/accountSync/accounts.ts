/**
 * Reading this device's accounts for syncing, and adding one that came from another device. Adding follows the rules
 * every other account writer follows (Keys.service.ts, ChromeStorage.service.ts): only while unlocked, never while the
 * keys are being re-encrypted or a password change is unfinished, never over an account that is already here. It never
 * changes the selected account, the salt or the unlock key.
 */
import { withStoredKeys } from '../../utils/keyLock';
import { AccountExistsError } from '../../services/accountErrors';
import { isRealAccount, type ChromeStorageService } from '../../services/ChromeStorage.service';
import type { Account, ChromeStorageObject } from '../../services/types/chromeStorage.types';
import { NetWork } from '../../services/types/provider.types';
import { ACCOUNT_DATA_VERSION, DEFAULT_ACCOUNT } from '../../utils/constants';
import { decrypt, encrypt } from '../../utils/crypto';
import type { Keys } from '../../utils/keys';
import { getAgentAccount } from '../agents/agentAccounts';
import { getPot } from '../pots/pots';
import { rebuildKeys, shareableIcon, type Entry, type Meta } from './bundle';
import { SyncError } from './protocol';

export type Open = { storage: Partial<ChromeStorageObject>; accounts: Record<string, Account>; passKey: string };

/** A fresh read of storage, or the reason syncing can't run now. `usbOk`: only to delete the saved copy. */
export const openStorage = async (store: ChromeStorageService, o: { usbOk?: boolean } = {}): Promise<Open> => {
  const storage = await store.getAndSetStorage().catch(() => {
    throw new SyncError('storage');
  });
  if (!storage) throw new SyncError('storage');
  if (storage.usbSecurity?.enabled && !o.usbOk) throw new SyncError('usb');
  const passKey = await store.getPassKey();
  if (!passKey || storage.isLocked) throw new SyncError('locked');
  if (storage.keyRekey || storage.kdfPending) throw new SyncError('busy');
  const accounts = Object.fromEntries(Object.entries(storage.accounts ?? {}).filter(([, a]) => isRealAccount(a)));
  return { storage, accounts, passKey };
};

/** One account's stored keys, opened with the unlock key. */
export const openKeys = async (o: Open, id: string): Promise<Partial<Keys>> => {
  const blob = o.accounts[id]?.encryptedKeys;
  if (!blob) throw new SyncError('storage');
  try {
    return JSON.parse(await decrypt(blob, o.passKey)) as Partial<Keys>;
  } catch {
    // The unlock key doesn't open what is stored: a password change is landing. Never write under it.
    throw new SyncError('busy');
  }
};

export const localMeta = (id: string, account: Account): Meta => {
  const a = getAgentAccount(id);
  const p = getPot(id);
  return {
    name: account.name || 'Account',
    icon: shareableIcon(account.icon),
    agent: a
      ? {
          kind: a.kind === 'pot' ? 'pot' : 'agent',
          labels: a.labels,
          stopped: a.stopped,
          dailyCapUsd: a.dailyCapUsd,
          createdAt: a.createdAt,
          ...(a.ghostColor ? { ghostColor: a.ghostColor } : {}),
        }
      : null,
    pot:
      a?.kind === 'pot' && p
        ? { name: p.name, ...(p.emoji ? { emoji: p.emoji } : {}), unit: p.unit, createdAt: p.createdAt }
        : null,
  };
};

/**
 * Add an account from the saved copy, encrypted under this device's unlock key. `mainId` is an account already here:
 * its keys must open with the unlock key both before and right up to the write, which proves the key is the one the
 * stored accounts are under.
 */
export const addSyncedAccount = async (
  store: ChromeStorageService,
  mainId: string,
  id: string,
  entry: Pick<Entry, 'keys' | 'addresses'>,
  name: string,
  icon: string,
): Promise<void> => {
  const keys = rebuildKeys(id, entry); // throws unless they give exactly this account
  const before = await openStorage(store);
  if (before.accounts[id]) throw new AccountExistsError();
  await openKeys(before, mainId);
  const plain = JSON.stringify(keys);
  const encryptedKeys = await encrypt(plain, before.passKey);
  if ((await decrypt(encryptedKeys, before.passKey)) !== plain) throw new SyncError('storage');

  const main = before.accounts[mainId];
  const { lockTimeout, lockTimeoutChosen } = main.settings ?? {};
  const account = {
    ...DEFAULT_ACCOUNT,
    network: NetWork.Mainnet,
    name,
    icon: icon || DEFAULT_ACCOUNT.icon,
    addresses: {
      bsvAddress: keys.walletAddress,
      identityAddress: keys.identityAddress,
      ordAddress: keys.ordAddress,
    },
    pubKeys: { bsvPubKey: keys.walletPubKey, ordPubKey: keys.ordPubKey, identityPubKey: keys.identityPubKey },
    // Auto-lock is one choice for the whole wallet: a new account must not loosen it.
    settings: {
      ...DEFAULT_ACCOUNT.settings,
      ...(lockTimeout !== undefined ? { lockTimeout } : {}),
      ...(lockTimeoutChosen !== undefined ? { lockTimeoutChosen } : {}),
    },
    encryptedKeys,
    dataVersion: ACCOUNT_DATA_VERSION,
    // As the re-key tags it: an untagged account would look like one a stale writer put back.
    ...(before.storage.keyEpoch ? { keyEpoch: before.storage.keyEpoch } : {}),
  };

  // Last look, straight before the write: nothing may have locked, re-keyed or added this account meanwhile.
  return withStoredKeys(async () => {
    const now = await openStorage(store);
    if (now.accounts[id]) throw new AccountExistsError();
    if (
      now.passKey !== before.passKey ||
      now.storage.salt !== before.storage.salt ||
      now.accounts[mainId]?.encryptedKeys !== main.encryptedKeys
    )
      throw new SyncError('busy');
    // updateNested re-reads `accounts` and refuses during a re-key.
    await store.updateNested('accounts', { [id]: account as Account }).catch(() => {
      throw new SyncError('busy');
    });
  });
};
