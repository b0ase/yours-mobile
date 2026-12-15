/**
 * b-Aware 897: a restore opens every account in the backup with the password, not only the selected one, and takes
 * each account's addresses and public keys from its own keys, never from the plain text next to them in the file.
 */
import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { WalletBackupService } from './WalletBackupService';
import type { ChromeStorageService } from '../services/ChromeStorage.service';
import type { Account } from '../services/types/chromeStorage.types';
import { encrypt } from '../utils/crypto';

const KEY = 'c'.repeat(64);
const OTHER_KEY = 'd'.repeat(64);

const realAccount = async (name: string, key = KEY) => {
  const id = PrivateKey.fromRandom();
  const wallet = PrivateKey.fromRandom();
  const ord = PrivateKey.fromRandom();
  const identityAddress = id.toPublicKey().toAddress();
  const keys = { walletWif: wallet.toWif(), ordWif: ord.toWif(), identityWif: id.toWif() };
  const account = {
    name,
    addresses: {
      identityAddress,
      bsvAddress: wallet.toPublicKey().toAddress(),
      ordAddress: ord.toPublicKey().toAddress(),
    },
    pubKeys: {
      identityPubKey: id.toPublicKey().toString(),
      bsvPubKey: wallet.toPublicKey().toString(),
      ordPubKey: ord.toPublicKey().toString(),
    },
    encryptedKeys: await encrypt(JSON.stringify(keys), key),
  } as unknown as Account;
  return { id: identityAddress, account, wallet, ord };
};

const fakeStorage = () => {
  const writes: [string, unknown][] = [];
  const service = {
    storage: { accounts: {} },
    update: async (v: unknown) => void writes.push(['update', v]),
    setPassKey: async (v: unknown) => void writes.push(['setPassKey', v]),
  } as unknown as ChromeStorageService;
  return { service, writes };
};

const archive = (accounts: Record<string, Account>, selectedAccount: string) =>
  new TextEncoder().encode(JSON.stringify({ accounts, selectedAccount, accountNumber: 1, salt: 'ff'.repeat(16) }));

const restore = (service: ChromeStorageService, accounts: Record<string, Account>, selected: string) =>
  WalletBackupService.restoreFromExtractedData(
    service,
    { chromeStorage: archive(accounts, selected), isLegacy: true },
    KEY,
    () => {},
  );

describe('restore authenticates every account (b-Aware 897)', () => {
  test('an edited receive address in a second account is replaced by the one its keys give', async () => {
    const main = await realAccount('Main');
    const second = await realAccount('Second');
    const forged = PrivateKey.fromRandom().toPublicKey().toAddress();
    const edited = {
      ...second.account,
      addresses: { ...second.account.addresses, bsvAddress: forged, ordAddress: forged },
      pubKeys: { ...second.account.pubKeys, bsvPubKey: PrivateKey.fromRandom().toPublicKey().toString() },
    } as Account;
    const { service, writes } = fakeStorage();
    await restore(service, { [main.id]: main.account, [second.id]: edited }, main.id);
    const written = (writes.find(([k]) => k === 'update')![1] as { accounts: Record<string, Account> }).accounts;
    expect(written[second.id].addresses.bsvAddress).toBe(second.wallet.toPublicKey().toAddress());
    expect(written[second.id].addresses.ordAddress).toBe(second.ord.toPublicKey().toAddress());
    expect(written[second.id].pubKeys.bsvPubKey).toBe(second.wallet.toPublicKey().toString());
    expect(written[main.id].addresses).toEqual(main.account.addresses);
  });

  test('a second account that does not open with the password stops the restore before any write', async () => {
    const main = await realAccount('Main');
    const planted = await realAccount('Planted', OTHER_KEY);
    const { service, writes } = fakeStorage();
    await expect(restore(service, { [main.id]: main.account, [planted.id]: planted.account }, main.id)).rejects.toThrow(
      /"Planted" doesn't open with this password/,
    );
    expect(writes).toHaveLength(0);
  });

  test('an account filed under an identity its keys do not have stops the restore', async () => {
    const main = await realAccount('Main');
    const second = await realAccount('Second');
    const stranger = PrivateKey.fromRandom().toPublicKey().toAddress();
    const moved = {
      ...second.account,
      addresses: { ...second.account.addresses, identityAddress: stranger },
    } as Account;
    const { service, writes } = fakeStorage();
    await expect(restore(service, { [main.id]: main.account, [stranger]: moved }, main.id)).rejects.toThrow(
      /doesn't match its keys/,
    );
    expect(writes).toHaveLength(0);
  });

  test('keyless ghost entries are dropped, not restored', async () => {
    const main = await realAccount('Main');
    const ghost = { name: 'ghost' } as unknown as Account;
    const out = await WalletBackupService.authenticateAccounts({ [main.id]: main.account, ghost }, KEY);
    expect(Object.keys(out)).toEqual([main.id]);
  });
});
