/** The words the backup shows. Pure, so the wording is tested. */
import { APP_NAME } from '../storeBuild';
import { BackupError, type BackupProblem } from './protocol';
import type { Elsewhere } from './engine';
import type { Counts } from './records';
import type { WalletBackupState } from './state';

export const BACKUP_TITLE = 'Backup';
export const LOCKED_LINE =
  "Locked on your device before it leaves. Your main account's 12 words open it. We can't read it.";
export const NOT_IN_IT =
  'Your money, your 12 words and your passwords are not in this backup. Keep your 12 words written down.';
export const STOPPED_LINE =
  'Pots and subscriptions come back stopped, to accounts that are on this device. Before you resume one that runs on another device, the wallet asks.';
/** Shown once, before anything leaves the device. */
export const NOTICE = 'Contacts & settings now back up.';
export const NOT_SAVED_LINES = [
  'Your money, and what you have spent',
  'Your 12 words, keys and passwords',
  'Letters you received, and files or NFTs sent with a letter',
  'Card pictures and account pictures from your photos',
  'Agent chats',
  'Connected sites and apps, what they may do, and sign-ins',
  'One-tap pay, tip amounts, Face ID and fingerprint',
  'How much of a subscription is already paid',
];
export const USB_LINE = 'Backup is off because your USB security key is on.';
export const LATER_LINE = 'Not backed up yet. It will try again by itself.';

export const problemText = (code: BackupProblem): string => {
  switch (code) {
    case 'offline':
      return "Couldn't reach the server. It will try again.";
    case 'clock':
      return "This device's date or time is wrong. Set it to automatic, then try again.";
    case 'locked':
      return 'Unlock the wallet, then try again.';
    case 'usb':
      return USB_LINE;
    case 'owner-missing':
      return "The account this backup belongs to isn't on this device. Add it back with its 12 words, or turn the backup off and on to start one for the account that is here.";
    case 'newer':
      return `Another device has a newer ${APP_NAME}. Update it here to back up.`;
    case 'damaged':
      return "The newest backup couldn't be opened, so nothing was saved over it. Start from an older one below.";
    case 'older':
      return "The server gave an old backup, so it wasn't used. Everything on this device is still here. It will try again. If it stays like this, you can start again from this device.";
    case 'unreadable':
      return "That backup can't be opened either. Pick another one.";
    case 'later':
      return LATER_LINE;
    case 'gone':
      return 'That backup is no longer kept. Pick another one.';
    case 'too-big':
      return 'There is too much to save in one backup. The last one is still kept.';
    case 'full':
      return 'The server has no room right now. The last backup is still kept.';
    case 'busy':
      return 'Busy right now. It will try again soon.';
    case 'storage':
      return "Couldn't read or save on this device. Nothing was removed from the backup.";
    default:
      return "The server couldn't do that right now. The last backup is still kept.";
  }
};
/** The server isn't ready. Nothing for the person to do, so it isn't shown as something wrong. */
export const isQuiet = (p: BackupProblem | null | undefined): boolean => p === 'later' || p === 'full';
export const errorText = (e: unknown): string => problemText(e instanceof BackupError ? e.code : 'storage');

const ago = (ms: number): string => {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return 'just now';
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (min < 60) return say(min, 'minute');
  if (min < 24 * 60) return say(Math.floor(min / 60), 'hour');
  return say(Math.floor(min / 60 / 24), 'day');
};

/** What to call something that was left out, by kind. A contact goes by name. */
export const KEPT: Record<keyof Counts, string> = {
  contacts: 'a contact',
  sent: 'a letter',
  posts: 'a saved post',
  payments: 'a pot or subscription',
  notes: 'an album, note or signature',
  chats: 'a chat',
  settings: 'a setting',
};
/** What the backup left out. null: nothing. */
export const keptText = (s: Pick<WalletBackupState, 'kept'>): string | null => {
  const all = Object.values(s.kept ?? {});
  if (!all.length) return null;
  const what = [...new Set(all)];
  const more = what.length > 3 ? ` and ${what.length - 2} more` : '';
  const names = more ? what.slice(0, 2).join(', ') + more : what.join(', ').replace(/, ([^,]*)$/, ' and $1');
  return `Not in the backup: ${names}. ${all.length === 1 ? 'It holds' : 'They hold'} what looks like a private key or recovery words. Take that out and it is backed up.`;
};
/** Home: the same, until it is closed. */
export const keptWarning = (s: WalletBackupState): string | null =>
  s.on && Object.keys(s.kept ?? {}).some((id) => !s.keptTold?.includes(id)) ? keptText(s) : null;

/** One truthful line: when it last worked, and what is wrong now if anything is. */
export const statusLine = (s: WalletBackupState, now: number, usbOn = false): string => {
  const kept = s.on && !usbOn ? keptText(s) : null;
  return kept ? `${lastLine(s, now, usbOn)} ${kept}` : lastLine(s, now, usbOn);
};
const lastLine = (s: WalletBackupState, now: number, usbOn: boolean): string => {
  if (usbOn) return USB_LINE;
  if (!s.on) return s.offBecause === 'deleted' ? 'Off. The backup was deleted.' : 'Off.';
  const last = s.lastSavedAt ? `Last backed up ${ago(now - s.lastSavedAt)}.` : 'Not backed up yet.';
  return s.problem && !isQuiet(s.problem) ? `${last} ${problemText(s.problem)}` : last;
};

