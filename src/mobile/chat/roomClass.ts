/**
 * Public rooms vs holders rooms (owner, 2 Dec 2026). ONE place decides which list a chat room belongs in, so the
 * chips (All · Rooms · Holders · Companies), the row marks and the titles can never disagree. Mirrors bChatX's own
 * rules (bit-sign lib/room-policy.ts, open-rooms-rules.ts, room-list-kind.ts), read from the rooms() payload:
 *
 * - company:  list_kind 'company' (a verified registered company; the server decides). Checked first.
 * - holders:  token-gated: a live metadata.tokenGate, metadata.kind 'token-gate', or policy.join_mode 'token'.
 * - room:     an open room (metadata.kind 'open'), whatever its headcount. Public when anyone may find and join it
 *             (listed, not invite-only, not closed, and its policy, when present, is join_mode 'open' and
 *             discoverable); private otherwise.
 * - dm:       a 1:1, as chat/contacts.ts dmRooms files it (list_kind 'message' with ≤ 2 parties; metadata.kind
 *             'direct'; on an older server with no list_kind, a "$a ↔ $b" name).
 * - room:     everything else (groups, boards, deal rooms): private, members only.
 *
 * Copy rules: a public room's name is plain, never "$NAME"; a gated room reads by its own name ("$X" when it is named
 * after its token), with a gold coin mark or a "Holders of $X" chip. A room is never described as being a token.
 * PURE (tested in roomClass.test.ts).
 */
import type { ChatRoom } from './messages';

export type RoomClass = 'dm' | 'company' | 'holders' | 'room';
export type RoomVisibility = 'public' | 'private';

export interface RoomClassInfo {
  kind: RoomClass;
  /** Rooms only: 'public' gets a subtle Public mark, 'private' a lock. Holders/company/dm rooms are 'private'. */
  visibility: RoomVisibility;
  /** Holders only: the token symbol members hold (no $), when the gate names one. */
  symbol: string | null;
}

type RoomLike = Pick<ChatRoom, 'name' | 'list_kind' | 'party_count' | 'metadata'>;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The gate's symbol, bare (case kept: personal tokens are lower-case); '' when the room carries no usable gate. */
const gateSymbol = (meta: Record<string, unknown>): string => {
  const g = obj(meta.tokenGate);
  if (typeof g.key !== 'string' || !g.key) return '';
  const s = typeof g.symbol === 'string' ? g.symbol.trim().replace(/^\$/, '') : '';
  return s ? s.slice(0, 32) : 'TOKEN';
};

export function classifyRoom(room: RoomLike | null | undefined): RoomClassInfo {
  const meta = obj(room?.metadata);
  const policy = obj(meta.policy);
  const listKind = room?.list_kind ?? null;

  // The server's pile wins: only a verified registered company is filed under Companies.
  if (listKind === 'company') return { kind: 'company', visibility: 'private', symbol: null };

  const sym = gateSymbol(meta);
  if (sym || meta.kind === 'token-gate' || policy.join_mode === 'token')
    return { kind: 'holders', visibility: 'private', symbol: sym || null };

  // An open room stays a room whatever its headcount (two people in a public room is not a DM).
  if (meta.kind === 'open')
    return { kind: 'room', visibility: isPublicRoom(meta, policy) ? 'public' : 'private', symbol: null };

  // 1:1s, as chat/contacts.ts dmRooms files them for the DMs switch.
  if (
    meta.kind === 'direct' ||
    listKind === 'direct' ||
    (listKind ? listKind === 'message' && (room?.party_count ?? 2) <= 2 : /↔/.test(room?.name ?? ''))
  )
    return { kind: 'dm', visibility: 'private', symbol: null };

  // Groups, boards and deal rooms you were added to: members only.
  return { kind: 'room', visibility: 'private', symbol: null };
}

/** Anyone signed in can find and walk in: bChatX's isDiscoverable (discoverable && not closed) plus the open block. */
function isPublicRoom(meta: Record<string, unknown>, policy: Record<string, unknown>): boolean {
  if (meta.kind !== 'open') return false;
  const open = obj(meta.open);
  if (open.visibility === 'invite') return false;
  if (typeof open.closed_at === 'string' && open.closed_at) return false;
  // Older open rooms carry no policy block: the open block's public visibility is the answer.
  if (policy.join_mode !== undefined && policy.join_mode !== 'open') return false;
  if (policy.discoverable === false) return false;
  return true;
}

/** A public room's name as shown: plain, never "$NAME". Falls back to the bare ticker. */
export const plainRoomName = (name: string | null | undefined, ticker: string): string =>
  (name ?? '').trim().replace(/^\$+/, '').trim() || ticker.replace(/^\$+/, '');

/** Every token card's and page's link to its room (owner, 2 Dec 2026): the room is for the token's holders. */
export const HOLDERS_ROOM_LABEL = 'Join the holders room';

/** "Holders of $BOASE": the chip on a gated room whose name isn't the token's (RB, 6 Dec 2026). */
export const holdersLabel = (symbol: string): string => `Holders of $${symbol.trim().replace(/^\$+/, '')}`;

/**
 * A token-gated room's title (RB, 6 Dec 2026: "one room", titled by the room itself, not "$X holders"). A room named
 * only after its token ("$X", "X", or the server's older "$X holders") reads "$X"; a room with a name of its own (a
 * game's room) keeps it, and its row says who it is for with the "Holders of $X" chip. The gold coin mark on the row
 * says it is gated. The room is never described as being the token.
 */
export const gatedRoomTitle = (name: string | null | undefined, symbol: string): string => {
  const n = (name ?? '').trim();
  const bare = n.replace(/^\$+/, '').trim().toUpperCase();
  const sym = symbol.trim().replace(/^\$+/, '');
  const up = sym.toUpperCase();
  if (!bare || bare === up || bare === `${up} HOLDERS`) return `$${sym}`;
  return n;
};

/** Does a gated room's title already name its token (so the "Holders of $X" chip would only repeat it)? */
export const titleNamesToken = (title: string, symbol: string): boolean =>
  title.replace(/\s*✓$/, '').replace(/^\$+/, '').trim().toUpperCase() ===
  symbol.trim().replace(/^\$+/, '').toUpperCase();

/** The chat list's chips (bWalletX only; a store build shows no chips). */
export type ListFilter = 'all' | 'rooms' | 'holders' | 'companies';

/** Does a room of this class show under this chip? DMs live in the DMs switch, never in Chatrooms. */
export const inFilter = (c: RoomClassInfo, f: ListFilter): boolean => {
  if (c.kind === 'dm') return false;
  if (f === 'all') return true;
  if (f === 'rooms') return c.kind === 'room';
  if (f === 'holders') return c.kind === 'holders';
  return c.kind === 'company';
};
