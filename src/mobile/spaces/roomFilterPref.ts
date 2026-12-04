/** The Chat tab's filter choice, remembered per device (SpacesFilter.tsx draws the chips). */
// All = every room you're in; Rooms = rooms anyone or members join, no token (public or private);
// Holders = token-holder rooms ("$X holders"); Companies = registered companies you belong to (shown when you have
// one); Spaces = live Spaces; bApps = app-owned rooms (chat/bappRooms.ts). Which room goes where: chat/roomClass.ts.
// Owner, 2 Dec 2026: public rooms split from holders rooms (was Rooms | Spaces | bApps from 18 Oct). Default: All.
export type RoomFilter = 'all' | 'rooms' | 'holders' | 'companies' | 'spaces' | 'bapps';
const FILTERS: readonly RoomFilter[] = ['all', 'rooms', 'holders', 'companies', 'spaces', 'bapps'];
// A new key: the old one's 'rooms' meant everything, which is All now.
const FILTER_KEY = 'bw.chat.roomFilter.v2';
const OLD_KEY = 'bw.chat.roomFilter';

/** Pure: a stored value → a filter (an unknown or old value → All, except the old Spaces / bApps choices). */
export const parseRoomFilter = (v: string | null, old: string | null = null): RoomFilter => {
  if (FILTERS.includes(v as RoomFilter)) return v as RoomFilter;
  if (old === 'spaces' || old === 'bapps') return old;
  return 'all';
};

/** The last filter picked on this device; All when unset or storage is blocked. */
export const loadRoomFilter = (): RoomFilter => {
  try {
    return parseRoomFilter(localStorage.getItem(FILTER_KEY), localStorage.getItem(OLD_KEY));
  } catch {
    return 'all';
  }
};
export const saveRoomFilter = (f: RoomFilter): void => {
  try {
    localStorage.setItem(FILTER_KEY, f);
  } catch {
    /* private mode: the choice just isn't remembered */
  }
};
