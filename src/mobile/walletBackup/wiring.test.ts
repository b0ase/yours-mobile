/** Where the backup is plugged in, the words it shows, and that no site can use its keys. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { RESERVED_PROTOCOLS } from '../../services/reservedProtocolList';
import { isReservedProtocol, reservedProtocolRefusal } from '../../services/reservedProtocols';
import { searchSettings, WALLET_BACKUP_ENTRY } from '../../utils/settingsSearch';
import { WALLET_BACKUP_ENABLED, walletBackupAvailable } from './flag';
import { BACKUP_PROTOCOL, type BackupProblem } from './protocol';
import { emptyState } from './state';
import * as words from './status';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('no site or paired app can sign, derive or open with its protocol', () => {
  expect(RESERVED_PROTOCOLS).toContainEqual(BACKUP_PROTOCOL);
  expect(isReservedProtocol(BACKUP_PROTOCOL)).toBe(true);
  for (const method of [
    'getPublicKey',
    'createSignature',
    'encrypt',
    'decrypt',
    'createHmac',
    'revealSpecificKeyLinkage',
  ])
    for (const name of [BACKUP_PROTOCOL[1], ` ${BACKUP_PROTOCOL[1].toUpperCase()} `])
      expect(reservedProtocolRefusal(method, { protocolID: [2, name], keyID: 'seal 1', counterparty: 'self' })).toMatch(
        /reserved/,
      );
});

describe('off until a release turns it on', () => {
  test('this build has it off, and the row, the search entry and the background run all ask', () => {
    expect(WALLET_BACKUP_ENABLED).toBe(false);
    expect(walletBackupAvailable()).toBe(false);
    expect(read('./start.ts')).toContain('if (!walletBackupAvailable()) return;');
    expect(read('./WalletBackup.tsx')).toContain('if (!walletBackupAvailable()) return null;');
    expect(read('./WalletBackupNote.tsx')).toContain('walletBackupAvailable() ? <Note /> : null');
    expect(read('./ResumeGuard.tsx')).toContain('if (!walletBackupAvailable() || !store) return go();');
    expect(read('../../pages/Settings.tsx')).toContain('if (walletBackupAvailable()) registerSettingsEntries(');
    expect(searchSettings('backup').map((e) => e.id)).not.toContain('wallet-backup');
    expect(searchSettings('older backup', [WALLET_BACKUP_ENTRY]).length).toBe(1);
  });

  test('Delete account deletes the backup before anything else goes', () => {
    const del = read('../account/DeleteAccountScreen.tsx');
    expect(del.indexOf('await deleteBackupOf(')).toBeGreaterThan(0);
    expect(del.indexOf('await deleteBackupOf(')).toBeLessThan(del.indexOf('await deleteAccount(apiContext'));
  });
});

describe('the words', () => {
  const s = emptyState();
  test('say when it last worked and what is wrong now', () => {
    expect(words.statusLine(s, 0)).toBe('Not backed up yet.');
    expect(words.statusLine({ ...s, lastSavedAt: 1 }, 1 + 3 * 60_000)).toBe('Last backed up 3 minutes ago.');
    expect(words.statusLine({ ...s, lastSavedAt: 1, problem: 'offline' }, 1 + 86_400_000)).toBe(
      "Last backed up 1 day ago. Couldn't reach the server. It will try again.",
    );
    expect(words.statusLine({ ...s, on: false, offBecause: 'deleted' }, 0)).toBe('Off. The backup was deleted.');
    expect(words.statusLine(s, 0, true)).toBe(words.USB_LINE);
  });

  test('count what is in it, and say when it got much smaller', () => {
    expect(words.countLines({ contacts: 1, sent: 2, posts: 0, payments: 0, notes: 0, chats: 0, settings: 9 })).toEqual([
      '1 contact',
      '2 sent letters',
      '9 settings',
    ]);
    const shrunk = { good: 3, before: { contacts: 9, records: 20 }, after: { contacts: 2, records: 13 } };
    expect(words.shrunkText({ ...s, shrunk })).toContain('2 of 9 contacts');
    expect(words.shrunkText(s)).toBeNull();
  });

  test('a server that is not taking backups yet is never shown as something wrong', () => {
    for (const problem of ['later', 'full'] as const)
      expect(words.statusLine({ ...s, lastSavedAt: 1, problem }, 2)).toBe('Last backed up just now.');
    expect(words.problemText('later')).not.toMatch(/error|couldn't|server/i);
  });

  test('Home warns after three days without a good backup, and only then', () => {
    const day = 86_400_000;
    const now = 100 * day;
    const bad = { ...s, noticedAt: day, lastSavedAt: now - 4 * day, lastTriedAt: now, problem: 'offline' as const };
    expect(words.homeWarning(bad, now, false)).toBe('Last backup: 4 days ago.');
    expect(words.homeWarning({ ...bad, lastSavedAt: undefined }, now, false)).toMatch(/not backed up yet/);
    for (const fine of [
      { ...bad, lastSavedAt: now - 2 * day },
      { ...bad, problem: null },
      { ...bad, problem: 'later' as const },
      { ...bad, on: false },
      { ...bad, noticedAt: undefined },
      { ...bad, lastSavedAt: undefined, noticedAt: now - day },
      { ...bad, lastTriedAt: now - 2 * day }, // the app was closed: it hasn't tried yet
    ])
      expect(words.homeWarning(fine, now, false)).toBeNull();
    expect(words.homeWarning(bad, now, true)).toBeNull();
  });

  test('Home says it when the server says the backup was deleted, until they close it, and not when they did it here', () => {
    const gone = { ...s, on: false, offBecause: 'deleted' as const, deletedElsewhere: 'new' as const };
    expect(words.deletedWarning(gone)).toMatch(/Backup is off.*deleted/);
    for (const fine of [
      { ...gone, deletedElsewhere: 'told' as const },
      { ...gone, deletedElsewhere: null },
      { ...gone, on: true },
      s,
    ])
      expect(words.deletedWarning(fine)).toBeNull();
  });

  test('an old copy from the server: never told to turn the backup off and on', () => {
    expect(words.problemText('older')).not.toMatch(/off/);
  });

  test('Home says when payments moved to another device, once, and when one waits for an answer', () => {
    const sub = { payee: { name: 'Rent Co' } };
    const moved = { ...sub, movedTo: { name: 'an Android phone' } };
    expect(words.movedWarning([sub, moved])).toBe(
      'Rent Co: paid from an Android phone now, not from this device. If you no longer use that one, start it again here in Pots.',
    );
    expect(words.movedWarning([moved, moved])).toStartWith('2 subscriptions: ');
    expect(words.movedWarning([sub, { ...moved, movedTo: { name: 'x', seen: true } }])).toBeNull();
    expect(words.whichWarning([sub])).toBeNull();
    expect(words.whichWarning([{ ...sub, which: 'an Android phone' }])).toContain('Rent Co: waiting');
  });

  test('Resume asks only when it is running elsewhere, or nobody can say', () => {
    expect(words.resumeText({ state: 'no' })).toBeNull();
    expect(words.resumeText({ state: 'yes', device: 'an Android phone' })?.title).toContain('an Android phone');
    expect(words.resumeText({ state: 'unknown' })?.text).toContain('both will pay');
  });

  test('are the agreed ones, and never call it a full backup of the wallet', () => {
    expect(words.LOCKED_LINE).toBe(
      "Locked on your device before it leaves. Your main account's 12 words open it. We can't read it.",
    );
    const codes =
      'offline clock refused server full later busy locked usb owner-missing newer damaged older unreadable gone too-big storage';
    const all = [
      ...codes.split(' ').map((c) => words.problemText(c as BackupProblem)),
      ...Object.values(words).filter((w): w is string => typeof w === 'string'),
      WALLET_BACKUP_ENTRY.description,
    ].join('\n');
    expect(all + read('./WalletBackup.tsx')).not.toMatch(
      /full backup|whole wallet|entire wallet|everything in your wallet|wallet backup['".]/i,
    );
    expect(all).not.toContain('undefined');
  });
});
