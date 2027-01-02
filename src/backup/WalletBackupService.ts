import {
  FileRestoreReader,
  Zip,
  ZipDeflate,
  type BackupManifest,
  type BackupProgressCallback,
} from '@1sat/wallet-browser';
import { encode } from '@msgpack/msgpack';
import { PrivateKey, Utils } from '@bsv/sdk';
import { sdk, type WalletStorageManager } from '@bsv/wallet-toolbox-client';
import { isRealAccount, type ChromeStorageService } from '../services/ChromeStorage.service';
import { isOurServer } from '../services/ourServer';
import type { Account } from '../services/types/chromeStorage.types';
import type { Theme } from '../theme.types';
import { DEFAULT_STORAGE_REMOTE_URL } from '../utils/constants';
import { decrypt, encrypt } from '../utils/crypto';
import { safeFeeRate } from '../utils/feeRate';

type Chain = 'main' | 'test';
type SyncChunk = sdk.SyncChunk;
type RequestSyncChunkArgs = sdk.RequestSyncChunkArgs;

// ── v2 multi-account manifest types ──────────────────────────────

export interface AccountManifestEntry {
  identityKey: string;
  identityAddress: string;
  name: string;
  chunkCount: number;
}

export interface BackupManifestV2 {
  version: 2;
  createdAt: string;
  chain: Chain;
  accounts: AccountManifestEntry[];
}

/** Union of v1 (single-account) and v2 (multi-account) manifests. */
export type AnyBackupManifest = BackupManifest | BackupManifestV2;

/** Progress event emitted during multi-account backup. */
export interface MultiAccountProgressEvent {
  stage: 'preparing' | 'exporting' | 'complete' | 'error';
  accountName?: string;
  accountIndex?: number;
  totalAccounts?: number;
  message: string;
}

/** Account descriptor passed into exportAllAccounts. */
export interface BackupAccountDescriptor {
  identityKey: string;
  identityAddress: string;
  name: string;
}

/** Sentinel manifest for legacy (pre-BRC-100) SPV-store backups that have no manifest.json. */
export interface BackupManifestLegacy {
  version: 0;
  createdAt: string;
  chain: Chain;
  /** Legacy backups have no wallet-toolbox chunks — keys only. */
  keysOnly: true;
}

export type AnyBackupManifestOrLegacy = AnyBackupManifest | BackupManifestLegacy;
/** What a restore answers: the manifest, plus the line naming a replaced storage server when there was one. */
export type RestoredManifest = AnyBackupManifestOrLegacy & { storageNote?: string };

function isV2Manifest(m: AnyBackupManifest): m is BackupManifestV2 {
  return m.version === 2;
}

/**
 * Chrome storage shape from legacy (pre-BRC-100) backups.
 * These include the full ChromeStorageObject with passKey embedded.
 */
interface LegacyChromeStorage {
  accounts: Record<string, Account>;
  selectedAccount: string;
  accountNumber: number;
  salt: string;
  passKey?: string;
  colorTheme?: Theme;
  version?: number;
  hasUpgradedToSPV?: boolean;
  [key: string]: unknown;
}

/**
 * Entity names in the order expected by getSyncChunk.
 * Must match the chunkers array in wallet-toolbox-mobile.
 */
const SYNC_ENTITY_NAMES = [
  'provenTx',
  'outputBasket',
  'outputTag',
  'txLabel',
  'transaction',
  'output',
  'txLabelMap',
  'outputTagMap',
  'certificate',
  'certificateField',
  'commission',
  'provenTxReq',
] as const;

/**
 * Create initial offsets array for getSyncChunk.
 * All offsets start at 0 to read from the beginning.
 */
function createInitialOffsets(): Array<{ name: string; offset: number }> {
  return SYNC_ENTITY_NAMES.map((name) => ({ name, offset: 0 }));
}

/**
 * Chrome storage data to include in backup.
 * Excludes passKey (derived from password) and transient session data.
 */
interface BackupChromeStorage {
  accounts: Record<string, Account>;
  selectedAccount: string;
  accountNumber: number;
  salt: string;
  colorTheme?: Theme;
  showWelcome?: boolean;
  deviceId?: string;
  version?: number;
}

/**
 * Check if a SyncChunk has any data.
 */
function chunkHasData(chunk: SyncChunk): boolean {
  return Boolean(
    (chunk.provenTxs && chunk.provenTxs.length > 0) ||
    (chunk.provenTxReqs && chunk.provenTxReqs.length > 0) ||
    (chunk.outputBaskets && chunk.outputBaskets.length > 0) ||
    (chunk.txLabels && chunk.txLabels.length > 0) ||
    (chunk.outputTags && chunk.outputTags.length > 0) ||
    (chunk.transactions && chunk.transactions.length > 0) ||
    (chunk.txLabelMaps && chunk.txLabelMaps.length > 0) ||
    (chunk.commissions && chunk.commissions.length > 0) ||
    (chunk.outputs && chunk.outputs.length > 0) ||
    (chunk.outputTagMaps && chunk.outputTagMaps.length > 0) ||
    (chunk.certificates && chunk.certificates.length > 0) ||
    (chunk.certificateFields && chunk.certificateFields.length > 0),
  );
}

/** The lists a page carries, one per entity. */
const PAGE_LISTS = [
  ...['provenTxs', 'outputBaskets', 'outputTags', 'txLabels', 'transactions', 'outputs'],
  ...['txLabelMaps', 'outputTagMaps', 'certificates', 'certificateFields', 'commissions', 'provenTxReqs'],
];

