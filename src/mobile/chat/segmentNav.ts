/**
 * Ask the Chat tab to show a segment (Chatrooms | DMs | Calls). Same pending-then-event shape as nav.ts: the Chat tab takes the request
 * when it mounts, or hears it if it is already showing.
 */
import { noticeOwner, sayForAnother, stillFor, type NoticeOwner } from './noticeOwner';

export type ChatSegmentId = 'rooms' | 'dms' | 'calls';

const EVENT = 'bwallet:chat-segment';
let pending: ChatSegmentId | null = null;

export const requestChatSegment = (seg: ChatSegmentId) => {
  pending = seg;
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};

export const takeChatSegment = (): ChatSegmentId | null => {
  const s = pending;
  pending = null;
  return s;
};

export const onChatSegment = (fn: () => void) => {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
};

/** Open the 1:1 with a bChat handle (from Calls): switches Chat to DMs, which takes the request. */
const DM_EVENT = 'bwallet:chat-dm';
let pendingDm: string | null = null;
let pendingDraft: { handle: string; text: string } | null = null;

/** `draft` prefills that DM's composer once (e.g. "Re: $X airdrop" from the Airdrops inbox). */
export const requestDm = (handle: string, draft?: string) => {
  pendingDm = handle;
  pendingDraft = draft ? { handle: handle.replace(/^\$/, '').toLowerCase(), text: draft } : null;
  requestChatSegment('dms');
  try {
    window.dispatchEvent(new Event(DM_EVENT));
  } catch {
    /* no window (tests) */
  }
};

export const takeDmRequest = (): string | null => {
  const h = pendingDm;
  pendingDm = null;
  return h;
};

/** The pending composer draft if it is for this DM peer, else ''. Taken once. */
export const takeDmDraft = (peer: string | null | undefined): string => {
  if (!peer || !pendingDraft || pendingDraft.handle !== peer.replace(/^\$/, '').toLowerCase()) return '';
  const t = pendingDraft.text;
  pendingDraft = null;
  return t;
};

export const onDmRequest = (fn: () => void) => {
  window.addEventListener(DM_EVENT, fn);
  return () => window.removeEventListener(DM_EVENT, fn);
};

/**
 * Open a room by its ticker (a tapped push notification, src/mobile/push): switches Chat to DMs or
 * Chatrooms, whose page takes the request once its room list has loaded.
 */
const ROOM_EVENT = 'bwallet:chat-room-ticker';
let pendingRoom: { ticker: string; dm: boolean; who: NoticeOwner } | null = null;
/** The tap a page is opening now: put back, it is still that account's. */
let taken: { ticker: string; who: NoticeOwner } | null = null;

/** A document in the requested room to offer for signature (a tapped sign_request push). Taken once by the room. */
let pendingDoc: { ticker: string; doc: string; who: NoticeOwner } | null = null;

export const requestRoomByTicker = (ticker: string, dm: boolean, doc?: string) => {
  pendingRoom = { ticker: ticker.replace(/^\$/, '').toUpperCase(), dm, who: noticeOwner() };
  pendingDoc = doc ? { ticker: pendingRoom.ticker, doc, who: pendingRoom.who } : null;
  requestChatSegment(dm ? 'dms' : 'rooms');
  try {
    window.dispatchEvent(new Event(ROOM_EVENT));
  } catch {
    /* no window (tests) */
  }
};

/** Put a taken request back for this page's next sign-in (chat/roomTap.ts). Silent, and never over a newer tap. */
export const keepRoomRequest = (ticker: string, dm: boolean) => {
  const t = ticker.replace(/^\$/, '').toUpperCase();
  pendingRoom ??= { ticker: t, dm, who: taken?.ticker === t ? taken.who : noticeOwner() };
};

/** Hand a taken request to the other page. Unlike a new tap it leaves the document the tap asked for alone. */
export const passRoomRequest = (ticker: string, dm: boolean) => {
  if (pendingRoom) return;
  keepRoomRequest(ticker, dm);
  requestChatSegment(dm ? 'dms' : 'rooms');
  try {
    window.dispatchEvent(new Event(ROOM_EVENT));
  } catch {
    /* no window (tests) */
  }
};

/** The pending ticker if it is for this segment (dm = the DMs page), else null (left for the other). */
export const takeRoomTicker = (dm: boolean): string | null => {
  if (!pendingRoom || pendingRoom.dm !== dm) return null;
  const { ticker, who } = pendingRoom;
  pendingRoom = null;
  if (!stillFor(who)) {
    pendingDoc = null;
    sayForAnother(who);
    return null;
  }
  taken = { ticker, who };
  return ticker;
};

export const onRoomTicker = (fn: () => void) => {
  window.addEventListener(ROOM_EVENT, fn);
  return () => window.removeEventListener(ROOM_EVENT, fn);
};

/** The document a tap asked this room to open, if it was for this room. Taken once. */
export const takeRoomDoc = (ticker: string): string | null => {
  const t = ticker.replace(/^\$/, '').toUpperCase();
  if (!pendingDoc || pendingDoc.ticker !== t) return null;
  const { doc, who } = pendingDoc;
  pendingDoc = null;
  return stillFor(who) ? doc : null;
};
