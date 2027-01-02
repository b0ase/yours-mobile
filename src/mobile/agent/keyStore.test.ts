/** Off the phones, a saved provider key is sealed with the wallet's unlock key. */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { ChromeStorageService } from '../../services/ChromeStorage.service';
import { keepGlobals } from '../../testing/stubGlobals';
import { deleteKey, loadKey, saveKey } from './keyStore';

const items = new Map<string, string>();
const store = new ChromeStorageService();
// Before the globals go back.
afterAll(() => store.clearPassKey());
keepGlobals('chrome', 'localStorage');
beforeEach(async () => {
  items.clear();
  (globalThis as { chrome?: unknown }).chrome = {
    storage: { session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined } },
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
  await store.setPassKey('a'.repeat(64));
});
const SLOT = 'secure:agent:key:anthropic';

test('saved sealed, read back, and not readable once locked or under another password', async () => {
  await saveKey('anthropic', ' sk-made-up ');
  expect(items.get(SLOT)).not.toContain('made-up');
  expect(await loadKey('anthropic')).toBe('sk-made-up');
  await store.setPassKey('b'.repeat(64));
  expect(await loadKey('anthropic')).toBeNull();
  await store.clearPassKey();
  expect(await loadKey('anthropic')).toBeNull();
  await expect(saveKey('anthropic', 'sk-2')).rejects.toThrow();
  await deleteKey('anthropic');
  expect(items.size).toBe(0);
});

test('one saved before that is sealed the first time it is read', async () => {
  items.set(SLOT, 'sk-old');
  expect(await loadKey('anthropic')).toBe('sk-old');
  expect(items.get(SLOT)).not.toContain('sk-old');
  expect(await loadKey('anthropic')).toBe('sk-old');
});
