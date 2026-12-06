/**
 * A stable address for every room (RB, 6 Dec 2026: the $BWXTEST room "needs a URL like
 * https://web.bwalletx.com/chat/bwxtest"). PURE, so the parsing and the access decisions are unit-tested.
 *
 *   in the app (router)          address bar / share link
 *   /m/chat                      /chat                       the room list
 *   /m/chat/bapps                /chat/bapps                 Chat's own pages (RESERVED_CHAT_PAGES) come first
 *   /m/chat/bwxtest              /chat/bwxtest               a room, by its name (ticker), any case
 *   /m/chat/$bapps               /chat/$bapps                a room whose name is also a Chat page
 *   /m/chat/r_6z16qk0y           /chat/r_6z16qk0y            a private room (members only), by its clean address
 *
 * url/publicUrl.ts already maps /m/<page> ↔ /<page>, so /chat/<room> needs no special case there, and the web
 * build's SPA rewrite (src/web/vercel.json) serves index.html for it.
 *
 * Who gets an address: open public rooms and token rooms get /chat/<name>, and a Copy link. A private room (an
 * invite-only open room, a board or group room) gets its clean address instead of its name and no Copy link: only
 * its members can open it, and to anyone else it reads exactly like a room that doesn't exist. A 1:1 never gets one.
 */
import { dmRooms } from './contacts';
import type { ChatRoom } from './messages';
import { isOpenRoom, openInfo } from './openRooms';
import { roomTokenGate } from './roomGate';
import { findLinkedRoom, linkedRoomAction, refFromId, roomDoorPath, type LinkedRoomAction } from './roomLink';
import type { TokenGate } from './tokenRooms';
import { isRoomRef, type RoomPage } from '../spaces/invite';

/** Where a copied room link points (the store edition shares the same web address). */
export const ROOM_URL_ORIGIN = 'https://web.bwalletx.com';
export const CHAT_ROUTE = '/m/chat';
const PREFIX = `${CHAT_ROUTE}/`;

/**
 * /m/chat/<name> paths that are Chat's own pages, not rooms. A room with one of these names is reached as
 * /chat/$<name>. `bapps` is live (Chat › bApps); the rest are kept free for Chat pages to come.
 */
export const RESERVED_CHAT_PAGES: ReadonlySet<string> = new Set([
  'bapps',
  'dms',
  'rooms',
  'calls',
  'spaces',
  'new',
  'settings',
  'invite',
  'invites',
  'search',
]);

/** A private room's clean address (`r_` + 8 base-36), optionally after a slug of its name. */
const PRIVATE_REF = /(?:^|-)r_[0-9a-z]{8}$/i;
export const isPrivateRef = (ref: string) => PRIVATE_REF.test(ref);

export type ChatPath =
  /** /m/chat: the room list. */
  | { kind: 'list' }
  /** /m/chat/bapps and Chat's other own pages. */
  | { kind: 'page'; name: string }
  /** /m/chat/<room>: `ref` without its `$`, as typed (any case). */
  | { kind: 'room'; ref: string };

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** What a router path shows inside Chat, or null when it is not a Chat path at all. */
export const parseChatPath = (pathname: string): ChatPath | null => {
  const path = pathname.replace(/\/+$/, '');
  if (path === CHAT_ROUTE) return { kind: 'list' };
  if (!path.startsWith(PREFIX)) return null;
  const rest = path.slice(PREFIX.length);
  const first = decode(rest.split('/')[0]);
  // Deeper paths (/m/chat/bapps/…) belong to Chat's own pages.
  if (rest.includes('/')) return { kind: 'page', name: first.toLowerCase() };
  if (first.startsWith('$')) return { kind: 'room', ref: first.slice(1) };
  if (RESERVED_CHAT_PAGES.has(first.toLowerCase())) return { kind: 'page', name: first.toLowerCase() };
  return { kind: 'room', ref: first };
};

/** The room a router path names, or null. */
export const roomRefFromPath = (pathname: string): string | null => {
  const p = parseChatPath(pathname);
  return p?.kind === 'room' ? p.ref : null;
};

/** The room an address-bar path (/chat/<room>) names, or null (web guest page, deep links). */
export const roomRefFromPublicPath = (pathname: string): string | null =>
  pathname === '/chat' || pathname.startsWith('/chat/') ? roomRefFromPath(`/m${pathname}`) : null;

/** Web, no open wallet: the router path a /chat/<room> address opens once the wallet is (chat/GuestRoom.tsx), or null. */
export const guestRoomRoute = (pathname: string): string | null => {
  const ref = roomRefFromPublicPath(pathname.replace(/\/+$/, ''));
  if (ref === null) return null;
  return `${PREFIX}${isValidRoomRef(ref) ? roomSlugOrRef(ref) : encodeURIComponent(ref)}`;
};

/** The wallet's own web hosts: a room link to either opens the room in the app (phone universal / app links). */
const ROOM_URL_HOSTS: ReadonlySet<string> = new Set(['web.bwalletx.com', 'desktop.bwalletx.com']);