/**
 * A backup file's pieces, one page each. A whole file ends with a page of empty lists, which is what tells the toolbox
 * it is done. A file cut short has none, and the reader's own answer past its last piece has no lists at all, which the
 * toolbox takes for "more to come": it asked again for ever, holding the wallet's lock. So that page gets them here.
 */
export const backupFileReader = (chunks: Record<string, Uint8Array<ArrayBuffer>>, manifest: BackupManifest) => {
  const reader = new FileRestoreReader(chunks, manifest);
  const read = reader.getSyncChunk.bind(reader);
  reader.getSyncChunk = async (args) => {
    const page = (await read(args)) as unknown as Record<string, unknown>;
    if (!PAGE_LISTS.some((k) => page[k] !== undefined)) for (const k of PAGE_LISTS) page[k] = [];
    return page as unknown as SyncChunk;
  };
  return reader;
};

/**
 * Per-account pending restore data stored in IndexedDB.
 * Keyed by identityKey so each account's data can be imported independently
 * when that account becomes the active wallet.
 *
 * `syncFromReader` enforces that the identityKey matches the authenticated
 * wallet, so we must import one account at a time as each is activated.
 */
interface AccountPendingRestore {
  manifest: BackupManifest; // v1-shaped manifest for FileRestoreReader
  // Narrow `ArrayBuffer`-backed variant — required so the value is assignable
  // to fflate's `Unzipped` when constructing `FileRestoreReader`.
  chunks: Record<string, Uint8Array<ArrayBuffer>>; // flat chunk keys (chunk-XXXX.bin)
  chunkCount: number;
  /**
   * The account was moved off a storage server that isn't ours, so no server we use is known to hold this data: it is
   * kept until it has been taken into this device's own store.
   */
  onlyCopy?: boolean;
  /** Failed import attempts so far; the caller gives up after a few. */
  attempts?: number;
}

// IndexedDB name for storing pending restore data
const PENDING_RESTORE_DB = 'yours-wallet-pending-restore';
const PENDING_RESTORE_STORE = 'pending';

/**
 * WalletBackupService orchestrates backup/restore operations for the wallet.
 *
 * For BACKUP: Directly reads sync chunks from storage using runAsSync/getSyncChunk,
 * avoiding the need for a complex provider that tracks sync state.
 *
 * For RESTORE (two-phase):
 * 1. restoreChromeStorage: Restores accounts/settings when no wallet exists
 * 2. importPendingWalletData: Called after unlock to import wallet data
 */
