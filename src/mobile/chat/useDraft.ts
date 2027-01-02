import { useCallback, useEffect, useRef, useState } from 'react';
import { getChatAccount } from './chatAccount';
import { mayBeSecret } from './draftGuard';
import { atHand, dropsOf, forgetDraft, loadDraft, openDraft, saveDraft, type Locker } from './drafts';

/** A draft is kept when the typing has stopped for this long, or the chat is left. */
const PAUSE_MS = 800;
/** Where a chat's earlier draft goes when something new was typed before it could be opened. */
const earlierOf = (chat: string) => `${chat}\nearlier`;

/** `start`: words another screen puts in the composer (a quote, a reply). What was half-written stays, after them. */
const joined = (start: string, kept: string) =>
  !start || !kept || kept.includes(start.trim()) ? kept || start : `${start.trimEnd()}\n${kept}`;

/** An unsent message from before, offered beside the box. It is never put into what somebody is typing. */
export type Earlier = { bringBack: () => void; dismiss: () => void };

/** A composer's text, kept when the typing pauses. `chat` and the account are those it was opened with. */
export const useDraft = (
  chat: string,
  start = '',
  wallet?: Locker,
): [string, (next: string | ((cur: string) => string)) => void, Earlier | null] => {
  const at = useRef({ chat, account: getChatAccount() }).current;
  const [draft, show] = useState(() => joined(start, atHand(at.chat, at.account)));
  const [earlier, setEarlier] = useState('');
  const now = useRef(draft);
  const locker = useRef(wallet);
  locker.current = wallet;
  const typed = useRef(false);
  const live = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  /** What was kept has been looked at. Until then nothing is written over it. */
  const opened = useRef(!!atHand(at.chat, at.account));
  const opening = useRef(false);
  /** Something in this box may have been a secret: nothing more of it is kept until it has been emptied. */
  const secret = useRef(false);
  const since = useRef(dropsOf(at.account));

  const save = useCallback(async () => {
    if (since.current !== dropsOf(at.account)) return;
    if (secret.current || !now.current.trim()) return forgetDraft(at.chat, at.account);
    await saveDraft(at.chat, now.current, locker.current, at.account, since.current);
  }, [at]);

  /** Opens what was kept for this chat, once. It fills an untouched box; otherwise it is put aside and offered. */
  const open = useCallback(async () => {
    if (opened.current || opening.current) return;
    // ⚠ After each wait: the drafts may have been dropped, or the wallet locked. Then nothing more is done with them.
    const began = dropsOf(at.account);
    if (since.current !== began) return;
    const over = () => dropsOf(at.account) !== began;
    opening.current = true;
    try {
      const kept = await openDraft(at.chat, locker.current, at.account);
      if (kept === null || over()) return;
      if (!typed.current) {
        opened.current = true;
        if (!kept || !live.current) return;
        now.current = joined(now.current, kept);
        return show(now.current);
      }
      if (kept) {
        const before = await loadDraft(earlierOf(at.chat), locker.current, at.account);
        if (over()) return;
        const both = !before ? kept : `\n${before}`.endsWith(`\n${kept}`) ? before : `${before}\n${kept}`;
        const safe = await saveDraft(earlierOf(at.chat), both, locker.current, at.account, began);
        if (over()) return;
        if (live.current) setEarlier(both);
        // Not on the disk: what is there stays as it is, and is put aside at the next pause.
        if (!safe) return;
      }
      opened.current = true;
      await save();
    } finally {
      opening.current = false;
    }
  }, [at, save]);

  const keep = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    void (opened.current ? save() : open());
  }, [open, save]);
  const set = useCallback(
    (to: string | ((cur: string) => string)) => {
      typed.current = true;
      now.current = typeof to === 'function' ? to(now.current) : to;
      show(now.current);
      clearTimeout(timer.current);
      timer.current = undefined;
      if (!now.current.trim()) {
        secret.current = false;
        since.current = dropsOf(at.account);
      } else if (!secret.current) secret.current = mayBeSecret(now.current);
      if (!secret.current && now.current.trim()) timer.current = setTimeout(keep, PAUSE_MS);
      // At once, when what was kept is this box's own.
      else if (opened.current) forgetDraft(at.chat, at.account);
    },
    [at, keep],
  );
  useEffect(() => {
    live.current = true;
    void open();
    const began = dropsOf(at.account);
    void loadDraft(earlierOf(at.chat), locker.current, at.account).then(
      (e) => e && live.current && began === dropsOf(at.account) && setEarlier(e),
    );
    const leaving = () => {
      if (timer.current) keep();
    };
    window.addEventListener('visibilitychange', leaving, true);
    return () => {
      live.current = false;
      window.removeEventListener('visibilitychange', leaving, true);
      leaving();
    };
  }, [at, keep, open]);

  const dismiss = () => {
    forgetDraft(earlierOf(at.chat), at.account);
    setEarlier('');
  };
  const bringBack = () => {
    set((cur) => (cur.trim() ? `${cur.trimEnd()}\n${earlier}` : earlier));
    dismiss();
  };
  return [draft, set, earlier ? { bringBack, dismiss } : null];
};