/** https://web.bwalletx.com/chat/<room> (opened on a phone, scanned, or pasted) → its in-app route, or null. */
export const roomRouteFromUrl = (url: string | null | undefined): string | null => {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !ROOM_URL_HOSTS.has(u.host) || u.username || u.password) return null;
    return guestRoomRoute(u.pathname);
  } catch {
    return null;
  }
};

/** A ref as it goes back into a path: a ticker in its slug form, a clean address as is. */
const roomSlugOrRef = (ref: string) => (isPrivateRef(ref) ? ref.toLowerCase() : roomSlug(ref));

/** A ref someone could actually have been given (ticker or clean address). Anything else is "No room called …". */
export const isValidRoomRef = (ref: string) => isRoomRef(ref);

/** How a room name shows in a path: lower case, `$` first when it would collide with a Chat page. */
export const roomSlug = (ticker: string): string => {
  const t = ticker.replace(/^\$/, '').toLowerCase();
  return RESERVED_CHAT_PAGES.has(t) ? `$${t}` : t;
};

export type RoomLinkKind = 'public' | 'private' | 'none';

/** Who a room's address is for. `tokenRoom`: opened from a token row (a stub room may carry no metadata yet). */
export const roomLinkKind = (room: ChatRoom, tokenRoom = false): RoomLinkKind => {
  if (isOpenRoom(room)) return openInfo(room)?.visibility === 'invite' ? 'private' : 'public';
  if (tokenRoom || roomTokenGate(room.metadata)) return 'public';
  if (dmRooms([room]).length) return 'none';
  const m = (room.metadata ?? {}) as { kind?: unknown };
  if (m.kind === 'direct' || room.list_kind === 'direct') return 'none';
  return 'private';
};

/** The room's in-app route (/m/chat/<slug>), or null when it has none. */
export const roomRoute = (room: ChatRoom, tokenRoom = false): string | null => {
  const kind = roomLinkKind(room, tokenRoom);
  // Slugs are [a-z0-9_-] (and a leading $), so they go into the path as they are.
  if (kind === 'public') return isValidRoomRef(room.ticker) ? `${PREFIX}${roomSlug(room.ticker)}` : null;
  if (kind === 'private') {
    const ref = refFromId(room.id);
    return ref ? `${PREFIX}${ref}` : null;
  }
  return null;
};

/** The link Copy link copies, or null: public rooms only (a private room is shared with an invite link). */
export const roomShareUrl = (room: ChatRoom, tokenRoom = false): string | null => {
  if (roomLinkKind(room, tokenRoom) !== 'public') return null;
  const route = roomRoute(room, tokenRoom);
  return route ? `${ROOM_URL_ORIGIN}${route.slice(2)}` : null;
};

/** Does this room answer to the ref in a path (its name in any case, or its clean address)? */
export const roomMatchesRef = (room: ChatRoom, ref: string | null | undefined): boolean =>
  !!ref && !!findLinkedRoom([room], ref);

export type RoomUrlAction =
  /** I'm in it: the same opening as a tapped room link (DMs, open/private rooms…). */
  | Exclude<LinkedRoomAction, { kind: 'token' }>
  /**
   * A holders' room I'm in: THIS room, checked against its own gate (metadata.tokenGate). Never the token's other
   * rooms: a project may have a public room and several holders' rooms, each with its own address.
   */
  | { kind: 'token-room'; room: ChatRoom; gate: TokenGate }
  /** An open public room I'm not in yet: join it, as its Join button does. */
  | { kind: 'join'; ticker: string; name: string; members: number | null }
  /**
   * A room for token holders I'm not in: THIS room, by its own name, against its own gate (its public page's key and
   * entry amount); opens if I hold enough, else its lock. Never another room gated on the same token.
   */
  | GatedRoomAction
  /** A room for token holders, in a build without token rooms (store edition): its note. */
  | { kind: 'gated-note' }
  /** Listed but neither free nor gated (members only): bChatX's own page for it explains. */
  | { kind: 'door'; path: string }
  /** No such room, or a private one I'm not in: the two look the same. */
  | { kind: 'missing' };

export type GatedRoomAction = {
  kind: 'gated';
  ticker: string;
  name: string;
  members: number | null;
  key: string;
  symbol: string;
  /** Its entry amount in whole tokens ("1", "2.5"), from its own page; null when the page gives none. */
  min: string | null;
};

/**
 * What /chat/<ref> does for a signed-in viewer. `mine`: the room among my rooms (findLinkedRoom), or null.
 * `page`: its public page (GET room-pages/<ref>), or null when there is none (private rooms have none).
 */
