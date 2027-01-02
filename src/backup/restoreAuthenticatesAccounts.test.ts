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

describe("a backup's storage server is kept only when it is ours (owner, 16 Dec 2026)", () => {
  const OURS = 'https://storage.bwalletx.com';
  const DEFAULT = 'https://wallet.1sat.app';
  const withStorage = (a: Account, storageConfig: unknown) => ({ ...a, storageConfig }) as Account;
  const restoreNoting = async (accounts: Record<string, Account>, selected: string) => {
    const { service, writes } = fakeStorage();
    const notes: string[] = [];
    const result = await WalletBackupService.restoreFromExtractedData(
      service,
      { chromeStorage: archive(accounts, selected), isLegacy: true },
      KEY,
      (e) => void notes.push(e.message),
    );
    const written = (writes.find(([k]) => k === 'update')![1] as { accounts: Record<string, Account> }).accounts;
    return { written, done: notes[notes.length - 1], result };
  };

  test("a stranger's server is replaced with the default, and the restore names it", async () => {
    const main = await realAccount('Main');
    const edited = withStorage(main.account, {
      activeRemote: 'https://evil.example/storage',
      remotes: ['https://evil.example/storage', OURS],
    });
    const { written, done } = await restoreNoting({ [main.id]: edited }, main.id);
    expect(written[main.id].storageConfig).toEqual({ activeRemote: DEFAULT, remotes: [DEFAULT, OURS] });
    expect(done).toContain('the storage server evil.example');
    expect(done).toContain("isn't one of ours");
  });

  test('a stranger only in the backup list is dropped; our active server stays', async () => {
    const main = await realAccount('Main');
    const edited = withStorage(main.account, { activeRemote: OURS, remotes: [OURS, 'https://other.example'] });
    const { written, done } = await restoreNoting({ [main.id]: edited }, main.id);
    expect(written[main.id].storageConfig).toEqual({ activeRemote: OURS, remotes: [DEFAULT, OURS] });
    expect(done).toContain('other.example');
  });

  test('ours or the default is restored unchanged, with no note', async () => {
    const main = await realAccount('Main');
    const second = await realAccount('Second');
    const a = withStorage(main.account, { activeRemote: DEFAULT, remotes: [DEFAULT] });
    const b = withStorage(second.account, { activeRemote: OURS, remotes: [OURS] });
    const { written, done } = await restoreNoting({ [main.id]: a, [second.id]: b }, main.id);
    expect(written[main.id].storageConfig).toEqual({ activeRemote: DEFAULT, remotes: [DEFAULT] });
    expect(written[second.id].storageConfig).toEqual({ activeRemote: OURS, remotes: [OURS] });
    expect(done).not.toContain('storage server');
  });

  test('a look-alike of our host is not ours', () => {
    const out = WalletBackupService.ourStorageOnly({
      x: { storageConfig: { activeRemote: 'https://storage.bwalletx.com.evil.example' } } as unknown as Account,
      y: { storageConfig: { activeRemote: 'http://wallet.1sat.app' } } as unknown as Account,
    });
    expect(out.accounts.x.storageConfig?.activeRemote).toBe(DEFAULT);
    expect(out.accounts.y.storageConfig?.activeRemote).toBe(DEFAULT);
    expect(out.replaced.sort()).toEqual(['storage.bwalletx.com.evil.example', 'wallet.1sat.app']);
  });

  test('our own host over plain http is not ours (review of #704)', () => {
    const out = WalletBackupService.ourStorageOnly({
      x: {
        storageConfig: { activeRemote: 'http://storage.bwalletx.com', remotes: ['http://storage.bwalletx.com'] },
      } as unknown as Account,
    });
    expect(out.accounts.x.storageConfig).toEqual({ activeRemote: DEFAULT, remotes: [DEFAULT] });
    expect(out.replaced).toEqual(['storage.bwalletx.com']);
  });

  test('only activeRemote and remotes survive, even when every server is ours (review of #704)', () => {
    const out = WalletBackupService.ourStorageOnly({
      x: {
        storageConfig: { activeRemote: OURS, remotes: [OURS], serverKeys: { [OURS]: '02aa' }, extra: 1 },
      } as unknown as Account,
    });
    expect(out.accounts.x.storageConfig).toEqual({ activeRemote: OURS, remotes: [OURS] });
    expect(out.replaced).toEqual([]);
  });

  test('entries that are not addresses are dropped and named plainly (review of #704)', () => {
    const out = WalletBackupService.ourStorageOnly({
      x: { storageConfig: { activeRemote: OURS, remotes: [OURS, { url: 'x' }, 7] } } as unknown as Account,
      y: { storageConfig: { activeRemote: OURS, remotes: 'https://evil.example' } } as unknown as Account,
    });
    expect(out.accounts.x.storageConfig).toEqual({ activeRemote: OURS, remotes: [DEFAULT, OURS] });
    expect(out.accounts.y.storageConfig).toEqual({ activeRemote: OURS, remotes: [DEFAULT] });
    expect(out.replaced).toEqual(['an unreadable entry']);
    expect(WalletBackupService.storageNote(out.replaced)).not.toContain('[object');
  });

  test('the restore answers with the note, so the screen can show it (review of #704)', async () => {
    const main = await realAccount('Main');
    const edited = withStorage(main.account, { activeRemote: 'https://evil.example/storage' });
    const { result } = await restoreNoting({ [main.id]: edited }, main.id);
    expect(result.storageNote).toContain('evil.example');

    const clean = await realAccount('Clean');
    const { result: plain } = await restoreNoting(
      { [clean.id]: withStorage(clean.account, { activeRemote: OURS }) },
      clean.id,
    );
    expect(plain.storageNote).toBe(WalletBackupService.OLD_BACKUP_NOTE); // only that the format is old
  });
});

