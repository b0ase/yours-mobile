/**
 * "Back up your wallet": pure decisions + the small amount of state they need. The backup itself
 * (encrypted file / recovery phrase) is in backupFile.ts and BackupStep.tsx. Nothing here ever
 * holds or logs a phrase, key or password.
 *
 * Per account, in account.settings (persisted with the other account settings):
 *   fileBackedUpAt   ms timestamp of the last encrypted backup FILE (the only full backup; see hasBackupFile)
 *   backedUpAt       ms timestamp of the last completed backup (unset = not backed up)
 *   backupMethod     'file' (encrypted master backup) | 'phrase' (written down + quiz)
 *   backupCheckedAt  last "Yes, I still have it" answer to the 30-day reminder
 */
import type { ChromeStorageService } from '../../services/ChromeStorage.service';

/** 'passkey' = the 12 words sealed with the user's passkey + recovery file (VITE_SEEDLESS, mobile/passkey). */
export type BackupMethod = 'file' | 'phrase' | 'imported' | 'passkey';
export type BackupSettings = {
  backedUpAt?: number;
  backupMethod?: BackupMethod;
  backupCheckedAt?: number;
  fileBackedUpAt?: number;
};

/** Why the Backup step is open. */
export type BackupReason = 'onboarding' | 'receive' | 'balance' | 'banner' | 'file';
/** How the user may leave it without completing a backup. */
export type BackupExit = 'none' | 'remind-later' | 'skip' | 'cancel' | 'close';

export const REMINDER_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

/**
 * The 12 words (written down, sealed with a passkey, or used to restore) bring back an account's KEYS. The wallet's
 * records (which coins and tokens it holds, history, settings) are only sure to come back from the encrypted backup
 * file, so words alone never count as a full backup (owner, 25 Dec 2026). isBackedUp still opens Receive.
 */
export const hasBackupFile = (s?: BackupSettings | null) =>
  !!s && ((s.fileBackedUpAt ?? 0) > 0 || (s.backupMethod === 'file' && isBackedUp(s)));

export const isBackedUp = (s?: BackupSettings | null) => typeof s?.backedUpAt === 'number' && s.backedUpAt > 0;

/**
 * Web app: the step is mandatory after create / restore ("Remind me later" only while the balance
 * is zero) and before Receive (leaving just cancels the receive). Native apps / extension: "Skip"
 * (with a warning), which carries on. A balance-triggered or banner-opened step can be closed.
 */
export const backupExit = (reason: BackupReason, web: boolean, balanceZero: boolean): BackupExit => {
  if (reason === 'balance' || reason === 'banner' || reason === 'file') return 'close';
  if (!web) return 'skip';
  if (reason === 'receive') return 'cancel';
  return balanceZero ? 'remind-later' : 'none';
};

/** Web app only: open the step once per session when money shows up on an un-backed-up wallet. */
export const shouldOpenForBalance = (web: boolean, backedUp: boolean, sats: number, alreadyThisSession: boolean) =>
  web && !backedUp && sats > 0 && !alreadyThisSession;

/** iPhone web app: "Still have your backup?" every 30 days after the backup (or the last "Yes"). */
export const reminderDue = (s: BackupSettings | null | undefined, now: number, days = REMINDER_DAYS) => {
  if (!isBackedUp(s)) return false;
  const last = Math.max(s!.backedUpAt!, s!.backupCheckedAt ?? 0);
  return now - last >= days * DAY;
};

/** `count` distinct 0-based word positions out of `words`, ascending. `rand` returns [0, 1). */
export const pickQuizPositions = (words: number, count = 3, rand: () => number = Math.random): number[] => {
  const n = Math.max(0, Math.min(count, words));
  const pool = Array.from({ length: words }, (_, i) => i);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, n).sort((a, b) => a - b);
};

/** Quiz answer check: trimmed, case-insensitive. */
export const quizCorrect = (words: string[], positions: number[], answers: string[]) =>
  positions.length > 0 &&
  positions.every((p, i) => (answers[i] ?? '').trim().toLowerCase() === (words[p] ?? '').toLowerCase());

export const backupFileName = (now = new Date()) => `bwallet-backup-${now.toISOString().slice(0, 10)}.zip`;

// ── account settings ──────────────────────────────────────────────────────────────────────────

const EVENT = 'bwallet-backup-change';
const fire = () => {
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};
export const onBackupChange = (cb: () => void) => {
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
};

export const currentBackupSettings = (cs: ChromeStorageService): BackupSettings & { id?: string } => {
  const { account } = cs.getCurrentAccountObject();
  const s = (account?.settings ?? {}) as BackupSettings;
  const id = account?.addresses?.identityAddress;
  // Restored from a phrase, key or backup file the user already holds: that counts as backed up (owner, 5 Oct 2026).
  const imported = !s.backedUpAt ? importedAt(id) : 0;
  return {
    id,
    backedUpAt: s.backedUpAt ?? (imported || undefined),
    backupMethod: s.backupMethod ?? (imported ? 'imported' : undefined),
    backupCheckedAt: s.backupCheckedAt,
    fileBackedUpAt: s.fileBackedUpAt ?? (importedFileAt(id) || undefined),
  };
};

/**
 * Patch the backup settings of specific accounts (by identity address), else the current one. Takes the ids
 * captured when the Backup step opened, so a switch (or the master backup's own account walk) in between can't
 * mark the wrong account.
 */
