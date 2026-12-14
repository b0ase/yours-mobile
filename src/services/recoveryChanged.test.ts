import { describe, expect, test } from 'bun:test';
import { recoveryChangedCoins } from './recoveryChanged';

describe('item 26: a recovery that changed coins refreshes the balance', () => {
  test('restored or released: yes', () => {
    expect(recoveryChangedCoins('txid', { result: 'restored', restoredSats: 104_358 })).toBe(true);
    expect(recoveryChangedCoins('resync', { checked: 9, released: 2 })).toBe(true);
    expect(recoveryChangedCoins('seed', { restored: 1, restoredSats: 5 })).toBe(true);
    expect(recoveryChangedCoins('restore-missing', { restored: [{ txid: 'a', sats: 1 }], notRestored: [] })).toBe(true);
    expect(recoveryChangedCoins('mined', { failed: 1, mined: ['a'], restored: ['a'] })).toBe(true);
    expect(recoveryChangedCoins('repair', { txidFilled: 0, setAside: 0, aborted: 1, skipped: 0 })).toBe(true);
  });
  test('nothing changed: no', () => {
    expect(recoveryChangedCoins('txid', { result: 'already', restoredSats: 0 })).toBe(false);
    expect(recoveryChangedCoins('txid', { result: 'not-ours' })).toBe(false);
    expect(recoveryChangedCoins('resync', { checked: 9, released: 0 })).toBe(false);
    expect(recoveryChangedCoins('seed', { restored: 0, restoredSats: 0 })).toBe(false);
    expect(recoveryChangedCoins('restore-missing', { restored: [], notRestored: [{ txid: 'a' }] })).toBe(false);
    expect(recoveryChangedCoins('mined', { failed: 0, mined: [], restored: [] })).toBe(false);
    expect(recoveryChangedCoins('repair', { txidFilled: 0, setAside: 0, aborted: 0, skipped: 3 })).toBe(false);
    expect(recoveryChangedCoins('txid', null)).toBe(false);
  });
});
