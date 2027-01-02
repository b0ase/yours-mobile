/**
 * Opening the conversation a tapped notification names, by its ticker. Shared by Chatrooms (tabs/ChatPage.tsx) and DMs
 * (chat/DmsPage.tsx), so both behave the same on a cold start, offline, and for a room that isn't in the list.
 */
import { ChatApiError } from './api';
import { dmRooms } from './contacts';
import type { ChatRoom } from './messages';
import { noticeOwner, sayForAnother, stillFor } from './noticeOwner';

/** Over the server's own words, when a conversation's first load fails. */
export const CANT_OPEN = "This chat couldn't be opened";

/** Is this one of the rooms the DMs page lists? The wallet's own list decides, never the notification. */
export const isDmRoom = (room: ChatRoom): boolean => dmRooms([room]).length > 0;

export const roomByTicker = (rooms: readonly ChatRoom[] | null, ticker: string): ChatRoom | undefined =>
  rooms?.find((r) => r.ticker.toUpperCase() === ticker.toUpperCase());

/**
 * The room for a tapped ticker. What is cached first (at once, and offline); then the live list; then the live list
 * once more, read fresh, because the first may have failed or be older than the room. Null when it is in none of them:
 * the caller opens it by its ticker anyway and the server has the last word. Only a refused session (401) is thrown.
 */
export const findTappedRoom = async (
  ticker: string,
  cached: readonly ChatRoom[] | null,
  load: (fresh: boolean) => Promise<ChatRoom[]>,
): Promise<ChatRoom | null> => {
  const here = roomByTicker(cached, ticker);
  if (here) return here;
  for (const fresh of [false, true]) {
    try {
      const room = roomByTicker(await load(fresh), ticker);
      if (room) return room;
    } catch (e) {
      if (e instanceof ChatApiError && e.status === 401) throw e;
    }
  }
  return null;
};

/** One tap, taken by the page showing (`dm`: the DMs page): what it does, with the parts it needs passed in. */
export const openTappedRoom = async (
  tap: { ticker: string; dm: boolean },
  d: {
    cached: () => readonly ChatRoom[] | null;
    load: (fresh: boolean) => Promise<ChatRoom[]>;
    /** Open it here. `null`: not in the list, open it by its ticker. */
    open: (room: ChatRoom | null) => void;
    /** It belongs to the other page. */
    pass: (ticker: string, dm: boolean) => void;
    /** The session was refused: keep the tap, it opens once signed in again. */
    keep: (ticker: string, dm: boolean) => void;
    authLost: () => void;
    /** The account changed while the room was looked up: nothing opens, and it has been said. */
    drop: () => void;
    /** False once another tap, or leaving the page, has made this one old. */
    still: () => boolean;
  },
): Promise<void> => {
  const who = noticeOwner();
  const forThem = () => {
    if (stillFor(who)) return true;
    sayForAnother(who);
    d.drop();
    return false;
  };
  let room: ChatRoom | null;
  try {
    room = await findTappedRoom(tap.ticker, d.cached(), d.load);
  } catch {
    if (!d.still() || !forThem()) return;
    d.keep(tap.ticker, tap.dm);
    return d.authLost();
  }
  if (!d.still() || !forThem()) return;
  if (room && isDmRoom(room) !== tap.dm) return d.pass(tap.ticker, !tap.dm);
  d.open(room);
};
