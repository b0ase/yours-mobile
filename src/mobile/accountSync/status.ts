/** The words account syncing shows. Pure, so the wording is tested. */
import { APP_NAME } from '../storeBuild';
import { SyncError, type SyncProblem } from './protocol';
import type { AccountSyncState } from './state';

export const SYNC_TITLE = 'Keep my accounts on all my devices';
export const WORDS_WARNING = "Anyone with your main account's 12 words can open every account kept here.";
export const USB_OFF_REASON =
  'Off while your USB security key is on. The saved copy opens with your 12 words alone, so it would get around your USB key.';
export const ONLY_HERE_NOTE = 'This account is only on this device. Write down its 12 words.';
export const WILL_SYNC_NOTE = 'This account will be on your other devices too. Still write down its 12 words.';

export const IN_COPY_NOTE =
  'Ticked accounts stay in the copy, and come to your devices. The others are taken out of it: their keys, names and settings go from the copy, and they stay on any device that already has them.';
/** An older app on another device still sends the accounts it has: one taken out comes back from there. */
export const OLDER_DEVICE_NOTE = `Update ${APP_NAME} on your other devices first: an older one can put an account back.`;
/** Every account the copy holds stays in it until the person unticks it on the screen that lists them. */
export const allStay = (accounts: readonly { id: string }[]): string[] => accounts.map((a) => a.id);
/** Said for as long as it is true: these are not left out yet. */
export const notOutText = (n: number): string =>
  `${n === 1 ? 'One account' : `${n} accounts`} you chose to take out ${n === 1 ? 'is' : 'are'} still in your saved copy, because it couldn't be saved yet. Tap Sync now to try again.`;
export const TAKE_OUT = 'Take out of my copy';
export const takeOutText = (name: string): string =>
  `Take ${name} out of your saved copy? Its keys, name and settings are removed from the copy, so it won't be added to any more devices. The account itself isn't touched: it and its money stay here, and on any device that already has it. ${OLDER_DEVICE_NOTE}`;

export const problemText = (code: SyncProblem): string => {
  switch (code) {
    case 'offline':
      return "Couldn't reach the server. Your accounts here haven't changed.";
    case 'clock':
      return "This device's date or time is wrong. Set it to automatic, then try again.";
    case 'locked':
      return 'Unlock the wallet, then try again.';
    case 'usb':
      return USB_OFF_REASON;
    case 'old-copy':
      return "A copy was saved under an earlier main account that isn't on this device. Add that account back here with its 12 words, then try again.";
    case 'main-missing':
      return "Your main account isn't on this device. Restore it here, then try again.";
    case 'newer':
      return `Another device has a newer ${APP_NAME}. Update it here to sync.`;
    case 'damaged':
      return "The saved copy couldn't be opened. Your accounts here haven't changed.";
    case 'older':
      return "The server gave an old copy, so it wasn't used. If this stays, turn this off and on again.";
    case 'too-big':
      return 'Too many accounts to save together. The ones on this device are safe.';
    case 'busy':
      return 'Busy right now. It will try again soon.';
    case 'storage':
      return "Couldn't read or save on this device. Nothing was removed.";
    default:
      return "The server couldn't do that right now. Your accounts here haven't changed.";
  }
};

export const errorText = (e: unknown): string =>
  e instanceof NotOnYet ? e.message : problemText(e instanceof SyncError ? e.code : 'storage');

const ago = (ms: number): string => {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
};

/** One truthful line: when it last worked, and what is wrong now if anything is. */
export const statusLine = (s: AccountSyncState, now: number, usbOn = false): string => {
  if (usbOn) return USB_OFF_REASON;
  if (!s.on)
    return s.offBecause === 'deleted'
      ? 'Off. The saved copy was deleted from another device.'
      : 'Off. Accounts you add stay on this device.';
  const last = s.lastSyncedAt ? `Accounts last synced ${ago(Math.max(0, now - s.lastSyncedAt))}.` : 'Not synced yet.';
  return s.problem ? `${last} ${problemText(s.problem)}` : last;
};

/** Turning it on reads the saved copy first. When that can't be reached nothing was turned on, and this says so. */
export class NotOnYet extends Error {}
export const NOT_ON_YET =
  "You're offline, or the server can't be reached, so this isn't on yet. Turning it on needs a connection. Your accounts here haven't changed.";
export const beforeOn = (e: unknown): unknown =>
  e instanceof SyncError && e.code === 'offline' ? new NotOnYet(NOT_ON_YET) : e;
