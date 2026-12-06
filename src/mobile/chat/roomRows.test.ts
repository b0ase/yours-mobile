import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { oneRowPerRoom } from './roomRows';
import { gatedRoomTitle } from './roomClass';

// RB, 6 Dec 2026: "there's a $BWXTEST room and a $BWXTEST holders room. That's already wrong. There should be one room".
type Room = { ticker: string; name: string };
type Tok = { ticker: string | null; symbol: string };
const get = {
  room: (r: Room) => r.ticker,
  token: (t: Tok) => t.ticker,
  browse: (b: Room) => b.ticker,
};
const none = { open: [] as Room[], locked: [] as Room[], mine: [] as Tok[], other: [] as Tok[], browse: [] as Room[] };

describe('oneRowPerRoom', () => {
  test('a gated room I am in shows once, not again as a token row', () => {
    const r = oneRowPerRoom(
      {
        ...none,
        open: [{ ticker: 'BWXTEST', name: 'BWXTEST' }],
        mine: [{ ticker: 'BWXTEST', symbol: 'BWXTEST' }],
      },
      get,
    );
    expect(r.open).toHaveLength(1);
    expect(r.mine).toHaveLength(0);
  });
  test('a public gated room is not offered to join again when its token row is listed', () => {
    const r = oneRowPerRoom(
      {
        ...none,
        other: [{ ticker: 'FILM', symbol: 'FILM' }],
        browse: [
          { ticker: '$film', name: 'Film club' },
          { ticker: 'OTHER', name: 'Other' },
        ],
      },
      get,
    );
    expect(r.other).toHaveLength(1);
    expect(r.browse.map((b) => b.ticker)).toEqual(['OTHER']);
  });
  test('a locked card wins over a token row for the same room; a token with no room yet stays', () => {
    const r = oneRowPerRoom(
      {
        ...none,
        locked: [{ ticker: 'ASSAULT', name: 'Assault' }],
        mine: [
          { ticker: 'ASSAULT', symbol: 'TERRORNODE' },
          { ticker: null, symbol: 'NEW' },
        ],
      },
      get,
    );
    expect(r.locked).toHaveLength(1);
    expect(r.mine).toEqual([{ ticker: null, symbol: 'NEW' }]);
  });
  test('different rooms all stay, in order', () => {
    const r = oneRowPerRoom(
      {
        ...none,
        open: [
          { ticker: 'A', name: 'A' },
          { ticker: 'B', name: 'B' },
        ],
        browse: [{ ticker: 'C', name: 'C' }],
      },
      get,
    );
    expect(r.open.map((x) => x.ticker)).toEqual(['A', 'B']);
    expect(r.browse.map((x) => x.ticker)).toEqual(['C']);
  });
  test('a gated room is titled by its own name, never "$X holders"', () => {
    expect(gatedRoomTitle('BWXTEST', 'BWXTEST')).toBe('$BWXTEST');
    expect(gatedRoomTitle('BWXTEST HOLDERS', 'BWXTEST')).toBe('$BWXTEST');
    expect(gatedRoomTitle('Film club', 'FILM')).toBe('Film club');
  });
});

describe('Chat list source: no paid room rows', () => {
  const page = readFileSync(new URL('../tabs/ChatPage.tsx', import.meta.url), 'utf8');
  test('no "Set up your room" rows and no price in the list', () => {
    expect(page).not.toContain('SetupRoomRow');
    expect(page).not.toContain('Set up your room');
    expect(page).not.toMatch(/useRoomSetup\(/);
  });
  test('every list goes through oneRowPerRoom', () => {
    expect(page).toContain('oneRowPerRoom(');
  });
});