export class WalletBackupService {
  /**
   * Export wallet data for ALL accounts to a single ZIP file (v2 format).
   *
   * Opens each account's own wallet/storage (via `openAccount`) so remote-active
   * and multi-account backups read the correct authenticated store — not only
   * the currently unlocked account's session.
   *
   * ZIP layout:
   *   manifest.json              — v2 manifest with per-account metadata
   *   chromeStorage.json         — all accounts' encrypted keys & settings
   *   settings.bin               — storage settings (from last opened account)
   *   <identityAddress>/chunk-XXXX.bin — per-account wallet data chunks
   */
  static async exportAllAccounts(
    chromeStorageService: ChromeStorageService,
    chain: Chain,
    accounts: BackupAccountDescriptor[],
    openAccount: (
      account: BackupAccountDescriptor,
    ) => Promise<{ storage: WalletStorageManager; close: () => Promise<void> }>,
    passwordKey: string | undefined,
    onProgress: (event: MultiAccountProgressEvent) => void,
  ): Promise<Blob> {
    onProgress({ stage: 'preparing', message: 'Preparing backup...', totalAccounts: accounts.length });

    // A backup must never depend on a USB drive. With USB security on, the
    // stored blobs are under the combined key; the archive gets copies under
    // the password-only key, which is exactly what restore derives.
    const exportAccounts = await this.accountsForExport(chromeStorageService, passwordKey);

    // Capture before openAccount switches selectedAccount for each wallet.
    const initialChromeStorage = await chromeStorageService.getAndSetStorage();
    const originalSelectedAccount = initialChromeStorage?.selectedAccount || '';

    const zipChunks: Uint8Array[] = [];
    let zipError: Error | null = null;

    const zip = new Zip((err, data) => {
      if (err) {
        zipError = err;
        return;
      }
      zipChunks.push(data);
    });

    const fileBackupStorageKey = 'file-backup-' + Date.now();
    const accountManifestEntries: AccountManifestEntry[] = [];
    let settings: ReturnType<WalletStorageManager['getSettings']> | undefined;

    // Export each account's wallet data from that account's own storage session
    for (let acctIdx = 0; acctIdx < accounts.length; acctIdx++) {
      const acct = accounts[acctIdx];

      onProgress({
        stage: 'exporting',
        accountName: acct.name,
        accountIndex: acctIdx,
        totalAccounts: accounts.length,
        message: `Switching to "${acct.name}" (${acctIdx + 1} of ${accounts.length})...`,
      });

      const { storage, close } = await openAccount(acct);
      try {
        settings = storage.getSettings();
        const storageIdentityKey = settings.storageIdentityKey;

        onProgress({
          stage: 'exporting',
          accountName: acct.name,
          accountIndex: acctIdx,
          totalAccounts: accounts.length,
          message: `Backing up "${acct.name}" (${acctIdx + 1} of ${accounts.length})...`,
        });

        let chunkCount = 0;
        let offsets = createInitialOffsets();

        for (;;) {
          const args: RequestSyncChunkArgs = {
            identityKey: acct.identityKey,
            fromStorageIdentityKey: storageIdentityKey,
            toStorageIdentityKey: fileBackupStorageKey,
            since: undefined,
            maxRoughSize: 10000000,
            maxItems: 1000,
            offsets,
          };

          const chunk = await storage.runAsSync(async (sync) => sync.getSyncChunk(args));

          const chunkName = `${acct.identityAddress}/chunk-${String(chunkCount).padStart(4, '0')}.bin`;
          const encoded = encode(chunk);
          const deflate = new ZipDeflate(chunkName, { level: 6 });
          zip.add(deflate);
          deflate.push(new Uint8Array(encoded), true);

          chunkCount++;

          if (!chunkHasData(chunk)) break;

          const entityCounts: Record<string, number> = {
            provenTx: chunk.provenTxs?.length ?? 0,
            outputBasket: chunk.outputBaskets?.length ?? 0,
            outputTag: chunk.outputTags?.length ?? 0,
            txLabel: chunk.txLabels?.length ?? 0,
            transaction: chunk.transactions?.length ?? 0,
            output: chunk.outputs?.length ?? 0,
            txLabelMap: chunk.txLabelMaps?.length ?? 0,
            outputTagMap: chunk.outputTagMaps?.length ?? 0,
            certificate: chunk.certificates?.length ?? 0,
            certificateField: chunk.certificateFields?.length ?? 0,
            commission: chunk.commissions?.length ?? 0,
            provenTxReq: chunk.provenTxReqs?.length ?? 0,
          };

          offsets = offsets.map((o) => ({
            name: o.name,
            offset: o.offset + (entityCounts[o.name] ?? 0),
          }));
        }

        if (zipError) throw zipError;

        accountManifestEntries.push({
          identityKey: acct.identityKey,
          identityAddress: acct.identityAddress,
          name: acct.name,
          chunkCount,
        });
      } finally {
        await close();
      }
    }

    if (!settings) {
      throw new Error('No accounts exported');
    }

    // Add Chrome storage data (all accounts' keys & settings)
    onProgress({
      stage: 'exporting',
      message: 'Exporting account settings...',
      totalAccounts: accounts.length,
    });
    const chromeStorage = await chromeStorageService.getAndSetStorage();
    const backupChromeStorage: BackupChromeStorage = {
      accounts: exportAccounts,
      selectedAccount: originalSelectedAccount || chromeStorage?.selectedAccount || '',
      accountNumber: chromeStorage?.accountNumber || 1,
      salt: chromeStorage?.salt || '',
      colorTheme: chromeStorage?.colorTheme,
      showWelcome: chromeStorage?.showWelcome,
      deviceId: chromeStorage?.deviceId,
      version: chromeStorage?.version,
    };

    const chromeStorageDeflate = new ZipDeflate('chromeStorage.json', { level: 6 });
    zip.add(chromeStorageDeflate);
    chromeStorageDeflate.push(new TextEncoder().encode(JSON.stringify(backupChromeStorage, null, 2)), true);

    // Add settings
    const settingsDeflate = new ZipDeflate('settings.bin', { level: 6 });
    zip.add(settingsDeflate);
    settingsDeflate.push(new Uint8Array(encode(settings)), true);

    // Create v2 manifest
    const manifest: BackupManifestV2 = {
      version: 2,
      createdAt: new Date().toISOString(),
      chain,
      accounts: accountManifestEntries,
    };

    const manifestDeflate = new ZipDeflate('manifest.json', { level: 6 });
    zip.add(manifestDeflate);
    manifestDeflate.push(new TextEncoder().encode(JSON.stringify(manifest, null, 2)), true);

    zip.end();
    if (zipError) throw zipError;

    onProgress({ stage: 'complete', message: 'Backup complete!', totalAccounts: accounts.length });

    return new Blob(zipChunks as unknown as BlobPart[], { type: 'application/zip' });
  }

  // ============================================================
  // TWO-PHASE RESTORE (for when no wallet exists)
  // ============================================================

