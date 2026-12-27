import { unzip, type Unzipped } from 'fflate';
import { ChromeStorageService } from '../services/ChromeStorage.service';
import { derivePasswordKey } from '../services/passKey';
import { openBackup } from './backupEnvelope';

export type MasterBackupProgressEvent = {
  message: string;
  value?: number;
  endValue?: number;
};

type MasterBackupProgress = (event: MasterBackupProgressEvent) => void;

/** Async unzip using Web Workers (available in popup, not in service worker). */
function unzipAsync(data: Uint8Array): Promise<Unzipped> {
  return new Promise((resolve, reject) => {
    unzip(data, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

/** Encode Uint8Array to base64 for chrome message passing. */
function toBase64(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return btoa(binary);
}

/** The line naming a storage server the restore replaced, when the background sent one. */
const noteFrom = (response: unknown): string | undefined => {
  const n = (response as { data?: { storageNote?: unknown } } | undefined)?.data?.storageNote;
  return typeof n === 'string' && n ? n : undefined;
};

/**
 * Restore from a master backup ZIP.
 *
 * Decompression happens here in the popup (where Web Workers are available).
 * Only the extracted data needed for restore is sent to the background —
 * legacy backups with hundreds of MB of block data never touch the service worker.
 */
export const restoreMasterFromZip = async (
  _chromeStorageService: ChromeStorageService,
  progress: MasterBackupProgress,
  file: File,
  password: string,
): Promise<{ storageNote?: string }> => {
  progress({ message: 'Reading backup file...' });

  let note: string | undefined;
  try {
    const arrayBuffer = await file.arrayBuffer();
    const zipData = new Uint8Array(arrayBuffer);

    progress({ message: 'Decompressing backup...' });
    // New files (v2) are wrapped in a stronger password lock (backupEnvelope.ts); old ones open as before.
    const { files: unzipped } = await openBackup(zipData, password, unzipAsync);

    const chromeStorageRaw = unzipped['chromeStorage.json'];
    if (!chromeStorageRaw) {
      throw new Error('Invalid backup file: missing chromeStorage.json');
    }

    const manifestRaw = unzipped['manifest.json'];
    const isLegacy = !manifestRaw;

    // Only the derived key goes to the background: chrome.runtime messages
    // reach every extension page, and the password should not.
    let salt: unknown;
    try {
      salt = (JSON.parse(new TextDecoder().decode(chromeStorageRaw)) as { salt?: unknown }).salt;
    } catch {
      throw new Error('Invalid backup file: chromeStorage.json is unreadable');
    }
    if (typeof salt !== 'string' || !salt) throw new Error('Invalid backup file: missing salt');
    const passwordKey = await derivePasswordKey(password, salt);

    if (isLegacy) {
      // Legacy backup — only chromeStorage.json matters
      progress({ message: 'Restoring account keys...' });

      const response = await chrome.runtime.sendMessage({
        action: 'MASTER_RESTORE',
        legacy: true,
        chromeStorageData: toBase64(chromeStorageRaw),
        passwordKey,
      });

      if (!response.success) {
        throw new Error(response.error || 'Restore failed');
      }
      note = noteFrom(response);
    } else {
      // v1/v2 backup — send manifest, chromeStorage, settings, and chunks
      const settingsRaw = unzipped['settings.bin'];
      if (!settingsRaw) {
        throw new Error('Invalid backup file: missing settings.bin');
      }

      // Extract only chunk files
      const chunks: Record<string, string> = {};
      for (const key of Object.keys(unzipped)) {
        if (key.includes('chunk-') && key.endsWith('.bin')) {
          chunks[key] = toBase64(unzipped[key]);
        }
      }

      progress({ message: 'Verifying password and restoring...' });

      const response = await chrome.runtime.sendMessage({
        action: 'MASTER_RESTORE',
        legacy: false,
        manifestData: toBase64(manifestRaw),
        chromeStorageData: toBase64(chromeStorageRaw),
        settingsData: toBase64(settingsRaw),
        chunksData: chunks,
        passwordKey,
      });

      if (!response.success) {
        throw new Error(response.error || 'Restore failed');
      }
      note = noteFrom(response);
    }

    progress({ message: note ? `Restored. ${note}` : 'Restore complete!' });
    return note ? { storageNote: note } : {};
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    progress({ message: `Restore failed: ${message}` });
    throw error;
  }
};
