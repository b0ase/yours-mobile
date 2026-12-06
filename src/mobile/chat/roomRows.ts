/**
 * One row per room in Chat › Chatrooms (RB, 6 Dec 2026: "there's a $BWXTEST room and a $BWXTEST holders room. That's
 * already wrong. There should be one room").
 *
 * The list is built from several sources that can name the same room:
 *  - open rooms I'm in (some carry a token gate: a game's room, or a room its owner gated from Room settings),
 *  - gated open rooms I'm in but lack the token for (the locked cards),
 *  - token rows from the wallet's holdings (chat/tokenRooms.ts buildTokenRoomList), which find the same gated room
 *    through its metadata.tokenGate or bit-sign's lookup,
 *  - public rooms to join (bit-sign's directory, gated ones included).
 * Each room shows once, in the first of those lists that has it, matched on its ticker. A token row with no room yet
 * has nothing to clash with and stays. PURE (roomRows.test.ts).
 */

const norm = (t: string | null | undefined) => (t ?? '').trim().replace(/^\$+/, '').toUpperCase();

export interface RoomRowSources<O, T, B> {
  /** Open (and private member) rooms I'm in, as rooms. */
  open: O[];
  /** Gated rooms I'm in but can't enter (locked cards). */
  locked: O[];
  /** Token rows I'm a member of. */
  mine: T[];
  /** Token rows to join or start. */
  other: T[];
  /** Public rooms to join. */
  browse: B[];
}

export function oneRowPerRoom<O, T, B>(
  s: RoomRowSources<O, T, B>,
  tickers: {
    room: (r: O) => string | null | undefined;
    token: (t: T) => string | null | undefined;
    browse: (b: B) => string | null | undefined;
  },
): RoomRowSources<O, T, B> {
  const seen = new Set<string>();
  const keep =
    <X>(of: (x: X) => string | null | undefined) =>
    (x: X): boolean => {
      const k = norm(of(x));
      if (!k) return true;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    };
  const open = s.open.filter(keep(tickers.room));
  const locked = s.locked.filter(keep(tickers.room));
  const mine = s.mine.filter(keep(tickers.token));
  const other = s.other.filter(keep(tickers.token));
  const browse = s.browse.filter(keep(tickers.browse));
  return { open, locked, mine, other, browse };
}