  /**
   * Phase 1: Restore from pre-extracted backup data.
   *
   * The popup decompresses the ZIP (where Web Workers are available) and sends
   * only the entries the background needs. This method never touches the raw ZIP.
   *
   * For legacy backups: only chromeStorage is provided (keys-only restore).
   * For v1/v2 backups: chromeStorage + manifest + settings + chunks are provided.
   */
  static async restoreFromExtractedData(
    chromeStorageService: ChromeStorageService,
    data: {
      chromeStorage: Uint8Array;
      manifest?: Uint8Array;
      settings?: Uint8Array;
      chunks?: Record<string, Uint8Array<ArrayBuffer>>;
      isLegacy: boolean;
    },
    passwordKey: string,
    onProgress: BackupProgressCallback,
    /** Runs after every check passes and before the first write (e.g. clearing old USB state). */
    beforeWrite?: () => Promise<void>,
  ): Promise<RestoredManifest> {
    // Parse chromeStorage (shared by all formats)
    const chromeStorageJson = new TextDecoder().decode(data.chromeStorage);

    if (data.isLegacy) {
      // ── Legacy restore (keys only) ──────────────────────────────
      onProgress({ stage: 'importing', message: 'Detected older backup format. Restoring account keys...' });

      const legacyStorage = this.stripUsbState(JSON.parse(chromeStorageJson) as LegacyChromeStorage);
      const passKey = await this.verifyPasswordKey(legacyStorage, passwordKey);
      const legacyAccounts = await this.authenticateAccounts(legacyStorage.accounts, passKey);
      const live = chromeStorageService.storage;
      await this.assertResidentAccountsSurvive(live?.accounts, legacyAccounts, passKey);
      const legacyStore = this.ourStorageOnly(legacyAccounts);
      legacyStorage.accounts = this.keepDeviceLock(legacyStore.accounts, live?.accounts, live?.selectedAccount);
      if (!legacyStorage.accounts[legacyStorage.selectedAccount])
        throw new Error('Invalid backup file: missing encrypted keys');
      await beforeWrite?.();

      onProgress({ stage: 'importing', message: 'Restoring account settings...' });
      const legacyNote = [this.storageNote(legacyStore.replaced), this.OLD_BACKUP_NOTE].filter(Boolean).join(' ');

      await chromeStorageService.update({
        accounts: legacyStorage.accounts,
        selectedAccount: legacyStorage.selectedAccount,
        accountNumber: legacyStorage.accountNumber,
        salt: legacyStorage.salt,
        colorTheme: legacyStorage.colorTheme,
        version: legacyStorage.version,
        lastActiveTime: Date.now(),
      });
      await chromeStorageService.setPassKey(passKey);

      console.log('[WalletBackupService] Legacy backup restored (keys only).');
      onProgress({
        stage: 'complete',
        message: `Keys restored! Wallet data will sync on first unlock. ${legacyNote}`,
      });

      return {
        version: 0,
        createdAt: new Date().toISOString(),
        chain: 'main',
        keysOnly: true,
        storageNote: legacyNote,
      };
    }

    // ── v1/v2 restore ──────────────────────────────────────────
    if (!data.manifest || !data.settings || !data.chunks) {
      throw new Error('Invalid restore data: missing manifest, settings, or chunks');
    }

    const manifest = JSON.parse(new TextDecoder().decode(data.manifest)) as AnyBackupManifest;
    if (manifest.version !== 1 && manifest.version !== 2) {
      throw new Error(`Unsupported backup version: ${(manifest as { version: number }).version}`);
    }

    const backupChromeStorage = this.stripUsbState(JSON.parse(chromeStorageJson) as BackupChromeStorage);
    const passKey = await this.verifyPasswordKey(backupChromeStorage, passwordKey);
    const fileAccounts = await this.authenticateAccounts(backupChromeStorage.accounts, passKey);
    const live = chromeStorageService.storage;
    await this.assertResidentAccountsSurvive(live?.accounts, fileAccounts, passKey);
    const backupStore = this.ourStorageOnly(fileAccounts);
    backupChromeStorage.accounts = this.keepDeviceLock(backupStore.accounts, live?.accounts, live?.selectedAccount);
    if (!backupChromeStorage.accounts[backupChromeStorage.selectedAccount])
      throw new Error('Invalid backup file: missing encrypted keys');
    await beforeWrite?.();

    onProgress({ stage: 'importing', message: 'Restoring account settings...' });

    await chromeStorageService.update({
      accounts: backupChromeStorage.accounts,
      selectedAccount: backupChromeStorage.selectedAccount,
      accountNumber: backupChromeStorage.accountNumber,
      salt: backupChromeStorage.salt,
      colorTheme: backupChromeStorage.colorTheme,
      showWelcome: backupChromeStorage.showWelcome,
      deviceId: backupChromeStorage.deviceId,
      version: backupChromeStorage.version,
      lastActiveTime: Date.now(),
    });
    await chromeStorageService.setPassKey(passKey);

    // Store wallet data chunks in IndexedDB per-account for Phase 2 import.
    // syncFromReader enforces identityKey === authenticated wallet, so each
    // account's data is stored separately and imported when that account is active.
    onProgress({ stage: 'importing', message: 'Storing wallet data for import...' });

    /** Pieces the file says it has, and those that can be used: a later piece builds on every one before it. */
    let said = 0;
    let usable = 0;
    const wholePieces = (chunkCount: unknown, has: (i: number) => boolean): number => {
      const count = Number.isSafeInteger(chunkCount) && (chunkCount as number) > 0 ? (chunkCount as number) : 0;
      let n = 0;
      while (n < count && has(n)) n++;
      said += count;
      usable += n;
      return n;
    };
    const moved = new Set(backupStore.movedKeys);

    if (isV2Manifest(manifest)) {
      for (const acct of manifest.accounts) {
        const pieces = wholePieces(
          acct.chunkCount,
          (i) => !!data.chunks![`${acct.identityAddress}/chunk-${String(i).padStart(4, '0')}.bin`],
        );
        const flatChunks: Record<string, Uint8Array<ArrayBuffer>> = {};
        for (let i = 0; i < pieces; i++) {
          const namespacedKey = `${acct.identityAddress}/chunk-${String(i).padStart(4, '0')}.bin`;
          const flatKey = `chunk-${String(i).padStart(4, '0')}.bin`;
          if (data.chunks[namespacedKey]) {
            flatChunks[flatKey] = data.chunks[namespacedKey];
          }
        }
        const v1Compat: BackupManifest = {
          version: 1,
          createdAt: manifest.createdAt,
          chain: manifest.chain,
          identityKey: acct.identityKey,
          chunkCount: pieces,
        };
        await this.storeAccountPendingRestore(acct.identityKey, {
          manifest: v1Compat,
          chunks: flatChunks,
          chunkCount: pieces,
          ...(moved.has(acct.identityKey) ? { onlyCopy: true } : {}),
        });
        console.log(
          `[WalletBackupService] Stored pending data for "${acct.name}" (${Object.keys(flatChunks).length} chunks)`,
        );
      }
    } else {
      // v1: single account — chunks have flat keys already
      const pieces = wholePieces(manifest.chunkCount, (i) => !!data.chunks![`chunk-${String(i).padStart(4, '0')}.bin`]);
      await this.storeAccountPendingRestore(manifest.identityKey, {
        manifest: { ...manifest, chunkCount: pieces },
        chunks: data.chunks,
        chunkCount: pieces,
        ...(moved.has(manifest.identityKey) ? { onlyCopy: true } : {}),
      });
      console.log(
        `[WalletBackupService] Stored pending data for v1 account (${Object.keys(data.chunks).length} chunks)`,
      );
    }

    console.log('[WalletBackupService] All pending restore data stored successfully');
    const missing = this.missingNote(said - usable, said);
    onProgress({
      stage: 'complete',
      message: [
        missing ? 'Keys restored.' : 'Restore complete! Initializing wallet...',
        missing,
        this.storageNote(backupStore.replaced),
      ]
        .filter(Boolean)
        .join(' '),
    });

    const note = [missing, this.storageNote(backupStore.replaced)].filter(Boolean).join(' ');
    return note ? { ...manifest, storageNote: note } : manifest;
  }

