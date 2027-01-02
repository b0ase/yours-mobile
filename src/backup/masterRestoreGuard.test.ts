import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { WalletBackupService } from './WalletBackupService';
import type { ChromeStorageService } from '../services/ChromeStorage.service';
import type { Account } from '../services/types/chromeStorage.types';
import { encrypt } from '../utils/crypto';

const OLD_KEY = 'a'.repeat(64);
const NEW_KEY = 'b'.repeat(64);

const account = async (name: string, key: string): Promise<Account> =>
  ({ name, encryptedKeys: await encrypt(JSON.stringify({ walletWif: name }), key) }) as unknown as Account;

/** A storage double that records writes; the restore must not reach any of them when it refuses. */
const fakeStorage = (accounts: Record<string, Account>) => {
  const writes: unknown[] = [];
  const service = {
    storage: { accounts },
    update: async (v: unknown) => void writes.push(['update', v]),
    setPassKey: async (v: unknown) => void writes.push(['setPassKey', v]),
  } as unknown as ChromeStorageService;
  return { service, writes };
};

const legacyArchive = (accounts: Record<string, Account>, selectedAccount: string) =>
  new TextEncoder().encode(JSON.stringify({ accounts, selectedAccount, accountNumber: 1, salt: 'ff'.repeat(16) }));

describe('master restore over a live wallet', () => {
  test('refuses when a resident account is not in the backup and would not open with the restored key', async () => {
    const live = { resident: await account('Agent', OLD_KEY) };
    const archive = { other: await account('Other', NEW_KEY) };
    const { service, writes } = fakeStorage(live);
    let prepared = false;
    await expect(
      WalletBackupService.restoreFromExtractedData(
        service,
        { chromeStorage: legacyArchive(archive, 'other'), isLegacy: true },
        NEW_KEY,
        () => {},
        async () => {
          prepared = true;
        },
      ),
    ).rejects.toThrow(/already has a wallet.*Agent/);
    expect(writes).toHaveLength(0);
    expect(prepared).toBe(false);
  });

  test('allows a restore onto a fresh install', async () => {
    await WalletBackupService.assertResidentAccountsSurvive({}, { x: await account('X', NEW_KEY) }, NEW_KEY);
    await WalletBackupService.assertResidentAccountsSurvive(undefined, { x: await account('X', NEW_KEY) }, NEW_KEY);
  });

  test('allows it when every resident account is in the backup (it is replaced, not stranded)', async () => {
    const live = { a: await account('A', OLD_KEY) };
    await WalletBackupService.assertResidentAccountsSurvive(live, { a: await account('A', NEW_KEY) }, NEW_KEY);
  });

  test('allows it when resident accounts still open with the restored key (same wallet, same password)', async () => {
    const live = { a: await account('A', NEW_KEY), extra: await account('Extra', NEW_KEY) };
    await WalletBackupService.assertResidentAccountsSurvive(live, { a: await account('A', NEW_KEY) }, NEW_KEY);
  });

  test('ignores keyless ghost entries', async () => {
    const live = { ghost: { name: 'ghost' } as unknown as Account };
    await WalletBackupService.assertResidentAccountsSurvive(live, {}, NEW_KEY);
  });

  test('a passing restore runs the pre-write step before writing', async () => {
    // A real account (b-Aware 897: every restored account must open and match the identity it is filed under).
    const id = PrivateKey.fromRandom();
    const identityAddress = id.toPublicKey().toAddress();
    const keys = {
      walletWif: PrivateKey.fromRandom().toWif(),
      ordWif: PrivateKey.fromRandom().toWif(),
      identityWif: id.toWif(),
    };
    const archive = {
      [identityAddress]: {
        name: 'Other',
        addresses: { identityAddress },
        encryptedKeys: await encrypt(JSON.stringify(keys), NEW_KEY),
      } as unknown as Account,
    };
    const { service, writes } = fakeStorage({});
    const order: string[] = [];
    await WalletBackupService.restoreFromExtractedData(
      service,
      { chromeStorage: legacyArchive(archive, identityAddress), isLegacy: true },
      NEW_KEY,
      () => {},
      async () => {
        order.push(`prepare@${writes.length}`);
      },
    );
    expect(order).toEqual(['prepare@0']);
    expect(writes.length).toBe(2);
  });

  /** An account the restore accepts, with its plain record. */
  const real = async (key: string, over: object = {}, inKeys: object = {}) => {
    const id = PrivateKey.fromRandom();
    const address = id.toPublicKey().toAddress();
    const keys = {
      walletWif: PrivateKey.fromRandom().toWif(),
      ordWif: PrivateKey.fromRandom().toWif(),
      identityWif: id.toWif(),
      ...inKeys,
    };
    const record = {
      name: 'Real',
      addresses: { identityAddress: address },
      encryptedKeys: await encrypt(JSON.stringify(keys), key),
      settings: {},
      ...over,
    } as unknown as Account;
    return { address, record };
  };
  const restore = (service: ChromeStorageService, accounts: Record<string, Account>, selected: string) =>
    WalletBackupService.restoreFromExtractedData(
      service,
      { chromeStorage: legacyArchive(accounts, selected), isLegacy: true },
      NEW_KEY,
      () => {},
    );

  test('an account the file only names is not in it: one on this device that would be locked out stops the restore', async () => {
    const live = { resident: await account('Agent', OLD_KEY) };
    const { address, record } = await real(NEW_KEY);
    const { service, writes } = fakeStorage(live);
    const named = { name: 'Agent' } as unknown as Account;
    await expect(restore(service, { [address]: record, resident: named }, address)).rejects.toThrow(/Agent/);
    expect(writes).toEqual([]);
  });

  test('a restore from the old backup format says to make a new one', async () => {
    const { address, record } = await real(NEW_KEY);
    const r = await restore(fakeStorage({}).service, { [address]: record }, address);
    expect(r.storageNote).toBe('That backup is in an old format. Make a new backup in Settings.');
  });

  test("a device with accounts keeps its own auto-lock; a new one takes the file's", async () => {
    const mine = await real(NEW_KEY, { settings: { lockTimeout: 5, lockTimeoutChosen: true } });
    const file = await real(NEW_KEY, { settings: { lockTimeout: 0, lockTimeoutChosen: true } });
    const lockOf = (writes: unknown[]) =>
      (writes[0] as [string, { accounts: Record<string, Account> }])[1].accounts[file.address].settings.lockTimeout;
    const here = fakeStorage({ [mine.address]: mine.record });
    await restore(here.service, { [file.address]: file.record }, file.address);
    expect(lockOf(here.writes)).toBe(5);
    const fresh = fakeStorage({});
    const longer = { ...file.record, settings: { lockTimeout: 30 } } as unknown as Account;
    await restore(fresh.service, { [file.address]: longer }, file.address);
    expect(lockOf(fresh.writes)).toBe(30);
  });

  test('keys that name another address than their own are refused', async () => {
    const other = PrivateKey.fromRandom().toPublicKey().toAddress();
    const { address, record } = await real(NEW_KEY, {}, { walletAddress: other });
    const { service, writes } = fakeStorage({});
    await expect(restore(service, { [address]: record }, address)).rejects.toThrow(/doesn't match its keys/);
    expect(writes).toEqual([]);
  });
});
