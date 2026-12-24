/** Runs account syncing while the wallet is unlocked: once at start, then whenever the app comes back to the front. */
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { accountSyncAvailable, autoSync } from './engine';

let store: ChromeStorageService | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let resume: { remove: () => Promise<void> } | null = null;

const soon = (ms: number) => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => store && void autoSync({ store }), ms);
};
const onVisible = () => {
  if (document.visibilityState === 'visible' && store) soon(1_500);
};

export const startAccountSync = (next: ChromeStorageService) => {
  if (!accountSyncAvailable()) return;
  const first = !store;
  store = next;
  if (!first) return;
  document.addEventListener('visibilitychange', onVisible);
  if (Capacitor.isNativePlatform())
    void App.addListener('resume', () => store && soon(1_500))
      .then((h) => (resume = h))
      .catch(() => undefined);
  // After the wallet has opened: unlock never waits for this.
  soon(4_000);
};

export const stopAccountSync = () => {
  if (!store) return;
  store = null;
  if (timer) clearTimeout(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
  void resume?.remove();
  resume = null;
};