  /**
   * Account blobs as they should appear in an archive: always under the
   * password-only key. Fails closed if USB security is on and the combined
   * key (session) or the password is unavailable.
   */
  private static async accountsForExport(
    chromeStorageService: ChromeStorageService,
    passwordKey: string | undefined,
  ): Promise<Record<string, Account>> {
    const storage = await chromeStorageService.getAndSetStorage();
    // Ghost entries (no addresses, no keys) are skipped: opening one for export never finishes.
    const accounts = Object.fromEntries(
      Object.entries(storage?.accounts || {}).filter(([, a]) => isRealAccount(a)),
    ) as Record<string, Account>;
    const usbSecurity = storage?.usbSecurity;
    if (!usbSecurity?.enabled) return accounts;
    if (!passwordKey) throw new Error('Password required to back up while USB key security is on');
    const combinedKey = await chromeStorageService.getPassKey();
    if (!combinedKey) throw new Error('Wallet is locked');
    const out: Record<string, Account> = {};
    for (const [id, account] of Object.entries(accounts)) {
      if (!account?.encryptedKeys) {
        out[id] = account;
        continue;
      }
      const plain = await decrypt(account.encryptedKeys, combinedKey);
      const reEncrypted = await encrypt(plain, passwordKey);
      if ((await decrypt(reEncrypted, passwordKey)) !== plain) throw new Error(`Backup verification failed for ${id}`);
      const { keyEpoch: _epoch, ...rest } = account;
      out[id] = { ...rest, encryptedKeys: reEncrypted };
    }
    return out;
  }

  /**
   * A restore merges the archive's accounts into the live map but replaces the single root salt
   * and the session key with the archive's. An account already on this device and not in the
   * archive keeps keys sealed under the old key, which no longer exists afterwards, so it would be
   * locked out for good (agent accounts have no seed to fall back on). Refuse before any write
   * unless every such account still opens with the restored key (same wallet, same password).
   * `backupAccounts` are the ones the restore will write (authenticateAccounts): an account the file only names, with
   * no keys, isn't restored and counts as not in it.
   */
  static async assertResidentAccountsSurvive(
    liveAccounts: Record<string, Account> | undefined,
    backupAccounts: Record<string, Account> | undefined,
    passKey: string,
  ): Promise<void> {
    const stranded: string[] = [];
    for (const [id, account] of Object.entries(liveAccounts || {})) {
      if (!account?.encryptedKeys || (backupAccounts && id in backupAccounts)) continue;
      let opens = false;
      try {
        JSON.parse(await decrypt(account.encryptedKeys, passKey));
        opens = true;
      } catch {
        opens = false;
      }
      if (!opens) stranded.push(account.name || id);
    }
    if (stranded.length) {
      throw new Error(
        `This browser already has a wallet with accounts that are not in this backup (${stranded.join(', ')}). ` +
          'Restoring would lock them out. Back up this wallet and sign out first, or restore on a fresh install.',
      );
    }
  }

  /**
   * Auto-lock is this device's own choice. Restoring onto a device that already has accounts keeps it: the file's is
   * plain text, and one set to Never would quietly leave the wallet open.
   */
  static keepDeviceLock(
    restored: Record<string, Account>,
    live: Record<string, Account> | undefined,
    selected: string | undefined,
  ): Record<string, Account> {
    const here = Object.entries(live ?? {}).filter(([, a]) => isRealAccount(a));
    if (!here.length) return restored;
    const fallback = here.find(([id]) => id === selected)?.[1] ?? here[0][1];
    return Object.fromEntries(
      Object.entries(restored).map(([id, a]) => {
        const s = (here.find(([x]) => x === id)?.[1] ?? fallback).settings;
        const settings = { ...a.settings, lockTimeout: s?.lockTimeout ?? 0, lockTimeoutChosen: !!s?.lockTimeoutChosen };
        return [id, { ...a, settings } as Account];
      }),
    );
  }

  /** Archives never carry USB state, but strip defensively so a hand-edited file can't smuggle it in. */
  private static stripUsbState<T extends { accounts: Record<string, Account> }>(storage: T): T {
    const cleaned = { ...storage } as T & Record<string, unknown>;
    delete cleaned.usbSecurity;
    delete cleaned.keyEpoch;
    delete cleaned.keyRekey;
    delete cleaned.keyRecovery;
    const accounts: Record<string, Account> = {};
    for (const [id, account] of Object.entries(storage.accounts || {})) {
      const { keyEpoch: _epoch, ...rest } = account;
      accounts[id] = rest as Account;
    }
    cleaned.accounts = accounts;
    return cleaned;
  }

