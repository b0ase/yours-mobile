/**
 * The master backup reads each account through its own copy of the storage service (viewAs) and never saves the
 * selection, so an app that restarts mid-backup opens on the account the user had open (owner, 25 Dec 2026).
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHROME_STORAGE_OBJECT_VERSION } from '../utils/constants';
import { ChromeStorageService } from './ChromeStorage.service';

test('viewAs reads another account as selected and leaves the stored selection alone, even after a write', async () => {
  const g = globalThis as { chrome?: unknown };
  const before = g.chrome;
  const acct = (id: string) => ({ name: id, addresses: { identityAddress: id } });
  const store: Record<string, unknown> = {
    version: CHROME_STORAGE_OBJECT_VERSION,
    deviceId: 'd',
    selectedAccount: 'mine',
    accounts: { mine: acct('mine'), other: acct('other') },
  };
  g.chrome = {
    runtime: {},
    storage: {
      local: {
        get: (_k: unknown, cb: (r: unknown) => void) => cb(structuredClone(store)),
        set: (o: object, cb: () => void) => (Object.assign(store, o), cb()),
      },
      session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
    },
  };
  try {
    const view = new ChromeStorageService('other');
    await view.getAndSetStorage();
    expect(view.getCurrentAccountObject().account?.name).toBe('other');
    await view.update({ storageIdentityKey: 'k' } as never);
    expect(view.getCurrentAccountObject().account?.name).toBe('other');
    expect(store.selectedAccount).toBe('mine');
    const normal = new ChromeStorageService();
    await normal.getAndSetStorage();
    expect(normal.getCurrentAccountObject().account?.name).toBe('mine');
  } finally {
    g.chrome = before;
  }
});

test('the backup never saves a selected account', () => {
  const src = readFileSync(join(import.meta.dir, '../background.ts'), 'utf8');
  const fn = src.slice(
    src.indexOf('const processMasterBackup'),
    src.indexOf("type: 'MASTER_BACKUP',\n        success: true"),
  );
  expect(fn).toContain('new ChromeStorageService(acct.identityAddress)');
  expect(fn).not.toMatch(/update\(\{\s*selectedAccount/);
});
