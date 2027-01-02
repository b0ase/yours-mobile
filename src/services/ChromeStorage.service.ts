// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const chrome: any;

import { Utils } from '@bsv/sdk';
import { NetWork } from './types/provider.types';
import { YoursEventName } from '../inject';
import { sendMessageAsync } from '../utils/chromeHelpers';
import { IS_EXTENSION } from '../mobile/extension';
import {
  CHROME_STORAGE_OBJECT_VERSION,
  DEFAULT_ACCOUNT,
  DEFAULT_STORAGE_REMOTE_URL,
  FEE_PER_KB,
  HOSTED_YOURS_IMAGE,
  MAINNET_ADDRESS_PREFIX,
} from '../utils/constants';
import { safeFeeRate } from '../utils/feeRate';
import { decrypt, encrypt, generateWalletSalt, needsStrongerKey } from '../utils/crypto';
import { NEVER_LOCK, lockTimeoutMs } from '../utils/lockTimeout';
import { derivePassKey, type UsbUnlockMaterial } from './passKey';
import { probeSticks } from './UsbKey.service';
import { canDeviceOwnerAuth, deviceOwnerAuth } from '../mobile/deviceOwnerAuth';
import { proveCurrentOwner, type ChangePasswordProof } from '../utils/changePasswordGate';
import { withStoredKeys } from '../utils/keyLock';
import { Keys } from '../utils/keys';
import { deepMerge } from './serviceHelpers';
import {
  Account,
  ChromeStorageObject,
  CurrentAccountObject,
  DeprecatedStorage,
  KdfPending,
  UsbSecurity,
} from './types/chromeStorage.types';
import { APP_NAME } from '../mobile/storeBuild';

// passKey lives in chrome.storage.session (in-memory only, survives service worker idle,
// cleared on browser close, not written to disk, not accessible to content scripts).
// The cache is module-level, shared by every instance in this context: the
// background creates a fresh service on account switch, and a per-instance
// cache would let one instance keep a key another instance has replaced.
let cachedPassKey: string | undefined;

// A re-key (USB key security) replaces the session value from one context.
// Without this every other context would keep signing, or worse encrypting,
// with the old key until it restarted.
try {
  chrome.storage.onChanged.addListener((changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'session' || !('passKey' in changes)) return;
    cachedPassKey = changes.passKey.newValue as string | undefined;
  });
} catch {
  // Not in an extension context (tests).
}

/**
 * bWallet (owner, 6 Oct 2026): an account object merged under ANOTHER account's id (a stale snapshot taken
 * before a switch / Add account / the master backup's account walk) overwrote that account's addresses and
 * name, so two accounts showed the same name. Refuse such a write instead of corrupting the wallet.
 */
export const assertAccountKeys = (update: Record<string, unknown>) => {
  for (const [id, acct] of Object.entries(update ?? {})) {
    const own = (acct as { addresses?: { identityAddress?: string } } | undefined)?.addresses?.identityAddress;
    if (own && own !== id) {
      const err = new Error(`Refused: account ${own} written under ${id}`);
      console.error('[ChromeStorage]', err.message, err.stack);
      throw err;
    }
  }
};

/**
 * Drop account patches for wallets that no longer exist. A slow job (backup copy, restore) can finish after the
 * wallet was signed out or removed; merging its `{ storageConfig }` patch would recreate a ghost entry with no
 * addresses, which crashes every screen that lists wallets. A full new account (with its addresses) still passes.
 */
export const dropOrphanPatches = (
  existing: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [id, acct] of Object.entries(update ?? {})) {
    const full = !!(acct as { addresses?: { identityAddress?: string } } | undefined)?.addresses?.identityAddress;
    if (id in existing || full) out[id] = acct;
    else console.warn('[ChromeStorage] dropped a patch for a wallet that is gone:', id);
  }
  return out;
};

/**
 * A full wallet written where a ghost sits (restoring the same seed after a sign-out) replaces the ghost instead of
 * merging into it, so it never inherits the old session's storage switches (localFirst on an emptied device store).
 */