describe('a restore says what is missing', () => {
  const svc = WalletBackupService as unknown as Record<string, unknown>;
  type Parked = { chunkCount: number; onlyCopy?: boolean; manifest: { chunkCount: number }; chunks: object };
  const restoreV2 = async (have: number[], storageConfig?: unknown) => {
    const main = await realAccount('Main');
    const account = { ...main.account, ...(storageConfig ? { storageConfig } : {}) } as Account;
    const identityKey = account.pubKeys.identityPubKey;
    const parked: Record<string, Parked> = {};
    const store = svc.storeAccountPendingRestore;
    svc.storeAccountPendingRestore = async (k: string, v: Parked) => void (parked[k] = v);
    const said: string[] = [];
    try {
      const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
      const r = await WalletBackupService.restoreFromExtractedData(
        fakeStorage().service,
        {
          chromeStorage: archive({ [main.id]: account }, main.id),
          manifest: json({
            version: 2,
            createdAt: '2026-12-01T00:00:00.000Z',
            chain: 'main',
            accounts: [{ identityAddress: main.id, identityKey, chunkCount: 4, name: 'Main' }],
          }),
          settings: json({}),
          chunks: Object.fromEntries(
            have.map((i) => [`${main.id}/chunk-000${i}.bin`, new Uint8Array(new ArrayBuffer(1))]),
          ),
          isLegacy: false,
        },
        KEY,
        (e) => said.push(e.message),
      );
      return {
        note: (r as { storageNote?: string }).storageNote ?? '',
        last: said.at(-1)!,
        parked: parked[identityKey],
      };
    } finally {
      svc.storeAccountPendingRestore = store;
    }
  };

  test('every piece there: complete, all of it parked', async () => {
    const r = await restoreV2([0, 1, 2, 3]);
    expect(r.last).toStartWith('Restore complete!');
    expect(r.note).toBe('');
    expect(r.parked.chunkCount).toBe(4);
    expect(r.parked.onlyCopy).toBeUndefined();
  });

  test('a piece missing: never "complete", the pieces before it are used, and the note says so', async () => {
    const r = await restoreV2([0, 1, 3]);
    expect(r.last).not.toContain('complete');
    expect(r.last).toStartWith('Keys restored.');
    expect(r.note).toContain("2 of its 4 pieces can't be used");
    expect(r.parked.manifest.chunkCount).toBe(2);
    expect(Object.keys(r.parked.chunks)).toEqual(['chunk-0000.bin', 'chunk-0001.bin']);
  });

  test("the account's storage server was replaced: its records are marked as the only copy", async () => {
    const r = await restoreV2([0, 1, 2, 3], { activeRemote: 'https://else.example', remotes: [] });
    expect(r.parked.onlyCopy).toBe(true);
  });
});