const LABELS: readonly [keyof Counts, string, string][] = [
  ['contacts', 'contact', 'contacts'],
  ['sent', 'sent letter', 'sent letters'],
  ['posts', 'saved post', 'saved posts'],
  ['payments', 'pot or subscription', 'pots and subscriptions'],
  ['notes', 'album, note or signature', 'albums, notes and signatures'],
  ['chats', 'pinned, muted or archived chat', 'pinned, muted or archived chats'],
  ['settings', 'setting', 'settings'],
];
export const countLines = (c: Counts): string[] =>
  LABELS.filter(([k]) => c[k] > 0).map(([k, one, many]) => `${c[k]} ${c[k] === 1 ? one : many}`);

/** What a backup brought to this device. null: nothing. */
export const arrivedText = (n: number): string | null => (n ? `Brought back ${n} thing${n === 1 ? '' : 's'}.` : null);

export const WARN_AFTER_MS = 3 * 86_400_000;
/**
 * Home, after three days without a good backup: only when it was tried lately and something is wrong, so opening the app
 * after a holiday says nothing. Never for a server that isn't taking backups yet. null: nothing to say.
 */
export const homeWarning = (s: WalletBackupState, now: number, usbOn: boolean): string | null => {
  if (usbOn || !s.on || !s.noticedAt || !s.problem || s.problem === 'later') return null;
  if (now - Math.max(s.lastSavedAt ?? 0, s.noticedAt) < WARN_AFTER_MS) return null;
  if (now - (s.lastTriedAt ?? 0) > 86_400_000) return null;
  return s.lastSavedAt
    ? `Last backup: ${ago(now - s.lastSavedAt)}.`
    : 'Your contacts and settings are not backed up yet.';
};

/** Home: the backup went off by itself. null: it didn't, or they have closed this. */
export const deletedWarning = (s: WalletBackupState): string | null =>
  !s.on && s.deletedElsewhere === 'new'
    ? 'Backup is off: the server says your backup was deleted. If that wasn’t you, turn it on again.'
    : null;

/** On the device that stopped: if the other one is never opened again, nobody pays. */
export const movedText = (name: string): string =>
  `Paid from ${name} now, not from this device. If you no longer use that one, start it again here.`;
/** The same on Home, for what the person hasn't closed yet, and for what waits for their answer. null: nothing. */
export const movedWarning = (subs: { payee: { name: string }; movedTo?: { name: string; seen?: true } }[]) => {
  const news = subs.filter((s) => s.movedTo && !s.movedTo.seen);
  if (!news.length) return null;
  const who = news.length === 1 ? news[0].payee.name : `${news.length} subscriptions`;
  return `${who}: ${movedText(news[0].movedTo!.name).replace(/^P/, 'p')}`;
};
/** Home, once, where payments would otherwise wait for a device that may no longer exist. */
export const ONLY_ASK =
  'Is this your only device? If it is, your subscriptions are still paid when the backup can’t be reached. If not, they wait, so nothing is paid twice.';
/** Settings, after the first tap on "Start again from this device". */
export const START_AGAIN_LINE =
  'What the server still has and what is on this device become the newest backup. Something you only changed on another device lately may be missing until that device backs up again. No backup is deleted.';
/** Under the question before a contact is removed. */
export const REMOVED_LINE = 'Older backups still hold your notes until those backups go.';
export const whichWarning = (subs: { payee: { name: string }; which?: string }[]): string | null => {
  const open = subs.filter((s) => s.which);
  if (!open.length) return null;
  const who = open.length === 1 ? open[0].payee.name : `${open.length} subscriptions`;
  return `${who}: waiting. Another of your devices pays too. Choose which one should.`;
};

/** Resume, when another device has it running or nobody can say. */
export const resumeText = (e: Elsewhere): { title: string; text: string; go: string } | null =>
  e.state === 'yes'
    ? {
        title: `This is running on ${e.device}`,
        text: 'If you resume it here, the other device checks before it pays and stops. If it is offline then, both could pay. If you no longer have that device, go on.',
        go: 'Run it here instead',
      }
    : e.state === 'unknown'
      ? {
          title: "Couldn't check your other devices",
          text: 'If this is running on another device too, both will pay.',
          go: 'Resume here anyway',
        }
      : null;

/** null: nothing to tell. */
export const shrunkText = (s: WalletBackupState): string | null => {
  if (!s.shrunk) return null;
  const { before, after } = s.shrunk;
  const what =
    after.contacts * 2 < before.contacts
      ? `${after.contacts} of ${before.contacts} contacts`
      : `${after.records} of ${before.records} things`;
  return `Your last backup has only ${what} that were in the one before. The one before is kept.`;
};

export const dateText = (at: number): string =>
  new Date(at).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