export const withoutGhostsUnder = (
  existing: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> => {
  const out = { ...existing };
  for (const [id, acct] of Object.entries(update ?? {})) {
    if (id in out && !isRealAccount(out[id]) && isRealAccount(acct)) delete out[id];
  }
  return out;
};

/** A stored wallet entry is usable only with its addresses (ghosts from dropOrphanPatches' bug are skipped). */
export const isRealAccount = (a: unknown): boolean =>
  !!(a as { addresses?: { identityAddress?: string } } | null | undefined)?.addresses?.identityAddress;

/** changePassword: the stored keys don't open with the session key and an earlier change left its note. */
export const UNFINISHED_PASSWORD_CHANGE =
  `An earlier password change didn't finish, so nothing was changed. Lock ${APP_NAME} and unlock with the new password ` +
  "you chose then (if that doesn't open it, your old one). Then try again.";
/** changePassword: the stored keys don't open with the session key and there is no note. */
export const KEYS_CHANGED_SINCE_UNLOCK = `Your wallet's keys changed since you unlocked, so nothing was changed. Lock ${APP_NAME}, unlock again and try again.`;

/** ChromeStorageService.set: the write landed, but reading storage back afterwards failed. */
export class SavedNotReloadedError extends Error {
  constructor(cause: unknown) {
    const why = cause instanceof Error ? cause.message : (cause as { message?: string } | null)?.message;
    super(`Saved, but ${APP_NAME} could not read its storage back${why ? ` (${why})` : ''}`);
    this.name = 'SavedNotReloadedError';
  }
}

/** changePassword: the new password is stored, but reading storage back failed; the session already uses it. */
export const PASSWORD_SAVED_NOT_RELOADED =
  `Your new password is saved, but ${APP_NAME} could not read its storage back. Lock ${APP_NAME} and unlock with the new ` +
  'password.';

/** A note's `older` salts; anything not a list of strings (a damaged note) counts as none. */
const kdfOlder = (note?: KdfPending | null): string[] =>
  Array.isArray(note?.older) ? note.older.filter((s): s is string => typeof s === 'string') : [];

/**
 * The recovery note a key swap writes before its accounts + salt write: the salt it leaves, the salt it writes, and
 * every salt an earlier note still names. A note is left behind by a swap that didn't finish (or whose final clear
 * failed), and then the stored keys may be under one of its salts (phones write accounts and salt as separate secure
 * items, and a write can fail without the app dying). Overwriting it with just this swap's pair could erase the only
 * record of that salt, and a second half-write would then leave keys no password opens (13 Nov 2026 review).
 */
export const kdfNote = (prevSalt: string, salt: string, earlier?: KdfPending | null): KdfPending => {
  const older = [...new Set([earlier?.salt, earlier?.prevSalt, ...kdfOlder(earlier)])].filter(
    (s): s is string => typeof s === 'string' && s !== '' && s !== prevSalt && s !== salt,
  );
  return older.length > 0 ? { prevSalt, salt, older } : { prevSalt, salt };
};

export class ChromeStorageService {
  storage: Partial<ChromeStorageObject> | undefined;

  /**
   * `viewAs`: read this account as the selected one, in this copy only. The master backup opens every account in turn;
   * it used to save each one as the wallet's selected account, so an app that restarted halfway stayed on whichever
   * account the backup had reached (owner, 25 Dec 2026). Nothing about the selection is written now.
   */
  constructor(private readonly viewAs?: string) {}

  private get cachedPassKey(): string | undefined {
    return cachedPassKey;
  }

  private set cachedPassKey(value: string | undefined) {
    cachedPassKey = value;
  }

  setPassKey = async (passKey: string): Promise<void> => {
    this.cachedPassKey = passKey;
    await chrome.storage.session.set({ passKey });
  };

  getPassKey = async (): Promise<string | undefined> => {
    if (this.cachedPassKey) return this.cachedPassKey;
    const result = await chrome.storage.session.get('passKey');
    this.cachedPassKey = result.passKey;
    return result.passKey;
  };

  clearPassKey = async (): Promise<void> => {
    this.cachedPassKey = undefined;
    // The USB presence markers describe this session; they go with it.
    await chrome.storage.session.remove(['passKey', 'usbLastSeenAt', 'usbRecoverySessionAt']);
  };

  /**
   * Write top-level keys exactly as given, with no read-merge. Only for callers
   * that hold a complete value (the re-key routine writes the whole `accounts`
   * object it just verified). Everything else should use `update`.
   */
  replaceTopLevel = async (obj: Partial<ChromeStorageObject>): Promise<void> => this.set(obj);

  /**
   * Write, then refresh this copy (getAndSetStorage). A refresh that fails rejects with SavedNotReloadedError: the
   * write HAS landed. It used to throw inside the callback, so the promise never settled and the password, unlock and
   * re-key paths hung (phones and web read the key material fresh, and such a read can fail).
   */
  private set = async (obj: Partial<ChromeStorageObject>): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      chrome.storage.local.set(obj, () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
          return;
        }
        this.getAndSetStorage().then(
          () => resolve(),
          (error: unknown) => reject(new SavedNotReloadedError(error)),
        );
      });
    });
  };

  private get = async (keyOrKeys: string | string[] | null): Promise<Partial<ChromeStorageObject>> => {
    return new Promise<Partial<ChromeStorageObject>>((resolve, reject) => {
      chrome.storage.local.get(keyOrKeys, (result: Partial<ChromeStorageObject>) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve(result);
        }
      });
    });
  };

  remove = async (keyOrKeys: string | string[]): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      chrome.storage.local.remove(keyOrKeys, () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve();
        }
      });
    });
  };

  clear = async (): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      chrome.storage.local.clear(() => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve();
        }
      });
    });
  };

  private mapDeprecatedStorageToNewInterface = async (
    oldStorage: DeprecatedStorage,
  ): Promise<Partial<ChromeStorageObject>> => {
    const {
      appState,
      colorTheme,
      derivationTags,
      encryptedKeys,
      exchangeRateCache,
      lastActiveTime,
      network,
      popupWindowId,
      salt,
      socialProfile,
    } = oldStorage;

    const newInterface: Partial<ChromeStorageObject> = {
      accounts: {
        [appState.addresses.identityAddress]: {
          name: 'Account 1',
          icon: socialProfile?.avatar ?? HOSTED_YOURS_IMAGE,
          encryptedKeys, // See Keys type
          derivationTags: derivationTags ?? [],
          settings: {
            socialProfile: {
              displayName: socialProfile?.displayName ?? 'Anonymous',
              avatar: socialProfile?.avatar ?? HOSTED_YOURS_IMAGE,
            },
            favoriteTokens: [],
            customFeeRate: FEE_PER_KB,
          },
          addresses: {
            bsvAddress: appState.addresses.bsvAddress,
            ordAddress: appState.addresses.ordAddress,
            identityAddress: appState.addresses.identityAddress,
          },
          balance: {
            bsv: appState.balance?.bsv ?? 0,
            satoshis: appState.balance?.satoshis ?? 0,
            usdInCents: appState.balance?.usdInCents ?? 0,
          },
          mneeBalance: {
            amount: 0,
            decimalAmount: 0,
          },
          pubKeys: {
            bsvPubKey: appState.pubKeys.bsvPubKey,
            ordPubKey: appState.pubKeys.ordPubKey,
            identityPubKey: appState.pubKeys.identityPubKey,
          },
          network: network ?? appState.network ?? NetWork.Mainnet,
          storageConfig: { ...DEFAULT_ACCOUNT.storageConfig },
        },
      },
      selectedAccount: appState.addresses.identityAddress,
      accountNumber: 1,
      colorTheme,
      isLocked: appState?.isLocked,
      popupWindowId,
      exchangeRateCache,
      lastActiveTime,
      salt,
      version: CHROME_STORAGE_OBJECT_VERSION,
      deviceId: crypto.randomUUID(),
      showWelcome: true,
    };

    await this.set(newInterface);
    await this.remove([
      'appState',
      'derivationTags',
      'encryptedKeys',
      'socialProfile',
      'network',
      'paymentUtxos',
      'whitelist',
    ]);
    return newInterface;
  };

  private async retrieveKeysFromOldStorage(storage: Partial<DeprecatedStorage>): Promise<Partial<Keys> | undefined> {
    const { encryptedKeys } = storage;
    // passKey is no longer in local storage — read from session (only available if user already unlocked)
    const passKey = this.cachedPassKey;
    try {
      if (!encryptedKeys || !passKey) return;
      const d = await decrypt(encryptedKeys, passKey);
      const keys: Keys = JSON.parse(d);

      const walletAddr = Utils.toBase58Check(Utils.fromBase58Check(keys.walletAddress).data as number[], [
        MAINNET_ADDRESS_PREFIX,
      ]);

      const ordAddr = Utils.toBase58Check(Utils.fromBase58Check(keys.ordAddress).data as number[], [
        MAINNET_ADDRESS_PREFIX,
      ]);

      let identityAddr = '';
      let identityPubKey = '';
      if (keys.identityAddress) {
        identityAddr = Utils.toBase58Check(Utils.fromBase58Check(keys.identityAddress).data as number[], [
          MAINNET_ADDRESS_PREFIX,
        ]);

        identityPubKey = keys.identityPubKey;
      }

      return {
        ordAddress: ordAddr,
        walletAddress: walletAddr,
        walletPubKey: keys.walletPubKey,
        ordPubKey: keys.ordPubKey,
        identityAddress: identityAddr,
        identityPubKey,
      };
    } catch (error) {
      console.error('Error in retrieveKeys:', error instanceof Error ? error.message : 'Unknown error');
    }
  }

  private setOldAppStateIfMissing = async (
    storage: Partial<DeprecatedStorage>,
  ): Promise<Partial<ChromeStorageObject>> => {
    if (!(storage as DeprecatedStorage)?.appState) {
      const keys = await this.retrieveKeysFromOldStorage(storage);
      if (!keys) return storage;
      (storage as DeprecatedStorage).appState = {
        isLocked: true,
        ordinals: [],
        balance: { bsv: 0, satoshis: 0, usdInCents: 0 },
        network: NetWork.Mainnet,
        addresses: {
          bsvAddress: keys.walletAddress || '',
          ordAddress: keys.ordAddress || '',
          identityAddress: keys.identityAddress || '',
        },
        pubKeys: {
          bsvPubKey: keys.walletPubKey || '',
          ordPubKey: keys.ordPubKey || '',
          identityPubKey: keys?.identityPubKey || '',
        },
      };
      await this.set(storage);
      return storage;
    }
    return storage;
  };

  private migrateToV5 = async (): Promise<void> => {
    await this.remove(['hasUpgradedToSPV']);
    await this.set({
      version: 5,
      deviceId: crypto.randomUUID(),
      showWelcome: true,
    });
  };

  /**
   * - No storageConfig yet (pre–per-account config): write the current default.
   * - Local active + default remote already listed: promote remote to active.
   * - Any other setup (custom active, remotes without the default, etc.): leave alone.
   */
  private migrateToV6 = async (): Promise<void> => {
    const accounts = this.storage?.accounts ?? {};
    const updates: Record<string, Account> = {};
    const defaultConfig = { ...DEFAULT_ACCOUNT.storageConfig };

    for (const [id, account] of Object.entries(accounts)) {
      const config = account.storageConfig;
      if (!config) {
        updates[id] = { ...account, storageConfig: defaultConfig };
        continue;
      }
      // Already remote-active (default or custom) — leave alone.
      if (config.activeRemote) continue;
      // Only promote when the default remote is already configured as a backup.
      if (!(config.remotes ?? []).includes(DEFAULT_STORAGE_REMOTE_URL)) continue;

      updates[id] = {
        ...account,
        storageConfig: { ...config, activeRemote: DEFAULT_STORAGE_REMOTE_URL },
      };
    }

    await this.set({
      version: 6,
      ...(Object.keys(updates).length > 0 ? { accounts: { ...accounts, ...updates } } : {}),
    });
  };

  /**
   * v5.0.4: reset every account's custom fee rate to the default. Earlier builds let
   * users set arbitrary rates, and send-all budgets its fee from this value; rates
   * that drifted from the storage server's model made sweeps fail or overpay.
   */
  private migrateToV8 = async (): Promise<void> => {
    const accounts = this.storage?.accounts ?? {};
    const updates: Record<string, Account> = {};
    for (const [id, account] of Object.entries(accounts)) {
      if (account.settings?.customFeeRate === FEE_PER_KB) continue;
      updates[id] = { ...account, settings: { ...account.settings, customFeeRate: FEE_PER_KB } };
    }
    await this.set({
      version: 8,
      ...(Object.keys(updates).length > 0 ? { accounts: { ...accounts, ...updates } } : {}),
    });
  };

  private runMigrations = async (): Promise<void> => {
    const currentVersion = this.storage?.version ?? 0;
    if (currentVersion < 5) {
      await this.migrateToV5();
    }
    if ((this.storage?.version ?? currentVersion) < 6) {
      await this.migrateToV6();
    }
    if ((this.storage?.version ?? currentVersion) < 8) {
      await this.migrateToV8();
    }
  };

  getAndSetStorage = async (): Promise<Partial<ChromeStorageObject> | undefined> => {
    this.storage = await this.get(null); // fetches all chrome storage by passing null

    // Hydrate passKey from session storage (memory-only, survives service worker idle)
    if (!this.cachedPassKey) {
      await this.getPassKey();
    }

    // If passKey is still in local storage (pre-session-storage upgrade), move it to session and clean up
    const legacyPassKey = (this.storage as Record<string, unknown>)?.passKey as string | undefined;
    if (legacyPassKey) {
      if (!this.cachedPassKey) {
        await this.setPassKey(legacyPassKey);
      }
      await this.remove(['passKey']);
    }

    // Migrate from ancient deprecated format (pre-versioned storage)
    if (!this.storage.version && !this.storage.deviceId) {
      this.storage = await this.setOldAppStateIfMissing(this.storage);
      if (!(this.storage as DeprecatedStorage).appState) return;
      this.storage = await this.mapDeprecatedStorageToNewInterface(this.storage as DeprecatedStorage);
    }

    // Run version-based migrations
    if ((this.storage.version ?? 0) < CHROME_STORAGE_OBJECT_VERSION) {
      await this.runMigrations();
      this.storage = await this.get(null);
    }

    if (this.viewAs) this.storage = { ...this.storage, selectedAccount: this.viewAs };
    return this.storage;
  };

  updateNested = async <K extends keyof ChromeStorageObject>(
    key: K,
    update: Partial<ChromeStorageObject[K]>,
  ): Promise<void> => {
    if (key === 'accounts') assertAccountKeys(update as Record<string, unknown>);
    try {
      const result = await this.get(key === 'accounts' ? [key, 'keyRekey'] : [key]);
      if (key === 'accounts' && result.keyRekey) {
        // A re-key is rewriting every account. A snapshot merged now would land
        // on top of it and revert one account to the previous key.
        throw new Error('Wallet keys are being re-encrypted; try again in a moment');
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const existingObject = (result[key] ?? {}) as Record<string, any>;
      const patch = key === 'accounts' ? dropOrphanPatches(existingObject, update as Record<string, unknown>) : update;
      const base =
        key === 'accounts' ? withoutGhostsUnder(existingObject, patch as Record<string, unknown>) : existingObject;
      const mergedObject = deepMerge(base, patch);
      const data: Partial<ChromeStorageObject> = { [key]: mergedObject as ChromeStorageObject[K] };
      await this.set(data);
    } catch (error) {
      throw new Error(`Failed to set nested object value: ${error}`);
    }
  };

  removeNested = async <K extends keyof ChromeStorageObject>(key: K, nestedKey: string): Promise<void> => {
    try {
      const result = await this.get(key === 'accounts' ? [key, 'keyRekey'] : [key]);
      if (key === 'accounts' && result.keyRekey) {
        // Same read-merge-write as updateNested: it would revert every other
        // account to the previous key mid re-key.
        throw new Error('Wallet keys are being re-encrypted; try again in a moment');
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const existingObject = (result[key] ?? {}) as Record<string, any>;
      delete existingObject[nestedKey];
      const data: Partial<ChromeStorageObject> = { [key]: existingObject as ChromeStorageObject[K] };
      await this.set(data);
    } catch (error) {
      throw new Error(`Failed to remove nested object value: ${error}`);
    }
  };

  /**
   * Update top-level keys. Only the keys present in `obj` are written:
   * chrome.storage.local.set merges per top-level key, so concurrent writers of
   * other keys are never clobbered. Object values are deep-merged into the
   * freshly read value of that key (so partial nested updates still work);
   * scalars are written as-is.
   *
   * The previous implementation read the entire storage object, merged, and
   * wrote everything back. Any write that landed between that read and write
   * was lost — e.g. the activity detector's `lastActiveTime` write racing an
   * account switch would revert `selectedAccount` to the previous account.
   */
  update = async (obj: Partial<ChromeStorageObject>): Promise<void> => {
    try {
      if ('accounts' in obj) {
        const { keyRekey } = await this.get(['keyRekey']);
        if (keyRekey) throw new Error('Wallet keys are being re-encrypted; try again in a moment');
      }
      const entries = Object.entries(obj) as [string, unknown][];
      const isPlainObject = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null && !Array.isArray(v);
      const objectKeys = entries.filter(([, v]) => isPlainObject(v)).map(([k]) => k);
      const existing = objectKeys.length ? ((await this.get(objectKeys)) as Record<string, unknown>) : {};
      const data: Record<string, unknown> = {};
      for (const [key, value] of entries) {
        data[key] = isPlainObject(value)
          ? deepMerge((existing[key] as Record<string, unknown> | undefined) ?? {}, value)
          : value;
      }
      await this.set(data as Partial<ChromeStorageObject>);
    } catch (error) {
      throw new Error(`Failed to update storage: ${error}`);
    }
  };

  getCurrentAccountObject = (): Partial<CurrentAccountObject> => {
    if (this.storage === null || this.storage === undefined) {
      throw new Error('Storage is not initialized.');
    }
    const { accounts, selectedAccount } = this.storage as ChromeStorageObject;
    if (!accounts) {
      return this.storage;
    }
    return {
      selectedAccount,
      account: accounts[selectedAccount],
      exchangeRateCache: this.storage.exchangeRateCache,
      isLocked: this.storage.isLocked,
      lastActiveTime: this.storage.lastActiveTime,
      salt: this.storage.salt,
    };
  };

  getNetwork = (): NetWork => {
    if (this.storage === null || this.storage === undefined) {
      throw new Error('Storage is not initialized.');
    }
    const { accounts, selectedAccount } = this.storage as ChromeStorageObject;
    if (!accounts || !selectedAccount) {
      return NetWork.Mainnet;
    }
    const account = accounts[selectedAccount];
    const { network } = account;
    return network ?? NetWork.Mainnet;
  };

  getCustomFeeRate = (): number => {
    if (!this.storage) return FEE_PER_KB;
    const { accounts, selectedAccount } = this.storage as ChromeStorageObject;
    if (!accounts || !selectedAccount) return FEE_PER_KB;
    return safeFeeRate(accounts[selectedAccount]?.settings?.customFeeRate);
  };

  /** Returns the auto-lock timeout in milliseconds, or NEVER_LOCK (Infinity), the default (utils/lockTimeout.ts). */
  getLockTimeout = (): number => {
    if (!this.storage) return NEVER_LOCK;
    const { accounts, selectedAccount } = this.storage as ChromeStorageObject;
    if (!accounts || !selectedAccount) return NEVER_LOCK;
    return lockTimeoutMs(accounts[selectedAccount]?.settings);
  };

  getAllAccounts = (): Account[] => {
    if (this.storage === null || this.storage === undefined) {
      return [];
    }
    const { accounts } = this.storage as ChromeStorageObject;
    if (!accounts) return [];
    const accountsArray = Object.entries(accounts)
      .filter(([, account]) => isRealAccount(account))
      .map(([address, account]) => ({
        ...account,
        address,
      }));

    return accountsArray;
  };

  switchAccount = async (identityAddress: string): Promise<void> => {
    await this.update({ selectedAccount: identityAddress });
    await sendMessageAsync({ action: YoursEventName.SWITCH_ACCOUNT });
  };

  /**
   * Select an account for a page reload that follows at once (account switch, the end of Create wallet).
   *
   * Outside the Chrome extension the background runs inside the page, so the reload restarts it and its startup opens
   * the selected account. Sending SWITCH_ACCOUNT first opened the wallet twice: the first init's address sync was
   * then cut off by the reload (release check, 19 Oct 2026). There, only the selection is saved. In the extension the
   * service worker outlives the page, so it is switched as before.
   */
  switchAccountForReload = async (
    identityAddress: string,
    backgroundSurvivesReload: boolean = IS_EXTENSION,
  ): Promise<void> => {
    if (backgroundSurvivesReload) return this.switchAccount(identityAddress);
    await this.update({ selectedAccount: identityAddress });
  };

  /**
   * Change the wallet password while unlocked (bWallet, owner 4 Oct 2026). Requires proof of the owner
   * (security audit 19 Oct 2026, utils/changePasswordGate.ts): the current password, the phone's Face ID / fingerprint
   * / passcode, or the account's 12 words. The
   * session passKey (present only while unlocked) decrypts every account's keys, which are re-encrypted
   * under a key derived from the new password and a fresh salt, written in one set, then the session
   * key is swapped. Refused with the USB security key on (that re-key has its own flow).
   */
  changePassword = async (newPassword: string, proof: ChangePasswordProof): Promise<void> => {
    if (!newPassword || newPassword.length < 8) throw new Error('Use at least 8 characters');
    if (this.getUsbSecurity()?.enabled) throw new Error('Turn off the USB security key before changing the password');
    if (!(await this.getPassKey())) throw new Error('Unlock the wallet first');
    await proveCurrentOwner(
      {
        verifyPassword: (pw) => this.verifyPassword(pw),
        deviceOwnerAuth: canDeviceOwnerAuth() ? deviceOwnerAuth : undefined,
        readMnemonic: async () => {
          const key = await this.getPassKey();
          const enc = this.getCurrentAccountObject().account?.encryptedKeys;
          if (!key || !enc) return undefined;
          return (JSON.parse(await decrypt(enc, key)) as Partial<Keys>).mnemonic;
        },
      },
      proof,
    );
    return withStoredKeys(() => this.sealForNewPassword(newPassword));
  };

  private sealForNewPassword = async (newPassword: string): Promise<void> => {
    const passKey = await this.getPassKey();
    if (!passKey) throw new Error('Unlock the wallet first');
    const {
      accounts,
      keyRekey,
      salt: prevSalt,
      kdfPending,
    } = await this.get(['accounts', 'keyRekey', 'salt', 'kdfPending']);
    if (keyRekey) throw new Error('Wallet keys are being re-encrypted; try again in a moment');
    const salt = generateWalletSalt();
    const newKey = await derivePassKey(newPassword, salt, undefined);
    /** Each stored blob, sealed again under the new key. */
    const sealedOf = new Map<string, string>();
    const reseal = async (encryptedKeys: string) => {
      let plain: string;
      try {
        plain = await decrypt(encryptedKeys, passKey);
        JSON.parse(plain);
      } catch {
        // The stored keys don't open with this session's key: an earlier change wrote them and its salt didn't land
        // (phones read the key material fresh, hub.ts freshLocalKeys). Nothing is written, so the note that change
        // left stays for the unlock repair; this copy is refreshed so that unlock sees what is stored.
        await this.getAndSetStorage().catch(() => undefined);
        throw new Error(kdfPending ? UNFINISHED_PASSWORD_CHANGE : KEYS_CHANGED_SINCE_UNLOCK);
      }
      const sealed = await encrypt(plain, newKey);
      // Prove the new blob opens with the new key before anything is written.
      if ((await decrypt(sealed, newKey)) !== plain)
        throw new Error('Password change check failed; nothing was changed');
      sealedOf.set(encryptedKeys, sealed);
    };
    // Read again until nothing is new: an account added (or renamed, or removed) while the others were being sealed is
    // written as it is now, never as it was at the start.
    const next: Record<string, Account> = {};
    for (let now = accounts; ; ) {
      const live = Object.entries((now || {}) as Record<string, Account>);
      const todo = live.flatMap(([, a]) =>
        a?.encryptedKeys && !sealedOf.has(a.encryptedKeys) ? [a.encryptedKeys] : [],
      );
      for (const blob of todo) await reseal(blob);
      const again = await this.get(['accounts', 'keyRekey', 'salt']);
      if (again.keyRekey || again.salt !== prevSalt) throw new Error(KEYS_CHANGED_SINCE_UNLOCK);
      now = again.accounts;
      if (Object.values(now ?? {}).some((a) => a?.encryptedKeys && !sealedOf.has(a.encryptedKeys))) continue;
      for (const [id, acct] of Object.entries((now || {}) as Record<string, Account>))
        next[id] = acct?.encryptedKeys ? { ...acct, encryptedKeys: sealedOf.get(acct.encryptedKeys) as string } : acct;
      break;
    }
    // Recovery note first (one item, one write), then the swap, then clear the note: exactly as upgradeKdf. A swap cut
    // off halfway (an app kill: phones write accounts and salt as separate secure items) leaves keys and salt that
    // don't match; the next unlock (repairInterruptedKdfUpgrade) finds the salt that opens them: the old password
    // with prevSalt, or the new password with salt. Without the note only the 12 words could open the wallet.
    // The note keeps every salt an earlier unfinished note named (kdfNote): this swap must never be what erases the
    // only record of the salt the stored keys are under.
    if (typeof prevSalt === 'string' && prevSalt) await this.set({ kdfPending: kdfNote(prevSalt, salt, kdfPending) });
    let reloaded = true;
    try {
      await this.set({ accounts: next, salt } as Partial<ChromeStorageObject>);
    } catch (error) {
      // Landed, only the read-back failed: the session key must follow the stored keys, as after a clean swap.
      if (!(error instanceof SavedNotReloadedError)) throw error;
      reloaded = false;
    }
    await this.setPassKey(newKey);
    await this.set({ kdfPending: null }).catch(() => undefined);
    if (!reloaded) throw new Error(PASSWORD_SAVED_NOT_RELOADED);
    await this.getAndSetStorage();
  };

  /**
   * Move a wallet still on the old 100,000-iteration password key to 600,000 (security audit 25 Oct 2026, owner
   * approved). Called right after a successful password unlock, with that password. Same steps as changePassword:
   * every account's keys are decrypted with the session key, re-encrypted under the new key (fresh salt that names
   * its iteration count), each one checked to open again, then accounts + salt are written in ONE set and the
   * session key swapped. Anything unexpected and nothing is written: the old key and blobs stay exactly as they were
   * and the next unlock tries again. Skipped with the USB security key on (its re-key has its own flow).
   * Returns true only when the wallet was upgraded.
   */
  upgradeKdf = (password: string): Promise<boolean> => withStoredKeys(() => this.sealForStrongerKey(password));

  private sealForStrongerKey = async (password: string): Promise<boolean> => {
    try {
      const { salt, accounts, keyRekey, usbSecurity } = await this.get(['salt', 'accounts', 'keyRekey', 'usbSecurity']);
      if (!password || !needsStrongerKey(salt) || keyRekey || usbSecurity?.enabled) return false;
      const passKey = await this.getPassKey();
      if (!passKey) return false;
      // The session key must be this password's key, or we would re-encrypt under a key the user can't reproduce.
      if ((await derivePassKey(password, salt as string, undefined)) !== passKey) return false;
      const nextSalt = generateWalletSalt();
      const newKey = await derivePassKey(password, nextSalt, undefined);
      const next: Record<string, Account> = {};
      for (const [id, acct] of Object.entries((accounts || {}) as Record<string, Account>)) {
        if (!acct?.encryptedKeys) {
          next[id] = acct;
          continue;
        }
        const plain = await decrypt(acct.encryptedKeys, passKey);
        JSON.parse(plain);
        const sealed = await encrypt(plain, newKey);
        if ((await decrypt(sealed, newKey)) !== plain) return false;
        next[id] = { ...acct, encryptedKeys: sealed };
      }
      // Re-read just before writing: a change made meanwhile (new account, password change) wins, we retry later.
      const now = await this.get(['salt', 'accounts', 'keyRekey', 'kdfPending']);
      if (now.salt !== salt || now.keyRekey || JSON.stringify(now.accounts ?? {}) !== JSON.stringify(accounts ?? {})) {
        return false;
      }
      // Recovery note first (one item, one write), then the swap, then clear the note. Like changePassword, the note
      // carries forward every salt an earlier unfinished note named (kdfNote), so this upgrade never erases one.
      await this.set({ kdfPending: kdfNote(salt as string, nextSalt, now.kdfPending) });
      try {
        await this.set({ accounts: next, salt: nextSalt } as Partial<ChromeStorageObject>);
      } catch (error) {
        // Landed, only the read-back failed: the session key must follow the stored keys.
        if (!(error instanceof SavedNotReloadedError)) throw error;
      }
      await this.setPassKey(newKey);
      await this.set({ kdfPending: null }).catch(() => undefined);
      return true;
    } catch (err) {
      console.warn('[ChromeStorageService] password key upgrade deferred:', err instanceof Error ? err.name : 'error');
      return false;
    }
  };

  /**
   * Verify a password by deriving the passKey and attempting to decrypt stored keys.
   * On success, stores the passKey in session storage so the wallet can initialize.
   * On failure, passKey remains absent — keys stay inaccessible.
   */
  /** USB key security settings, or undefined when off. */
  getUsbSecurity = (): UsbSecurity | undefined => this.storage?.usbSecurity ?? undefined;

  /**
   * Change the USB settings without a re-key (add or remove a stick). Re-reads
   * storage first so a value captured when a window opened can't clobber a
   * newer one, and refuses while a re-key is rewriting everything.
   */
  updateUsbSecurity = async (mutate: (current: UsbSecurity) => UsbSecurity): Promise<void> => {
    const { usbSecurity, keyRekey } = await this.get(['usbSecurity', 'keyRekey']);
    if (keyRekey) throw new Error('Wallet keys are being re-encrypted; try again in a moment');
    if (!usbSecurity?.enabled) throw new Error('USB security key is off');
    await this.set({ usbSecurity: mutate(usbSecurity) });
  };

  /**
   * With USB key security on, the master factor is required. Callers that have
   * it (the unlock screen: unwrapped from an inserted stick or decoded from the
   * recovery code) pass it as `material`; every other page-side caller
   * (settings confirmations, key export, account creation) gets it by probing
   * the registered sticks here. No stick, no verification: this returns false
   * before touching the password. Never called from the service worker.
   */
  verifyPassword = async (password: string, material?: UsbUnlockMaterial): Promise<boolean> => {
    const { salt, account, selectedAccount } = this.getCurrentAccountObject();
    if (!salt || !account?.encryptedKeys) return false;
    const usbSecurity = this.getUsbSecurity();
    if (usbSecurity?.enabled && !material?.master) {
      // Probing needs a document (File System Access handles). The worker
      // never verifies passwords; if it ever does, fail closed rather than probe.
      if (typeof document === 'undefined') return false;
      const probe = await probeSticks(usbSecurity).catch(() => null);
      if (probe?.status !== 'ok') return false;
      material = { master: probe.master };
    }
    // Once USB security is on every blob has been rewritten as v2 by the
    // re-key; the unauthenticated legacy path must not be reachable.
    if (usbSecurity?.enabled && !account.encryptedKeys.startsWith('v2:')) return false;
    const ok = await this.tryPassword(password, salt, account, selectedAccount, usbSecurity, material);
    // Opened with the salt the note moved to: the swap fully landed (a repair cut off after its salt write), so the
    // note is no longer needed. A note naming another salt is kept: a change may be about to write it.
    if (ok && !usbSecurity?.enabled) await this.clearKdfNote(salt);
    if (ok || usbSecurity?.enabled) return ok;
    return this.repairInterruptedKdfUpgrade(password, salt, account, selectedAccount);
  };

  private clearKdfNote = async (openedWith: string) => {
    const { kdfPending } = await this.get(['kdfPending']).catch(() => ({ kdfPending: undefined }));
    if (kdfPending?.salt === openedWith) await this.set({ kdfPending: null }).catch(() => undefined);
  };

  /**
   * An upgrade cut off between its two writes (phones: separate secure items) can leave the stored salt not matching
   * the stored keys. Try the salts the upgrade noted; the one that opens the keys with this password becomes the salt.
   */
  private repairInterruptedKdfUpgrade = async (
    password: string,
    salt: string,
    account: Account,
    selectedAccount: string | undefined,
  ): Promise<boolean> => {
    const { kdfPending } = await this.get(['kdfPending']).catch(() => ({ kdfPending: undefined }));
    if (!kdfPending) return false;
    for (const candidate of [kdfPending.salt, kdfPending.prevSalt, ...kdfOlder(kdfPending)]) {
      if (!candidate || candidate === salt) continue;
      if (await this.tryPassword(password, candidate, account, selectedAccount, undefined, undefined)) {
        // Two writes, salt first, the note cleared LAST in its own write: phones store each key as its own secure
        // item, and an app kill between them must still leave the note for the next unlock (cleared first, a kill
        // left the wrong salt and no note: neither password opened the wallet, only the 12 words).
        await this.set({ salt: candidate } as Partial<ChromeStorageObject>).catch((error: unknown) => {
          if (!(error instanceof SavedNotReloadedError)) throw error; // landed: the salt is right now
        });
        await this.set({ kdfPending: null }).catch(() => undefined); // the salt is right now: a left note is harmless
        return true;
      }
    }
    return false;
  };

  private tryPassword = async (
    password: string,
    salt: string,
    account: Account,
    selectedAccount: string | undefined,
    usbSecurity: UsbSecurity | undefined,
    material: UsbUnlockMaterial | undefined,
  ): Promise<boolean> => {
    if (!account.encryptedKeys) return false;
    try {
      const derivedKey = await derivePassKey(password, salt, usbSecurity, material);
      // Attempt decryption — throws if password is wrong
      const decrypted = await decrypt(account.encryptedKeys, derivedKey);
      JSON.parse(decrypted); // Verify it's valid JSON
      // Password correct — store passKey in session (memory-only, not on disk)
      await this.setPassKey(derivedKey);

      // Upgrade legacy encryption to v2 (AES-256-GCM) if needed. Best effort:
      // the password has already verified, so a refused write (for example
      // during a re-key) must not turn a correct password into "invalid".
      if (selectedAccount && !account.encryptedKeys.startsWith('v2:')) {
        try {
          const reEncrypted = await encrypt(decrypted, derivedKey);
          const key: keyof ChromeStorageObject = 'accounts';
          await this.updateNested(key, { [selectedAccount]: { ...account, encryptedKeys: reEncrypted } });
        } catch (err) {
          console.warn('[ChromeStorageService] legacy key upgrade deferred:', err);
        }
      }

      return true;
    } catch {
      return false;
    }
  };
}
