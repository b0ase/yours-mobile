/** Runs the automatic backup while the wallet is unlocked. Nothing here does anything in a build that has it off. */
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { setAddressBook } from './addressBook';
import { bookLink } from './bookLink';
import { backUpNow, look, readState } from './engine';
import { walletBackupAvailable } from './flag';
import { LOOK_EVERY_MS, makeRunner, type Runner } from './runner';

let stop: (() => void) | null = null;

export const startWalletBackup = (store: ChromeStorageService) => {
  if (!walletBackupAvailable()) return;
  stopWalletBackup();
  setAddressBook(bookLink);
  const runner: Runner = makeRunner({
    now: Date.now,
    run: () => backUpNow({ store }).catch(() => ({ on: true })), // kept as `problem` for the status line
    look: () => look({ store }),
    last: async () => {
      const s = await readState(store);
      return { on: s.on && !!s.noticedAt, triedAt: s.lastTriedAt, problem: s.problem };
    },
  });
  const onVisible = () => void (document.visibilityState === 'visible' ? runner.opened() : runner.putAway());
  document.addEventListener('visibilitychange', onVisible);
  // After the wallet has opened: unlock never waits for this.
  const first = setTimeout(() => void runner.opened(), 6_000);
  const looks = setInterval(() => void runner.tick(), LOOK_EVERY_MS);
  const unlisten = bookLink.onChange(() => runner.changed());
  let ended = false;
  const native: { remove: () => Promise<void> }[] = [];
  if (Capacitor.isNativePlatform())
    for (const [event, f] of [
      ['resume', () => runner.opened()],
      ['pause', () => runner.putAway()],
    ] as const)
      void App.addListener(event as 'resume', () => void f())
        .then((h) => (ended ? void h.remove() : void native.push(h)))
        .catch(() => undefined);
  stop = () => {
    ended = true;
    document.removeEventListener('visibilitychange', onVisible);
    clearTimeout(first);
    clearInterval(looks);
    unlisten();
    for (const h of native) void h.remove();
  };
};

export const stopWalletBackup = () => {
  stop?.();
  stop = null;
};
