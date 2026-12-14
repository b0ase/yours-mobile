import { describe, expect, test } from 'bun:test';
import { activeStoreNote, formatBytes, remoteUsageText } from './storageStatusText';

describe('Settings › Storage wording (14 Dec 2026)', () => {
  test('a listed remote is never called "only in this browser"', () => {
    expect(activeStoreNote(true, ['wallet.1sat.app'])).toBe('Kept on this device and backed up to wallet.1sat.app');
    expect(activeStoreNote(true, [])).toBe('Data lives only in this browser. Add a remote to protect it.');
    expect(activeStoreNote(false, ['wallet.1sat.app'])).toBe('All devices with your keys connect here');
  });

  test('an unknown size says so instead of "0 B / 1.0 GB"', () => {
    expect(remoteUsageText(0, 1024 ** 3)).toBe('Size not reported');
    expect(remoteUsageText(undefined, undefined)).toBe('Size not reported');
    expect(remoteUsageText(12 * 1024 ** 2, 1024 ** 3)).toBe('12 MB / 1.0 GB');
    expect(formatBytes(0)).toBe('0 B');
  });
});
