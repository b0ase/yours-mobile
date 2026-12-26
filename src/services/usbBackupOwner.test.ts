/* eslint-disable @typescript-eslint/no-explicit-any */
/** One USB key used by two wallets: the second never writes over or erases the first one's backup. */
import { beforeEach, expect, test } from 'bun:test';
import { keepGlobals } from '../testing/stubGlobals';
import type { UsbSecurity } from './types/chromeStorage.types';
import { makeStickFile, writeStickFile } from './UsbKey.service';
import { isOtherWalletsBackup, OTHER_WALLET_BACKUP, syncStick, wipeUsbBackup } from './usbBackup';
import {
  combinePassKey,
  computeMasterCheck,
  deriveBackupKey,
  newMaster,
  newStickId,
  newStickSecret,
  wrapMaster,
} from '../utils/usbCrypto';

keepGlobals('chrome');

/** A drive in memory, with the parts of the File System Access API the backup uses. */
class Dir {
  kind = 'directory' as const;
  dirs = new Map<string, Dir>();
  files = new Map<string, Uint8Array>();
  async getDirectoryHandle(n: string, o?: { create?: boolean }) {
    if (!this.dirs.has(n)) {
      if (!o?.create) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
      this.dirs.set(n, new Dir());
    }
    return this.dirs.get(n)!;
  }
  async getFileHandle(n: string, o?: { create?: boolean }) {
    if (!this.files.has(n)) {
      if (!o?.create) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
      this.files.set(n, new Uint8Array());
    }
    return {
      getFile: async () => new File([this.files.get(n)! as BlobPart], n),
      createWritable: async () => ({
        write: async (b: ArrayBuffer | string) =>
          void this.files.set(n, typeof b === 'string' ? new TextEncoder().encode(b) : new Uint8Array(b.slice(0))),
        close: async () => undefined,
        abort: async () => undefined,
      }),
    };
  }
  async removeEntry(n: string) {
    this.dirs.delete(n);
    this.files.delete(n);
  }
  async *[Symbol.asyncIterator]() {
    yield* this.dirs;
  }
  dump(prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [n, b] of this.files) out[prefix + n] = Buffer.from(b).toString('hex');
    for (const [n, d] of this.dirs) Object.assign(out, d.dump(`${prefix}${n}/`));
    return out;
  }
}

const stickId = newStickId();
const secret = newStickSecret();
let drive: Dir;
const handle = () => drive as unknown as FileSystemDirectoryHandle;

type W = { salt: string; usb: UsbSecurity; key: CryptoKey; cs: any; name: string };
const wallet = async (name: string, salt: string, master = newMaster(), password = 'aa'.repeat(32)): Promise<W> => {
  const usb = {
    enabled: true,
    version: 1,
    kdfVersion: 1,
    masterCheck: await computeMasterCheck(master),
    sticks: [{ id: stickId, label: name, wrappedMaster: await wrapMaster(master, secret, stickId), addedAt: '' }],
  } as UsbSecurity;
  const accounts = { [name]: { name, pubKeys: { identityPubKey: `key-${name}` } } };
  const storage = { salt, storageIdentityKey: `store-${name}`, accounts, usbBackupStatus: {} };
  return {
    name,
    salt,
    usb,
    key: await deriveBackupKey(await combinePassKey(password, master), stickId),
    cs: { storage, getAndSetStorage: async () => storage, update: async () => undefined },
  };
};
const sync = (w: W) => syncStick(w.cs, w.usb, w.key, stickId, handle());

beforeEach(async () => {
  drive = new Dir();
  await writeStickFile(handle(), makeStickFile(stickId, secret));
  const served = new Set<string>();
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: (m: any, cb?: (r: unknown) => void) => {
        let r: unknown = { success: true, settingsData: btoa('settings') };
        if (m.action === 'USB_BACKUP_CHUNK') {
          const first = !served.has(m.identityKey);
          served.add(m.identityKey);
          r = { success: true, chunkData: btoa('rows'), counts: {}, hasData: first };
        }
        return cb ? cb(r) : Promise.resolve(r);
      },
    },
  };
});

test("a second wallet's sync stops before it writes, and turning its backup off erases nothing", async () => {
  const a = await wallet('A', 'salt-a');
  const b = await wallet('B', 'salt-b');
  expect((await sync(a)).errors).toEqual([]);
  const before = drive.dump();
  expect(Object.keys(before).some((f) => f.includes('chunk-'))).toBe(true);
  await expect(sync(b)).rejects.toThrow(OTHER_WALLET_BACKUP);
  expect(drive.dump()).toEqual(before);
  expect(await wipeUsbBackup(handle(), { ...b, stickId })).toBe('absent');
  expect(drive.dump()).toEqual(before);
  // The first wallet carries on, and can erase its own.
  expect((await sync(a)).errors).toEqual([]);
  expect(await wipeUsbBackup(handle(), { ...a, stickId })).toBe('removed');
});

test('the same wallet after a new recovery code, a new salt or a new password keeps its backup going', async () => {
  const master = newMaster();
  await sync(await wallet('A', 'salt-a', master));
  const rotated = await wallet('A', 'salt-a'); // new master
  expect((await sync(rotated)).errors).toEqual([]);
  drive.dirs.get('.yours')!.dirs.clear();
  await sync(await wallet('A', 'salt-a', master));
  const resalted = await wallet('A', 'salt-b', master, 'bb'.repeat(32));
  expect((await sync(resalted)).errors).toEqual([]);
});

test('an empty drive, or a first backup that stopped before any keys were written, is free to use', async () => {
  const b = await wallet('B', 'salt-b');
  expect(await isOtherWalletsBackup(handle(), { ...b, stickId })).toBe(false);
  const dir = await (await drive.getDirectoryHandle('.yours')).getDirectoryHandle('backup', { create: true });
  dir.files.set('restore.json', new TextEncoder().encode('{"salt":"salt-a"}'));
  expect(await isOtherWalletsBackup(handle(), { ...b, stickId })).toBe(false);
  dir.files.set('keys.enc', new Uint8Array([1]));
  expect(await isOtherWalletsBackup(handle(), { ...b, stickId })).toBe(true);
});