const saveSettings = async (
  cs: ChromeStorageService,
  patch: BackupSettings | ((had: BackupSettings) => BackupSettings),
  ids?: string[],
) => {
  const current = cs.getCurrentAccountObject().account;
  const targets = ids?.length ? ids : current ? [current.addresses.identityAddress] : [];
  const all = cs.getAllAccounts();
  const update: Record<string, unknown> = {};
  for (const id of targets) {
    const found = all.find((a) => (a.addresses?.identityAddress ?? (a as { address?: string }).address) === id);
    if (!found) continue;
    const { address: _drop, ...account } = found as typeof found & { address?: string };
    const next = typeof patch === 'function' ? patch((account.settings ?? {}) as BackupSettings) : patch;
    update[id] = { ...account, settings: { ...account.settings, ...next } };
  }
  if (!Object.keys(update).length) return;
  await cs.updateNested('accounts', update as Parameters<typeof cs.updateNested<'accounts'>>[1]);
  fire();
};

/** Which accounts a completed backup covers: the encrypted file holds every account; a phrase only its own. */
export const backupCovers = (method: BackupMethod, currentId: string, allIds: string[]) =>
  method === 'file' ? [...new Set([currentId, ...allIds].filter(Boolean))] : currentId ? [currentId] : [];

/** What a completed backup saves. Writing the words down later never forgets an earlier file, nor counts as one. */
export const backupPatch = (had: BackupSettings, method: BackupMethod, now: number): BackupSettings => {
  // 'imported' here is the "I already have a backup file" button.
  const file =
    method === 'file' || method === 'imported'
      ? now
      : hasBackupFile(had)
        ? (had.fileBackedUpAt ?? had.backedUpAt)
        : undefined;
  return { backedUpAt: now, backupMethod: method, backupCheckedAt: now, ...(file ? { fileBackedUpAt: file } : {}) };
};

export const markBackedUp = (cs: ChromeStorageService, method: BackupMethod, now = Date.now(), ids?: string[]) =>
  saveSettings(cs, (had) => backupPatch(had, method, now), ids);

export const markBackupChecked = (cs: ChromeStorageService, now = Date.now()) =>
  saveSettings(cs, { backupCheckedAt: now });

// ── "open after create / restore" flag and session flags (localStorage / sessionStorage) ─────

const PENDING = 'bwallet.backupPrompt.pending';
const BALANCE_SEEN = 'bwallet.backupPrompt.balanceShown';
const REMINDER_SEEN = 'bwallet.backupPrompt.reminderShown';

const safe = (kind: 'local' | 'session'): Storage | null => {
  try {
    return kind === 'local' ? localStorage : sessionStorage;
  } catch {
    return null;
  }
};

const IMPORTED = (id: string) => `bwallet.backup.imported.${id}`;
/** A restored account: the user already has its phrase, key or backup file. */
export const markImported = (id: string | undefined, now = Date.now()) => {
  if (id) safe('local')?.setItem(IMPORTED(id), String(now));
};
export const importedAt = (id: string | undefined): number =>
  id ? Number(safe('local')?.getItem(IMPORTED(id))) || 0 : 0;

const IMPORTED_FILE = (id: string) => `bwallet.backup.importedFile.${id}`;
/** Restored from the user's own backup file (not from words): they hold the file too. */
export const markImportedFile = (id: string | undefined, now = Date.now()) => {
  markImported(id, now);
  if (id) safe('local')?.setItem(IMPORTED_FILE(id), String(now));
};
const importedFileAt = (id: string | undefined): number =>
  id ? Number(safe('local')?.getItem(IMPORTED_FILE(id))) || 0 : 0;

const CREATED = (id: string) => `bwallet.created.${id}`;
/** A wallet created in this app (not restored): it has no legacy Yours assets to migrate. */
export const markCreatedHere = (id: string | undefined) => {
  if (id) safe('local')?.setItem(CREATED(id), '1');
};
export const createdHere = (id: string | undefined) => !!id && safe('local')?.getItem(CREATED(id)) === '1';

/** Set by the create flows (via markHandlePrompt) for the new account. */
export const markBackupPrompt = (id: string | undefined) => {
  if (!id) return;
  safe('local')?.setItem(PENDING, id);
  fire();
};
export const pendingBackupPrompt = (): string | null => safe('local')?.getItem(PENDING) ?? null;
export const clearBackupPrompt = () => {
  safe('local')?.removeItem(PENDING);
  fire();
};

export const balancePromptShown = () => safe('session')?.getItem(BALANCE_SEEN) === '1';
export const setBalancePromptShown = () => safe('session')?.setItem(BALANCE_SEEN, '1');
export const reminderShownThisSession = () => safe('session')?.getItem(REMINDER_SEEN) === '1';
export const setReminderShown = () => safe('session')?.setItem(REMINDER_SEEN, '1');

// ── "open the Backup step" requests (Receive gate, banner) ───────────────────────────────────

export type BackupRequest = { reason: BackupReason; onDone?: () => void };
let opener: ((r: BackupRequest) => void) | null = null;
/** BackupGate (Wallet tab) registers itself; returns the unregister function. */
export const registerBackupOpener = (fn: (r: BackupRequest) => void) => {
  opener = fn;
  return () => {
    if (opener === fn) opener = null;
  };
};
/**
 * Run `next` (e.g. show Receive) if this account is backed up; otherwise open the Backup step
 * first and run `next` only once it is completed (or skipped, where skipping is allowed).
 */
export const requestBackupThen = (cs: ChromeStorageService, next: () => void, reason: BackupReason = 'receive') => {
  if (isBackedUp(currentBackupSettings(cs)) || !opener) return next();
  opener({ reason, onDone: next });
};