  /**
   * A backup's storage servers are kept only when they are ours: our storage server (isOurServer) or the default
   * store (DEFAULT_STORAGE_REMOTE_URL). An account record's storageConfig is plain text in the file, so an edited
   * backup could otherwise point the restored wallet at a stranger's server, which would then hold its wallet data.
   * Any other server is replaced with the default and named, so the restore can say which one (owner, 16 Dec 2026:
   * "ours only, else default").
   */
  static ourStorageOnly(accounts: Record<string, Account>): {
    accounts: Record<string, Account>;
    replaced: string[];
    /** Identity keys of the accounts whose storage server was replaced. */
    movedKeys: string[];
  } {
    const movedKeys: string[] = [];
    const defaultOrigin = new URL(DEFAULT_STORAGE_REMOTE_URL).origin;
    // https only: our own host over http would send the wallet's data in the clear (review of #704, 1).
    const ours = (u: unknown): u is string => {
      if (typeof u !== 'string' || !u) return false;
      try {
        const url = new URL(u);
        return url.protocol === 'https:' && (isOurServer(u) || url.origin === defaultOrigin);
      } catch {
        return false;
      }
    };
    const nameOf = (u: unknown): string => {
      if (typeof u !== 'string') return 'an unreadable entry';
      try {
        return new URL(u).host || u.slice(0, 100);
      } catch {
        return u.slice(0, 100);
      }
    };
    const replaced = new Set<string>();
    const out: Record<string, Account> = {};
    for (const [id, account] of Object.entries(accounts)) {
      const cfg = account.storageConfig as { activeRemote?: unknown; remotes?: unknown } | undefined;
      if (!cfg || typeof cfg !== 'object') {
        const { storageConfig: _drop, ...rest } = account;
        out[id] = (cfg === undefined ? account : rest) as Account;
        continue;
      }
      const listed = cfg.remotes === undefined || Array.isArray(cfg.remotes);
      const remotes = Array.isArray(cfg.remotes) ? (cfg.remotes as unknown[]) : [];
      const foreign = [cfg.activeRemote, ...remotes].filter((u) => u !== undefined && u !== '' && !ours(u));
      for (const u of foreign) replaced.add(nameOf(u));
      if (!listed) replaced.add('an unreadable entry');
      if ((foreign.length || !listed) && account.pubKeys?.identityPubKey)
        movedKeys.push(account.pubKeys.identityPubKey);
      const kept = [...new Set(remotes.filter(ours))];
      // Rebuilt from the two fields every time, so nothing else in the file survives: the deprecated serverKeys would
      // otherwise be trusted at startup as our server's key (review of #704, 2).
      out[id] = {
        ...account,
        storageConfig:
          foreign.length || !listed
            ? {
                activeRemote: ours(cfg.activeRemote) ? cfg.activeRemote : DEFAULT_STORAGE_REMOTE_URL,
                remotes: [...new Set([DEFAULT_STORAGE_REMOTE_URL, ...kept])],
              }
            : {
                ...(ours(cfg.activeRemote) ? { activeRemote: cfg.activeRemote } : {}),
                ...(Array.isArray(cfg.remotes) ? { remotes: kept } : {}),
              },
      };
    }
    return { accounts: out, replaced: [...replaced], movedKeys };
  }

  /** The line the restore ends with when pieces of the wallet's records are missing from the file. */
  static missingNote(missing: number, total: number): string {
    if (missing <= 0) return '';
    return `This backup file is damaged: ${missing} of its ${total} pieces can't be used, so some coins, tokens or history may not show. If you have another backup file, restore that one.`;
  }

  /** The line a restore from the old backup format ends with. */
  static readonly OLD_BACKUP_NOTE = 'That backup is in an old format. Make a new backup in Settings.';

  /** The line the restore ends with when a backup named a storage server that isn't ours. */
  static storageNote(replaced: string[]): string {
    if (!replaced.length) return '';
    const names = replaced.join(', ');
    return `This backup used the storage server ${names}, which isn't one of ours, so it was restored with the default storage.`;
  }