export const roomUrlAction = (
  ref: string,
  mine: ChatRoom | null,
  page: Pick<RoomPage, 'ticker' | 'roomName' | 'gate' | 'entry' | 'members'> | null,
  tokenRooms: boolean,
): RoomUrlAction => {
  if (mine) {
    const act = linkedRoomAction(mine, tokenRooms);
    if (act.kind !== 'token') return act;
    const gate = roomTokenGate(mine.metadata);
    return gate ? { kind: 'token-room', room: mine, gate } : { kind: 'plain' };
  }
  // A private address never resolves for someone outside the room.
  if (!isValidRoomRef(ref) || isPrivateRef(ref) || !page) return { kind: 'missing' };
  const g = page.gate;
  if (g) {
    if (!tokenRooms) return { kind: 'gated-note' };
    if (g.key && (g.kind === 'bsv21' || g.kind === 'coll'))
      return {
        kind: 'gated',
        ticker: page.ticker,
        name: page.roomName,
        members: page.members,
        key: g.key,
        symbol: g.symbol,
        min: page.entry.kind === 'token' ? page.entry.amount : null,
      };
  }
  if (!g && page.entry.kind === 'free')
    return { kind: 'join', ticker: page.ticker, name: page.roomName, members: page.members };
  return { kind: 'door', path: roomDoorPath(page.ticker, null, true) };
};

/** Whole tokens ("2.5") at `dec` decimals as a raw amount ("2500"), or null when it can't be read exactly. */
export const wholeToRaw = (amount: string, dec: number): string | null => {
  const m = /^(\d{1,30})(?:\.(\d{1,18}))?$/.exec(amount.trim());
  if (!m || !Number.isInteger(dec) || dec < 0 || dec > 18) return null;
  const frac = m[2] ?? '';
  if (/[1-9]/.test(frac.slice(dec))) return null;
  const raw = BigInt(m[1] + frac.slice(0, dec).padEnd(dec, '0'));
  return raw > 0n ? raw.toString() : null;
};

/**
 * The exact room a holders'-room link names, as a room to open, with its OWN gate: its key and minimum from its own
 * page. `token`: the token's facts (decimals, symbol) from GET token-gated. They belong to the token, so they hold for
 * every room on it; that lookup's room, minimum and issuer belong to whichever room bit-sign picks, so they are never
 * used here (chat/tokenRooms.ts lookupForRoom).
 */
export const gatedRoomTarget = (
  act: GatedRoomAction,
  token: Pick<TokenGate, 'dec' | 'symbol'> | null | undefined,
): { room: ChatRoom; gate: TokenGate } => {
  const dec = token?.dec ?? 0;
  const gate: TokenGate = {
    key: act.key,
    symbol: act.symbol || token?.symbol || 'TOKEN',
    dec,
    minRaw: (act.min && wholeToRaw(act.min, dec)) || '1',
  };
  const room: ChatRoom = {
    id: act.ticker,
    ticker: act.ticker,
    name: act.name,
    party_count: act.members ?? undefined,
    metadata: { tokenGate: { key: gate.key, symbol: gate.symbol, dec: gate.dec, minAmountRaw: gate.minRaw } },
  };
  return { room, gate };
};

/** How a ref someone typed is shown back to them ("No room called …"). */
export const shownRef = (ref: string): string => ref.slice(0, 40);

/** A signed-out visitor's room page asks bit-sign about public names only, never a private address. */
export const guestNeedsLookup = (ref: string): boolean => isValidRoomRef(ref) && !isPrivateRef(ref);

export type GuestRoomView =
  | { kind: 'lookup' }
  | { kind: 'room'; name: string; entry: string; members: string }
  | { kind: 'missing'; name: string };

/**
 * What a visitor with no open wallet sees at /chat/<ref> (chat/GuestRoom.tsx): the room's name and what it takes to
 * enter, never its messages. `page`: its public page, null when there is none, undefined while it loads.
 */
export const guestRoomView = (
  ref: string,
  page: Pick<RoomPage, 'roomName' | 'entry' | 'members'> | null | undefined,
): GuestRoomView => {
  if (!guestNeedsLookup(ref)) return { kind: 'missing', name: shownRef(ref) };
  if (page === undefined) return { kind: 'lookup' };
  if (!page) return { kind: 'missing', name: shownRef(ref) };
  const n = page.members;
  return {
    kind: 'room',
    name: page.roomName,
    entry: page.entry.line,
    members: n === null ? '' : `${n} member${n === 1 ? '' : 's'}`,
  };
};

/** Address-bar paths: is this one a room (not the list, not a Chat page)? */
export const isRoomPublicPath = (path: string): boolean => !!roomRefFromPublicPath(path.split('?')[0]);

export type HistoryStep = 'push' | 'replace' | 'back';
/** What UrlSync keeps in history.state on an entry it pushed for a room: the address it came from. */
export type RoomEntryState = { bwxRoom: true; from: string };

export const isRoomEntryState = (s: unknown): s is RoomEntryState =>
  !!s && typeof s === 'object' && (s as { bwxRoom?: unknown }).bwxRoom === true;

/**
 * How the address bar moves from `cur` to `next` (web). Opening a room pushes an entry, so the browser's Back
 * returns to where it was opened from; leaving the room for that same place goes back instead of piling up
 * entries. Everything else replaces, as before.
 */
export const historyStep = (cur: string, next: string, state: unknown): HistoryStep => {
  const into = isRoomPublicPath(next);
  const from = isRoomPublicPath(cur);
  if (into && !from) return 'push';
  if (!into && from && isRoomEntryState(state) && state.from === next) return 'back';
  return 'replace';
};
