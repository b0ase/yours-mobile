import { describe, expect, test } from 'bun:test';
import { classifyRoom, gatedRoomTitle, holdersLabel, inFilter, plainRoomName, titleNamesToken } from './roomClass';
import type { ChatRoom } from './messages';

const room = (over: Partial<ChatRoom>): ChatRoom => ({ id: 'x', ticker: 'X', name: null, ...over });
const gate = { key: 'bsv21:' + 'a'.repeat(64) + '_0', symbol: 'BOASE', dec: 0, minAmountRaw: '1' };

describe('classifyRoom', () => {
  test('an open, listed room is a public room', () => {
    const r = room({ metadata: { kind: 'open', open: { visibility: 'public' } } });
    expect(classifyRoom(r)).toEqual({ kind: 'room', visibility: 'public', symbol: null });
  });

  test('an open room with an open, discoverable policy is public', () => {
    const r = room({
      metadata: { kind: 'open', open: { visibility: 'public' }, policy: { join_mode: 'open', discoverable: true } },
    });
    expect(classifyRoom(r).visibility).toBe('public');
  });

  test('invite-only, closed, unlisted or closed-policy open rooms are private rooms', () => {
    const invite = room({ metadata: { kind: 'open', open: { visibility: 'invite' } } });
    const closed = room({
      metadata: { kind: 'open', open: { visibility: 'public', closed_at: '2026-12-01T00:00:00Z' } },
    });
    const unlisted = room({ metadata: { kind: 'open', open: {}, policy: { join_mode: 'open', discoverable: false } } });
    const shut = room({ metadata: { kind: 'open', open: {}, policy: { join_mode: 'closed' } } });
    for (const r of [invite, closed, unlisted, shut])
      expect(classifyRoom(r)).toEqual({ kind: 'room', visibility: 'private', symbol: null });
  });

  test('a token-gated room is a holders room, even when it is also an open room', () => {
    expect(classifyRoom(room({ metadata: { kind: 'token-gate', tokenGate: gate } }))).toEqual({
      kind: 'holders',
      visibility: 'private',
      symbol: 'BOASE',
    });
    expect(
      classifyRoom(room({ metadata: { kind: 'open', open: { visibility: 'public' }, tokenGate: gate } })).kind,
    ).toBe('holders');
  });

  test('join_mode token or kind token-gate without a usable gate is still holders, with no symbol', () => {
    expect(classifyRoom(room({ metadata: { policy: { join_mode: 'token' } } }))).toEqual({
      kind: 'holders',
      visibility: 'private',
      symbol: null,
    });
    expect(classifyRoom(room({ metadata: { kind: 'token-gate', tokenGate: { key: '' } } })).kind).toBe('holders');
  });

  test('a gate with no symbol reads TOKEN; a $ on the symbol is dropped', () => {
    expect(classifyRoom(room({ metadata: { tokenGate: { key: 'bsv21:abc_0' } } })).symbol).toBe('TOKEN');
    expect(classifyRoom(room({ metadata: { tokenGate: { key: 'bsv21:abc_0', symbol: '$vex' } } })).symbol).toBe('vex');
  });

  test('a token room with two holders is not a DM (the server files token rooms by headcount)', () => {
    const r = room({ list_kind: 'message', party_count: 2, metadata: { kind: 'token-gate', tokenGate: gate } });
    expect(classifyRoom(r).kind).toBe('holders');
  });

  test('an open room with two members is not a DM', () => {
    const r = room({
      list_kind: 'message',
      party_count: 2,
      metadata: { kind: 'open', open: { visibility: 'public' } },
    });
    expect(classifyRoom(r).kind).toBe('room');
  });

  test("the server's company pile wins", () => {
    expect(classifyRoom(room({ list_kind: 'company', metadata: { tokenGate: gate } })).kind).toBe('company');
    expect(classifyRoom(room({ list_kind: 'company' })).kind).toBe('company');
  });

  test('1:1s are DMs: list_kind message, kind direct, or a ↔ name on an older server', () => {
    expect(classifyRoom(room({ list_kind: 'message', party_count: 2 })).kind).toBe('dm');
    expect(classifyRoom(room({ metadata: { kind: 'direct' } })).kind).toBe('dm');
    expect(classifyRoom(room({ name: '$a ↔ $b' })).kind).toBe('dm');
    // With list_kind present the name is not consulted.
    expect(classifyRoom(room({ list_kind: 'group', name: '$a ↔ $b', party_count: 3 })).kind).toBe('room');
  });

  test('group, board and deal rooms you were added to are private rooms', () => {
    expect(classifyRoom(room({ list_kind: 'group', party_count: 4, metadata: { kind: 'deal' } }))).toEqual({
      kind: 'room',
      visibility: 'private',
      symbol: null,
    });
    expect(classifyRoom(room({ list_kind: 'message', party_count: 3 })).kind).toBe('room');
  });

  test('missing or junk input is a private room, never a throw', () => {
    expect(classifyRoom(null).kind).toBe('room');
    expect(classifyRoom(room({ metadata: null })).visibility).toBe('private');
    expect(
      classifyRoom(room({ metadata: { tokenGate: 'nope', policy: 7 } as unknown as Record<string, unknown> })).kind,
    ).toBe('room');
  });
});

