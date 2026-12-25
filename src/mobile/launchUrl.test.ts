import { beforeEach, expect, test } from 'bun:test';
import { launchUrlOnce, markLaunchUrlDone } from './launchUrl';

const appWith = (url?: string) => ({ getLaunchUrl: async () => (url ? { url } : undefined) }) as never;
const QR = 'https://www.bwallet.space/pair?v=1&c=old';

beforeEach(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) },
  });
});

test('a launch link survives a plain reload (it may still be waiting for the unlock)', async () => {
  expect(await launchUrlOnce(appWith(QR))).toBe(QR);
  expect(await launchUrlOnce(appWith(QR))).toBe(QR);
});
test('after an account switch the old website QR is not opened again; a newer link is', async () => {
  await markLaunchUrlDone(appWith(QR));
  expect(await launchUrlOnce(appWith(QR))).toBeUndefined();
  expect(await launchUrlOnce(appWith(`${QR}2`))).toBe(`${QR}2`);
});
test('no launch link: nothing to do', async () => {
  await markLaunchUrlDone(appWith());
  expect(await launchUrlOnce(appWith())).toBeUndefined();
});
