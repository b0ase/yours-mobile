/* eslint-disable @typescript-eslint/no-explicit-any */
/** One USB key used by two wallets: the second never writes over or erases the first one's backup. */
import { beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { keepGlobals } from '../testing/stubGlobals';
import type { UsbSecurity } from './types/chromeStorage.types';
import { makeStickFile, writeStickFile } from './UsbKey.service';
import {
  backupLeft,
  backupLeftText,
  isOtherWalletsBackup,
  OTHER_WALLET_BACKUP,
  syncStick,
  wipePendingUsbBackups,
  wipeUsbBackup,
} from './usbBackup';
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

type W = { salt: string; usb: UsbSecurity; key: CryptoKey; passKey: string; cs: any; name: string };
/** Each wallet's own master, and the new one the first gets with a new recovery code. */
const masters: Record<string, string> = { A: newMaster(), B: newMaster() };
const newCode = newMaster();
/** A wallet's backup key, worked out once: the stretching is slow on purpose, and nothing here changes a key. */
const keys = new Map<string, CryptoKey>();
const keyFor = async (passKey: string) => {
  const key = keys.get(passKey) ?? (await deriveBackupKey(passKey, stickId));
  keys.set(passKey, key);
  return key;
};
const wallet = async (name: string, salt: string, master = masters[name], password = 'aa'.repeat(32)): Promise<W> => {
  const usb = {
    enabled: true,
    version: 1,
    kdfVersion: 1,
    masterCheck: await computeMasterCheck(master),
    sticks: [{ id: stickId, label: name, wrappedMaster: await wrapMaster(master, secret, stickId), addedAt: '' }],
  } as UsbSecurity;
  const accounts = { [name]: { name, pubKeys: { identityPubKey: `key-${name}` } } };
  const passKey = await combinePassKey(password, master);
  const storage = { salt, storageIdentityKey: `store-${name}`, accounts, usbBackupStatus: {} };
  return {
    name,
    salt,
    usb,
    passKey,
    key: await keyFor(passKey),
    cs: {
      storage,
      getAndSetStorage: async () => storage,
      update: async () => undefined,
      getPassKey: async () => passKey,
      getUsbSecurity: () => usb,
      updateUsbSecurity: async (f: (u: UsbSecurity) => UsbSecurity) => void Object.assign(usb, f(usb)),
    },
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

// Every key the tests use, worked out as the file loads: inside a test it was nearly all of the test's time.
await wallet('A', 'salt-a');
await wallet('B', 'salt-b');
await wallet('A', 'salt-a', newCode);
await wallet('A', 'salt-b', masters.A, 'bb'.repeat(32));

test("a second wallet's sync stops before it writes, and turning its backup off erases nothing", async () => {
  const [a, b] = [await wallet('A', 'salt-a'), await wallet('B', 'salt-b')];
  expect((await sync(a)).errors).toEqual([]);
  const before = drive.dump();
  expect(Object.keys(before).some((f) => f.includes('chunk-'))).toBe(true);
  await expect(sync(b)).rejects.toThrow(OTHER_WALLET_BACKUP);
  expect(drive.dump()).toEqual(before);
  expect(await wipeUsbBackup(handle(), { ...b, stickId })).toBe('not-ours');
  expect(drive.dump()).toEqual(before);
  // The first wallet carries on, and can erase its own.
  expect((await sync(a)).errors).toEqual([]);
  expect(await wipeUsbBackup(handle(), { ...a, stickId })).toBe('removed');
});

test('the same wallet after a new recovery code, a new salt or a new password keeps its backup going', async () => {
  await sync(await wallet('A', 'salt-a'));
  const rotated = await wallet('A', 'salt-a', newCode);
  expect((await sync(rotated)).errors).toEqual([]);
  drive.dirs.get('.yours')!.dirs.clear();
  await sync(await wallet('A', 'salt-a'));
  const resalted = await wallet('A', 'salt-b', masters.A, 'bb'.repeat(32));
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

const wipeAt = '2026-12-26T10:00:00.000Z';
const wipePending = (w: W) => {
  w.usb.backup = { enabled: false, wipeAt };
  return wipePendingUsbBackups(w.cs, {
    listPresentSticks: async () => ({ present: [stickId], needPermission: [] }),
    getHandle: async () => handle(),
  });
};

test("a backup that isn't this wallet's is never recorded as erased, and the user is told", async () => {
  await sync(await wallet('A', 'salt-a'));
  const before = drive.dump();
  const b = await wallet('B', 'salt-b');
  expect(await wipePending(b)).toBe(1);
  expect(drive.dump()).toEqual(before);
  expect(b.usb.sticks[0].backupWipedAt).toBeUndefined();
  expect(backupLeftText(1)).toContain('was not erased');
  expect(backupLeftText(0)).toBe('');
  expect((['removed', 'absent', 'not-ours', 'failed'] as const).filter(backupLeft)).toEqual(['not-ours', 'failed']);
});

test("this wallet's own backup is erased and recorded, even when its plain file is damaged or doesn't match", async () => {
  for (const restore of [null, 'not json', '{"salt":"other","sticks":[]}']) {
    drive.dirs.get('.yours')!.dirs.clear();
    const a = await wallet('A', 'salt-a');
    await sync({ ...a, name: 'A' });
    const files = drive.dirs.get('.yours')!.dirs.get('backup')!.files;
    if (restore !== null) files.set('restore.json', new TextEncoder().encode(restore));
    // Without the wallet's key there is nothing left to show it by.
    if (restore !== null) expect(await wipeUsbBackup(handle(), { salt: a.salt, usb: a.usb, stickId })).toBe('not-ours');
    expect(await wipePending(a)).toBe(0);
    expect(drive.dirs.get('.yours')!.dirs.has('backup')).toBe(false);
    expect(a.usb.sticks[0].backupWipedAt).toBeString();
  }
});

test('a drive that can not be read is not taken for an empty one', async () => {
  const a = await wallet('A', 'salt-a');
  await sync(a);
  const dir = drive.dirs.get('.yours')!.dirs.get('backup')!;
  dir.getFileHandle = async () => {
    throw Object.assign(new Error('io'), { name: 'NotReadableError' });
  };
  const b = await wallet('B', 'salt-b');
  expect(await isOtherWalletsBackup(handle(), { ...b, stickId })).toBe(true);
});

test("a backup folder that can't be opened is not taken for a missing one: nothing is erased or written", async () => {
  await sync(await wallet('A', 'salt-a'));
  const before = drive.dump();
  const yours = drive.dirs.get('.yours')!;
  const open = yours.getDirectoryHandle.bind(yours);
  let fail = 1; // the first look fails, the next would work
  yours.getDirectoryHandle = async (n, o) => {
    if (n === 'backup' && fail-- > 0) throw Object.assign(new Error('io'), { name: 'NotReadableError' });
    return open(n, o);
  };
  const b = await wallet('B', 'salt-b');
  expect(await wipeUsbBackup(handle(), { ...b, stickId })).toBe('failed');
  expect(drive.dump()).toEqual(before);
  fail = 1;
  await expect(sync(b)).rejects.toThrow('io');
  expect(drive.dump()).toEqual(before);
});

test('a key pulled out while its backup is being erased is not recorded as erased', async () => {
  const a = await wallet('A', 'salt-a');
  await sync(a);
  drive.dirs.get('.yours')!.removeEntry = async () => {
    drive.dirs.clear(); // gone: every look now says "not found"
    throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
  };
  expect(await wipePending(a)).toBe(1);
  expect(a.usb.sticks[0].backupWipedAt).toBeUndefined();
});

test('a key with no backup on it is recorded as done', async () => {
  const a = await wallet('A', 'salt-a');
  expect(await wipePending(a)).toBe(0);
  expect(a.usb.sticks[0].backupWipedAt).toBeString();
});

test('turning the key off, rotating it and removing one all prove ownership with the key and report what is left', () => {
  const src = (f: string) => readFileSync(new URL(`../pages/${f}`, import.meta.url), 'utf8');
  for (const f of ['usb/DisableFlow.tsx', 'usb/RotateFlow.tsx', 'Settings.tsx']) {
    const calls = src(f).match(/wipeUsbBackup\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toContain('passKey');
    expect(src(f)).toContain('backupLeftText(');
  }
});
