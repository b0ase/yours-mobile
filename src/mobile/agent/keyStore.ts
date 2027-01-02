import { ChromeStorageService } from '../../services/ChromeStorage.service';
import { decrypt, encrypt } from '../../utils/crypto';
import { isNative, YoursNative } from '../native';
import type { ProviderId } from './providers';

/**
 * The user's own provider keys, one per provider, in the device's secure storage: iOS Keychain
 * (this device only, not backed up) / Android Keystore via the app's own YoursNative plugin. Everywhere else (the web
 * wallet, the extension, Desktop) that storage is an ordinary file or browser storage, so the key is sealed with the
 * wallet's unlock key first: it opens only while the wallet is unlocked. After a password change it has to be added
 * again.
 * Keys are read only right before a provider call and are never sent to bCorp or logged.
 */
const SEALED = 'sealed:';
const unlockKey = async (): Promise<string> => {
  const key = await new ChromeStorageService().getPassKey();
  if (!key) throw new Error('Unlock the wallet first');
  return key;
};
const slot = (p: ProviderId) => `agent:key:${p}`;

export const loadKey = async (p: ProviderId): Promise<string | null> => {
  try {
    const value = (await YoursNative.secureGet({ key: slot(p) })).value || null;
    if (!value || isNative) return value;
    if (value.startsWith(SEALED)) return await decrypt(value.slice(SEALED.length), await unlockKey());
    // Saved by a version that kept it as it is.
    await saveKey(p, value);
    return value;
  } catch {
    return null;
  }
};
export const saveKey = async (p: ProviderId, key: string): Promise<void> => {
  const value = isNative ? key.trim() : SEALED + (await encrypt(key.trim(), await unlockKey()));
  await YoursNative.secureSet({ key: slot(p), value });
};
export const deleteKey = (p: ProviderId) => YoursNative.secureRemove({ key: slot(p) });
export const hasKey = async (p: ProviderId) => !!(await loadKey(p));

/** Shown in Settings instead of the key: its first and last few characters. */
export const maskKey = (key: string): string => {
  const k = key.trim();
  return k.length <= 10 ? '•'.repeat(Math.max(k.length, 4)) : `${k.slice(0, 5)}…${k.slice(-4)}`;
};