  /**
   * Verify the password against the backup's encrypted keys and return the derived passKey.
   */
  /**
   * Every account in the archive, opened with the password and rebuilt from its own keys (b-Aware 897). The password
   * check opens only the selected account, and the rest of an account record (its addresses and public keys) is plain
   * text anyone holding the file can edit. So an account whose keys don't open with this password, or that is filed
   * under an identity its keys don't have, is refused before anything is written; the addresses and public keys come
   * from the keys, never from the file. Keyless ghost entries are dropped (export skips them too).
   */
  static async authenticateAccounts(
    accounts: Record<string, Account> | undefined,
    passKey: string,
  ): Promise<Record<string, Account>> {
    const out: Record<string, Account> = {};
    for (const [id, account] of Object.entries(accounts || {})) {
      if (!isRealAccount(account)) continue;
      const refused = new Error(
        `This backup's account "${account.name || id}" doesn't open with this password or doesn't match its keys, ` +
          'so nothing was restored. Use the original, unedited backup file.',
      );
      let keys: Record<string, unknown>;
      try {
        keys = JSON.parse(await decrypt(account.encryptedKeys, passKey)) as Record<string, unknown>;
      } catch {
        throw refused;
      }
      const pub = (field: string, wif: string): string | null => {
        const v = keys[wif];
        if (typeof v !== 'string' || !v) return null;
        try {
          const k = PrivateKey.fromWif(v).toPublicKey();
          return field === 'address' ? k.toAddress() : k.toString();
        } catch {
          return null;
        }
      };
      // From the WIFs where the keys hold them (the strongest source), else the keys' own recorded values.
      const own = (field: 'address' | 'pubkey', wif: string, stored: string): string | null =>
        pub(field, wif) ?? (typeof keys[stored] === 'string' && keys[stored] ? (keys[stored] as string) : null);
      const identityAddress = own('address', 'identityWif', 'identityAddress');
      const bsvAddress = own('address', 'walletWif', 'walletAddress');
      const ordAddress = own('address', 'ordWif', 'ordAddress');
      const identityPubKey = own('pubkey', 'identityWif', 'identityPubKey');
      const bsvPubKey = own('pubkey', 'walletWif', 'walletPubKey');
      const ordPubKey = own('pubkey', 'ordWif', 'ordPubKey');
      if (!identityAddress || identityAddress !== id || !bsvAddress || !ordAddress) throw refused;
      if (!identityPubKey || !bsvPubKey || !ordPubKey) throw refused;
      // The oldest files were sealed without a check that they are unchanged: what the keys say of themselves must
      // agree with the keys. Compared without the network byte.
      const same = (said: unknown, real: string): boolean => {
        if (typeof said !== 'string' || !said) return true;
        try {
          return String(Utils.fromBase58Check(said).data) === String(Utils.fromBase58Check(real).data);
        } catch {
          return false;
        }
      };
      if (!same(keys.walletAddress, bsvAddress) || !same(keys.ordAddress, ordAddress)) throw refused;
      if (!same(keys.identityAddress, identityAddress)) throw refused;
      // Plain text in the file, so not taken from it: the receive address is worked out again from the keys when the
      // account opens. The settings that move money or set how much work a scan does are checked (safeSettings).
      const { primaryAddress: _fromFile, ...rest } = account;
      out[id] = {
        ...rest,
        settings: this.safeSettings(account.settings),
        addresses: { bsvAddress, ordAddress, identityAddress },
        pubKeys: { bsvPubKey, ordPubKey, identityPubKey },
      };
    }
    return out;
  }

  /** Highest receive address index taken from a backup file. */
  static readonly MAX_RESTORED_KEY_INDEX = 1000;

  /**
   * An account's settings from a backup file. An edited file could set a fee that burns the balance, an address scan
   * that never ends, or sites that sign in to Twetch without asking. The scan mark is dropped so history is read again.
   */
  private static safeSettings(settings: Account['settings']): Account['settings'] {
    if (!settings || typeof settings !== 'object') return settings;
    const { addressScanThrough: _scan, maxKeyIndex, ...rest } = settings;
    const next = { ...rest, customFeeRate: safeFeeRate(settings.customFeeRate) } as Account['settings'];
    if (typeof maxKeyIndex === 'number' && Number.isSafeInteger(maxKeyIndex) && maxKeyIndex >= 0)
      next.maxKeyIndex = Math.min(maxKeyIndex, this.MAX_RESTORED_KEY_INDEX);
    const twetch = (next as { twetch?: { loginSites?: unknown } }).twetch;
    if (twetch && typeof twetch === 'object') {
      const { loginSites: _sites, ...kept } = twetch;
      (next as { twetch?: unknown }).twetch = kept;
    }
    return next;
  }

  /**
   * The page derives PBKDF2(password, backup salt) itself and sends only that,
   * so the password never crosses the runtime message fan-out. Verified by
   * opening the selected account's keys.
   */
  private static async verifyPasswordKey(
    storage: { salt: string; accounts: Record<string, Account>; selectedAccount: string },
    passwordKey: string,
  ): Promise<string> {
    const { salt, accounts, selectedAccount } = storage;
    if (!salt) {
      throw new Error('Invalid backup file: missing salt');
    }
    if (!/^[0-9a-f]{64}$/.test(passwordKey)) {
      throw new Error('Invalid password key');
    }
    const account = accounts[selectedAccount];
    if (!account?.encryptedKeys) {
      throw new Error('Invalid backup file: missing encrypted keys');
    }

    try {
      const decryptedKeys = await decrypt(account.encryptedKeys, passwordKey);
      JSON.parse(decryptedKeys);
    } catch {
      throw new Error('Invalid password - unable to decrypt wallet keys');
    }

    return passwordKey;
  }

  /**
   * Phase 2: Import pending wallet data for the CURRENT account after unlock.
   *
   * syncFromReader enforces that identityKey matches the authenticated wallet,
   * so we can only import one account at a time. Pending data for other accounts
   * stays in IndexedDB until those accounts are activated (switched to).
   *
   * Called from initializeWallet() on every wallet init — including account switches.
   *
   * @param storage - WalletStorageManager instance (initialized for current account)
   * @param identityKey - The current account's identity public key
   * @param onProgress - Progress callback
   */
  static async importPendingWalletData(
    storage: WalletStorageManager,
    identityKey: string,
    onProgress: BackupProgressCallback,
  ): Promise<void> {
    const pending = await this.getAccountPendingRestore(identityKey);
    if (!pending) {
      return;
    }

    onProgress({
      stage: 'importing',
      message: `Importing wallet data (${pending.chunkCount} chunks)...`,
    });

    const reader = backupFileReader(pending.chunks, pending.manifest);
    const t0 = Date.now();
    const mark = (step: string) => onProgress({ stage: 'importing', message: `+${Date.now() - t0}ms ${step}` });

    // Where the chunks go depends on what is active. A local active store
    // takes them through the manager under its sync lock: the chunks ARE the
    // wallet. A remote active store already holds this account (it is the
    // active store), the local mirror fills from it on the toolbox's own
    // schedule, and pushing a backup chunk at either store here has been
    // observed to never complete. So with a remote active the parked chunks
    // are dropped. A future "restore as local-only" path (for when the remote
    // is gone) is the right home for that data.
    if (!storage.getActive().isStorageProvider()) {
      if (pending.onlyCopy) {
        // The server it came from was replaced, and the one now active may never have seen this account: the file's
        // records wait here and go in once this device's own store is the active one.
        onProgress({ stage: 'importing', message: 'Waiting to add your backup’s records to this device.' });
        return;
      }
      onProgress({ stage: 'importing', message: 'Remote storage is active; it already holds this account.' });
      await this.clearAccountPendingRestore(identityKey);
      return;
    }
    mark('local active: syncFromReader via manager');
    await storage.syncFromReader(identityKey, reader);
    mark('syncFromReader done');

    // Remove only this account's pending data — others stay for when they're activated
    await this.clearAccountPendingRestore(identityKey);

    onProgress({ stage: 'complete', message: 'Wallet data imported!' });
  }