describe('names', () => {
  test('public room names are plain, never $NAME', () => {
    expect(plainRoomName('$LOUNGE', 'LOUNGE')).toBe('LOUNGE');
    expect(plainRoomName('Builders', 'BUILD')).toBe('Builders');
    expect(plainRoomName(null, 'FROGS')).toBe('FROGS');
    expect(plainRoomName('  ', '$FROGS')).toBe('FROGS');
  });

  test('a gated room is titled by its own name, "$X" when named after its token (RB, 6 Dec 2026)', () => {
    expect(gatedRoomTitle(null, 'BOASE')).toBe('$BOASE');
    expect(gatedRoomTitle('$BOASE', 'BOASE')).toBe('$BOASE');
    // The $BWXTEST room bit-sign stores as "BWXTEST": one row, "$BWXTEST", never "$BWXTEST holders".
    expect(gatedRoomTitle('BWXTEST', 'BWXTEST')).toBe('$BWXTEST');
    // Case is kept: personal tokens are lower-case.
    expect(gatedRoomTitle('BOASE', '$boase')).toBe('$boase');
    // The server's older default name.
    expect(gatedRoomTitle('$BOASE holders', 'BOASE')).toBe('$BOASE');
  });

  test('a gated room with a name of its own keeps it; the chip says who it is for', () => {
    expect(gatedRoomTitle('ASSAULT', 'TERRORNODE')).toBe('ASSAULT');
    expect(holdersLabel('TERRORNODE')).toBe('Holders of $TERRORNODE');
    expect(holdersLabel('$boase')).toBe('Holders of $boase');
    expect(titleNamesToken('ASSAULT', 'TERRORNODE')).toBe(false);
    expect(titleNamesToken('$BWXTEST', 'BWXTEST')).toBe(true);
    expect(titleNamesToken('$boase ✓', 'boase')).toBe(true);
  });

  test('no title says "holders" or calls the room a token', () => {
    for (const t of [gatedRoomTitle(null, 'X'), gatedRoomTitle('$X holders', 'X'), gatedRoomTitle('X', 'X')])
      expect(t).not.toMatch(/holders|token/i);
  });
});

describe('inFilter', () => {
  const pub = classifyRoom(room({ metadata: { kind: 'open', open: { visibility: 'public' } } }));
  const hold = classifyRoom(room({ metadata: { tokenGate: gate } }));
  const co = classifyRoom(room({ list_kind: 'company' }));
  const dm = classifyRoom(room({ list_kind: 'message', party_count: 2 }));

  test('All shows every room class but DMs (they live in the DMs switch)', () => {
    expect([pub, hold, co].every((c) => inFilter(c, 'all'))).toBe(true);
    expect(inFilter(dm, 'all')).toBe(false);
  });

  test('Rooms, Holders and Companies each show only their own class', () => {
    expect(inFilter(pub, 'rooms')).toBe(true);
    expect(inFilter(hold, 'rooms')).toBe(false);
    expect(inFilter(hold, 'holders')).toBe(true);
    expect(inFilter(pub, 'holders')).toBe(false);
    expect(inFilter(co, 'companies')).toBe(true);
    expect(inFilter(co, 'rooms')).toBe(false);
    expect(inFilter(dm, 'rooms')).toBe(false);
  });
});
