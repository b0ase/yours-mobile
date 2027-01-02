import { expect, test } from 'bun:test';

test('a group send says whose address nobody could check, for as long as it is open', async () => {
  const src = await Bun.file(new URL('./GroupSend.tsx', import.meta.url)).text();
  const add = src.slice(src.indexOf('const addPeople'), src.indexOf('return ('));
  expect(add).toContain("if (destinationCheck(r, 'token') === 'unverified') unchecked.push(c.name)");
  expect(add).toContain('setUnverified((prev) => [...new Set([...prev, ...unchecked])])');
  expect(src).toContain("Not verified: {unverified.join(', ')}. {NOT_VERIFIED_NOTE}");
});

test('the USB key’s recovery code is copied as a secret, and removing a key says what still opens the wallet', async () => {
  const read = (p: string) => Bun.file(new URL(p, import.meta.url)).text();
  const steps = await read('../../pages/usb/steps.tsx');
  expect(steps).toContain('await copySecret(code)');
  expect(steps).not.toContain('clipboard.writeText');
  expect(await read('../../pages/Settings.tsx')).toContain('use Lost a key? Rotate as well');
});
