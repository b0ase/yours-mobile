import { describe, expect, test } from 'bun:test';
import { SYNC_TITLE } from '../mobile/accountSync/status';
import {
  ACCOUNT_SYNC_ENTRY,
  BASE_SETTINGS,
  registerSettingsEntries,
  requestSettingsScreen,
  searchSettings,
  takeSettingsScreen,
} from './settingsSearch';

const top = (q: string) => searchSettings(q)[0]?.id;

describe('searchSettings', () => {
  test.each(['seed', 'words', 'recovery', 'phrase', 'mnemonic', 'Seed Phrase', '12 words', 'show my'])(
    '%s finds Show my 12 words first',
    (q) => expect(top(q)).toBe('show-words'),
  );
  test('backup and export find Wallet Backup', () => {
    expect(top('backup')).toBe('backup');
    expect(searchSettings('export').map((e) => e.id)).toContain('backup');
  });
  test('label prefix and case', () => {
    expect(top('TROUBLE')).toBe('troubleshooting');
    expect(top('usb')).toBe('usb');
    expect(top('fee')).toBe('fee');
  });
  test.each(['missing coins', 'missing coin', 'coins', 'lost coins', 'wrong balance', 'check my wallet'])(
    '%s finds the coin repair tools (14 Dec 2026)',
    (q) => expect(top(q)).toBe('missing-coins'),
  );
  test('every word must match', () => {
    expect(searchSettings('seed zebra')).toEqual([]);
    expect(searchSettings('   ')).toEqual([]);
  });
  test('registered rows (phone settings) are searchable: password finds Change password', () => {
    registerSettingsEntries([
      {
        id: 'feed-password',
        label: 'Change password',
        description: 'x',
        keywords: ['password', 'passphrase'],
        target: { kind: 'screen', screen: 'password' },
      },
    ]);
    expect(top('password')).toBe('feed-password');
    expect(top('passphrase')).toBe('feed-password');
    expect(BASE_SETTINGS.some((e) => e.id === 'feed-password')).toBe(false);
  });
  test('account syncing is found by its name and by plain words (24 Dec 2026)', () => {
    expect(ACCOUNT_SYNC_ENTRY.label).toBe(SYNC_TITLE);
    registerSettingsEntries([ACCOUNT_SYNC_ENTRY]);
    for (const q of [
      'keep',
      'keep my accounts',
      'syncing',
      'devices',
      'all my devices',
      'lost account',
      'missing account',
    ])
      expect(top(q)).toBe('account-sync');
    expect(searchSettings('sync').map((e) => e.id)).toContain('account-sync');
  });
  test('a screen request waits until taken, once', () => {
    requestSettingsScreen('password');
    expect(takeSettingsScreen()).toBe('password');
    expect(takeSettingsScreen()).toBeUndefined();
  });
});
