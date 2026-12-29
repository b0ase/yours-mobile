/**
 * Wallet backup switch (docs/WALLET-BACKUP.md). Off unless the build sets VITE_WALLET_BACKUP=1, which is done only for a
 * release that has it approved: with it off nothing here is shown, nothing is read and no request is ever made.
 */
export const WALLET_BACKUP_ENABLED: boolean = import.meta.env.VITE_WALLET_BACKUP === '1';

/** The one server the sealed copies are kept on. Its origin is part of every signature. */
export const WALLET_BACKUP_ORIGIN = 'https://files.bdrivex.com';

export const walletBackupAvailable = (): boolean => WALLET_BACKUP_ENABLED;
