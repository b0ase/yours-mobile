/**
 * The Chat tab's room filters: All | Rooms | Holders | Companies | Spaces | bApps (roomFilterPref.ts says what each
 * holds; chat/roomClass.ts decides which room goes where). Companies shows only for someone in one. Spaces lists the
 * token rooms you're in that have a space on, live first with a LIVE badge; tapping one opens the room, where the
 * Live now banner joins it.
 * bWalletX only: ChatPage mounts this behind BSPACES_ENABLED, so the store bundle drops it.
 */
import { Radio } from 'lucide-react';
import type { BchatClient } from '../chat/api';
import { audienceCount, audienceLine, roomsWithSpaces, stageOf } from './model';
import { MAX_ROOMS, useRoomSpaces } from './roomSpaces';
import { type RoomFilter } from './roomFilterPref';

export type { RoomFilter };

const GOLD = 'var(--bw-accent-hi)';
const MUTED = '#8a8f98';
const LINE = '#1f2127';
const PANEL = '#121316';
const CLIP = 'overflow-hidden text-ellipsis whitespace-nowrap';

const CHIPS: [RoomFilter, string][] = [
  ['all', 'All'],
  ['rooms', 'Rooms'],
  ['holders', 'Holders'],
  ['companies', 'Companies'],
  ['spaces', 'Spaces'],
  ['bapps', 'bApps'],
];

/** Chips wrap onto more lines if more are added: no sideways scrolling, nothing hidden. */
export const RoomFilterChips = ({
  value,
  onChange,
  companies = false,
}: {
  value: RoomFilter;
  onChange: (f: RoomFilter) => void;
  /** Show Companies (the person belongs to a registered company's room, or it is the chip picked). */
  companies?: boolean;
}) => (
  <div className="w-full max-w-full px-4 pt-3 pb-2">
    <div className="flex flex-wrap gap-2" role="tablist">
      {CHIPS.filter(([k]) => k !== 'companies' || companies || value === 'companies').map(([k, label]) => (
        <button
          key={k}
          role="tab"
          aria-selected={value === k}
          onClick={() => onChange(k)}
          className="shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold"
          style={
            value === k
              ? { background: GOLD, color: '#1a1300' }
              : { background: PANEL, color: '#fff', border: `1px solid ${LINE}` }
          }
        >
          {label}
        </button>
      ))}
    </div>
  </div>
);

export interface SpaceRoomItem {
  key: string;
  ticker: string;
  title: string;
}

export const SpacesRoomList = ({
  client,
  me,
  items,
  onOpen,
  quiet = false,
}: {
  client: BchatClient;
  me: string;
  items: SpaceRoomItem[];
  onOpen: (key: string) => void;
  /** Under All: show only live Spaces, with no empty or loading notes. */
  quiet?: boolean;
}) => {
  const states = useRoomSpaces(
    client,
    items.map((i) => i.ticker),
    me,
    true,
  );
  if (quiet && (items.length === 0 || !states)) return null;
  if (items.length === 0)
    return (
      <p className="px-4 pt-4 text-xs" style={{ color: MUTED }}>
        Spaces happen in token rooms. Join a token room to see its spaces here.
      </p>
    );
  if (!states)
    return (
      <div className="text-center text-xs pt-10" style={{ color: MUTED }}>
        Checking your rooms for spaces…
      </div>
    );
  const rows = roomsWithSpaces(items.filter((i) => states[i.ticker]).map((i) => ({ ...i, state: states[i.ticker] })));
  return (
    <>
      {rows.length === 0 && !quiet && (
        <p className="px-4 pt-4 text-xs" style={{ color: MUTED }}>
          No spaces on in your rooms right now. This list refreshes every 30 seconds.
        </p>
      )}
      <ul className="w-full">
        {rows.map(({ key, title, state }) => (
          <li key={key}>
            <button
              onClick={() => onOpen(key)}
              className="w-full flex items-center gap-3 px-4 py-[10px] text-left active:bg-[#111]"
              style={{ borderBottom: `1px solid ${LINE}` }}
            >
              <span
                className="h-10 w-10 shrink-0 rounded-full flex items-center justify-center"
                style={{ background: '#D92D20' }}
              >
                <Radio size={18} color="#fff" />
              </span>
              <span className="flex-1 min-w-0">
                <span className="flex items-center gap-2 min-w-0">
                  <span className={`text-[15px] font-semibold text-white ${CLIP}`}>{state.space?.title || title}</span>
                  <span
                    className="shrink-0 rounded px-1 py-[1px] text-[9px] font-bold tracking-wide"
                    style={{ background: '#D92D20', color: '#fff' }}
                  >
                    LIVE
                  </span>
                </span>
                <span className={`block text-[12px] ${CLIP}`} style={{ color: MUTED }}>
                  {title} ·{' '}
                  {stageOf(state)
                    .slice(0, 2)
                    .map((p) => `$${p.handle}`)
                    .join(', ')}{' '}
                  · {audienceLine(audienceCount(state))}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {items.length > MAX_ROOMS && (
        <p className="px-4 pt-3 text-[11px]" style={{ color: MUTED }}>
          Checked your {MAX_ROOMS} most recent token rooms.
        </p>
      )}
    </>
  );
};