  /**
   * After a restore: the backup says which outputs were spendable when it was
   * written, and any spent since would be picked for a send that fails at
   * broadcast. Ask the chain (one lookup per change output) and release
   * them: the toolbox's invalid-change review with `release`. Takes the
   * manager's locks, so the caller runs it once the address sync is done,
   * not in front of it.
   *
   * Goes through the manager's own listOutputs, so the review runs on
   * whichever store is active: the device's IndexedDB or a remote storage
   * server (the default for new accounts), whose listOutputs runs the same
   * special-op basket. It used to call runAsStorageProvider, which only a
   * local store supports, so with a remote active store every review failed
   * with 'Active "WalletStorageProvider" does not support "StorageProvider"
   * interface' and nothing was released.
   */
  static async reviewRestoredUtxos(
    storage: Pick<WalletStorageManager, 'getAuth' | 'listOutputs'>,
    identityKey: string,
  ): Promise<number> {
    try {
      const auth = await storage.getAuth();
      // The manager belongs to one identity; never review another account's outputs.
      if (auth.identityKey !== identityKey) return 0;
      const result = await storage.listOutputs({
        basket: sdk.specOpInvalidChange,
        tags: ['release', 'all'],
        tagQueryMode: 'all',
        includeLockingScripts: false,
        includeTransactions: false,
        includeCustomInstructions: false,
        includeTags: false,
        includeLabels: false,
        limit: 0,
        offset: 0,
        seekPermission: false,
        knownTxids: [],
      });
      const released = result.totalOutputs;
      console.log(`[WalletBackupService] post-restore UTXO review: ${released} released`);
      return released;
    } catch (err) {
      console.error('[WalletBackupService] post-restore UTXO review failed:', err);
      return 0;
    }
  }

  /**
   * Check if there's pending wallet data for a specific account.
   */
  static async hasPendingRestore(identityKey: string): Promise<boolean> {
    const pending = await this.getAccountPendingRestore(identityKey);
    return pending !== null;
  }

  // ── Per-account IndexedDB storage ────────────────────────────

  private static async storeAccountPendingRestore(identityKey: string, data: AccountPendingRestore): Promise<void> {
    const db = await this.openPendingRestoreDB();
    const tx = db.transaction(PENDING_RESTORE_STORE, 'readwrite');
    const store = tx.objectStore(PENDING_RESTORE_STORE);
    await new Promise<void>((resolve, reject) => {
      const request = store.put(data, identityKey);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    db.close();
  }

  private static async getAccountPendingRestore(identityKey: string): Promise<AccountPendingRestore | null> {
    try {
      const db = await this.openPendingRestoreDB();
      const tx = db.transaction(PENDING_RESTORE_STORE, 'readonly');
      const store = tx.objectStore(PENDING_RESTORE_STORE);
      const result = await new Promise<AccountPendingRestore | undefined>((resolve, reject) => {
        const request = store.get(identityKey);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return result ?? null;
    } catch {
      return null;
    }
  }

  /** Record one failed import attempt for this account; returns the new count. */
  static async notePendingRestoreAttempt(identityKey: string): Promise<number> {
    const pending = await this.getAccountPendingRestore(identityKey);
    if (!pending) return 0;
    const attempts = (pending.attempts ?? 0) + 1;
    try {
      await this.storeAccountPendingRestore(identityKey, { ...pending, attempts });
    } catch {
      // Best effort: a failed bookkeeping write only delays giving up.
    }
    return attempts;
  }

  static async clearAccountPendingRestore(identityKey: string): Promise<void> {
    try {
      const db = await this.openPendingRestoreDB();
      const tx = db.transaction(PENDING_RESTORE_STORE, 'readwrite');
      const store = tx.objectStore(PENDING_RESTORE_STORE);
      await new Promise<void>((resolve, reject) => {
        const request = store.delete(identityKey);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
      db.close();
    } catch {
      // Ignore errors
    }
  }

  /**
   * Clear ALL pending restore data (e.g. on unrecoverable error).
   */
  static async clearAllPendingRestores(): Promise<void> {
    try {
      const db = await this.openPendingRestoreDB();
      const tx = db.transaction(PENDING_RESTORE_STORE, 'readwrite');
      const store = tx.objectStore(PENDING_RESTORE_STORE);
      await new Promise<void>((resolve, reject) => {
        const request = store.clear();
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
      db.close();
    } catch {
      // Ignore errors
    }
  }

  private static openPendingRestoreDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(PENDING_RESTORE_DB, 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PENDING_RESTORE_STORE)) {
          db.createObjectStore(PENDING_RESTORE_STORE);
        }
      };
    });
  }
}
