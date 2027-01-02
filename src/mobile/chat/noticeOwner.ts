/**
 * Which account a tapped notice was for. One that has to wait (for a sign-in, or a payment) opens only under that
 * account: another one's chat would say the room isn't there, or open a different conversation.
 */
import { getChatAccount, LEGACY_SESSION_KEY } from './chatAccount';

/** `account` null: tapped before any account was open. It belongs to the one that opens. */
export type NoticeOwner = { account: string | null; name: string | null };
/** The chat name an account is signed in with (api.ts keeps it there; not imported, as payments use this module). */
const handleOf = (account: string): string | null => {
  try {
    const s = JSON.parse(localStorage.getItem(`${LEGACY_SESSION_KEY}:${account}`) || 'null') as {
      handle?: unknown;
    } | null;
    return typeof s?.handle === 'string' && s.handle ? s.handle : null;
  } catch {
    return null;
  }
};
export const noticeOwner = (): NoticeOwner => {
  const account = getChatAccount();
  const handle = account && handleOf(account);
  return { account, name: handle ? `$${handle}` : null };
};
export const stillFor = (who: NoticeOwner): boolean => !who.account || who.account === getChatAccount();
export const forAnother = (who: NoticeOwner): string =>
  `That notice is for ${who.name ? `your ${who.name} account` : 'another of your accounts'}. Switch to it to open it.`;

// Said by PushEngine, which is on every screen.
const EVENT = 'bwallet:notice-for-another';
export const sayForAnother = (who: NoticeOwner) => {
  try {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: forAnother(who) }));
  } catch {
    /* no window (tests) */
  }
};
export const onNoticeForAnother = (fn: (words: string) => void) => {
  const on = (e: Event) => fn((e as CustomEvent<string>).detail);
  window.addEventListener(EVENT, on);
  return () => window.removeEventListener(EVENT, on);
};
