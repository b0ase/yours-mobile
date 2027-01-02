/** Adding an account while the password changes in another window: nobody is locked out. */
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { Device, makeWorld } from '../mobile/accountSync/testDevices';
import { keepGlobals } from '../testing/stubGlobals';
import { getKeys } from '../utils/keys';
import { ChromeStorageService } from './ChromeStorage.service';
import { KeysService } from './Keys.service';

setDefaultTimeout(60_000);
const d = new Device('d', makeWorld());
afterAll(() => d.store.clearPassKey());
keepGlobals('chrome', 'localStorage');

test('one sealed for the password just replaced is not written, and every account still opens', async () => {
  await d.use();
  const first = await d.create('First');
  const added = getKeys();
  const other = new ChromeStorageService();
  await other.getAndSetStorage();
  const keys = new KeysService(d.store);
  // The password is checked here, then changes in the other window before the new account is written.
  const check = (keys as unknown as { getPassKeyAndSalt: (...a: unknown[]) => Promise<unknown> }).getPassKeyAndSalt;
  Object.assign(keys, {
    getPassKeyAndSalt: async (...a: unknown[]) => {
      const r = await check(...a);
      await other.changePassword('another password', { currentPassword: d.password });
      return r;
    },
  });
  const wifs = { payPk: added.walletWif, ordPk: added.ordWif, identityPk: added.identityWif };
  await expect(keys.generateKeysFromWifAndStoreEncrypted(d.password, wifs, false)).rejects.toThrow(/password changed/);
  expect(d.ids).toEqual([first.identityAddress]);
  await d.use();
  expect(await d.store.verifyPassword('another password')).toBe(true);
  expect(await d.stored(first.identityAddress)).toEqual(first);
});
