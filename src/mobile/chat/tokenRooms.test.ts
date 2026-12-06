import { describe, expect, test } from 'bun:test';
import type { ChatRoom } from './messages';
import {
  amountLabel,
  roomHoldLine,
  atLeast,
  buildTokenRoomList,
  holdingFromLookup,
  parseSpaceStart,
  spaceStartLine,
  defaultMinRaw,
  derivationOf,
  formatRaw,
  gateOfRoom,
  holdLine,
  parseGateRefusal,
  parseInvitee,
  parseLookup,
  lookupForRoom,
  parseTokenKey,
  pickRoomForToken,
  tokenKey,
  uniqueDerivations,
  type Holding,
} from './tokenRooms';

const T = 'b'.repeat(64);
const FILM = `${T}_0`;
const COLL = `${'c'.repeat(64)}_1`;

const film = (raw: string): Holding => ({ kind: 'bsv21', id: FILM, symbol: 'FILM', dec: 2, amountRaw: raw });
const punks = (n: number): Holding => ({ kind: 'coll', id: COLL, symbol: 'Punks', dec: 0, amountRaw: String(n) });
const filmRoom = (minRaw = '100', extra: Partial<ChatRoom> = {}): ChatRoom => ({
  id: 'r1',
  ticker: 'FILM',
  name: 'Film holders',
  party_count: 4,
  metadata: { kind: 'token-gate', tokenGate: { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, minAmountRaw: minRaw } },
  ...extra,
});
const dm: ChatRoom = { id: 'd1', ticker: 'DM1', name: '$a ↔ $b', party_count: 2 };

describe('keys', () => {
  test('normalises outpoints', () => {
    expect(tokenKey('bsv21', `${T.toUpperCase()}.0`)).toBe(`bsv21:${FILM}`);
    expect(parseTokenKey(`coll:${COLL}`)).toEqual({ kind: 'coll', id: COLL });
    expect(parseTokenKey('bsv20:FILM')).toBeNull();
    expect(tokenKey('bsv21', 'nope')).toBeNull();
  });
});

describe('holding parsing', () => {
  test('amounts are exact', () => {
    expect(formatRaw('150', 2)).toBe('1.5');
    expect(formatRaw('100', 2)).toBe('1');
    expect(formatRaw('5', 3)).toBe('0.005');
    expect(defaultMinRaw(8)).toBe('100000000');
    expect(atLeast('9007199254740993', '9007199254740993')).toBe(true);
    expect(atLeast('9007199254740992', '9007199254740993')).toBe(false);
    expect(atLeast('garbage', '1')).toBe(false);
  });
  test('room hold line: grouped digits, no repeated ticker', () => {
    const gate = { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 0, minRaw: '1' };
    expect(roomHoldLine(1, '1000000', gate)).toBe('1 holder · you hold 1,000,000');
    expect(roomHoldLine(1234, '250', { ...gate, dec: 2 })).toBe('1,234 holders · you hold 2.5');
    expect(roomHoldLine(3, '2', { ...gate, key: 'coll:x' })).toBe('3 holders · you hold 2 items');
  });
  test('labels', () => {
    const gate = { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, minRaw: '100' };
    expect(amountLabel('250', gate)).toBe('2.5 $FILM');
    expect(holdLine(gate)).toBe('Hold 1 $FILM to join');
    expect(holdLine({ key: `coll:${COLL}`, symbol: 'Punks', dec: 0, minRaw: '1' })).toBe(
      'Hold 1 item from Punks to join',
    );
  });
  test('gate from room metadata', () => {
    expect(gateOfRoom(filmRoom())).toEqual({ key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, minRaw: '100' });
    expect(gateOfRoom(dm)).toBeNull();
  });
  test('derivations from customInstructions', () => {
    const ci = JSON.stringify({
      id: FILM,
      amt: '5',
      protocolID: [0, 'onesat'],
      keyID: `${FILM}-1`,
      counterparty: 'self',
    });
    expect(derivationOf(ci)).toEqual({ protocolID: [0, 'onesat'], keyID: `${FILM}-1`, counterparty: 'self' });
    expect(derivationOf(JSON.stringify({ id: FILM, amt: '5' }))).toBeNull();
    expect(derivationOf('not json')).toBeNull();
    const d = derivationOf(ci);
    expect(uniqueDerivations([d, d, null])).toHaveLength(1);
  });
});

describe('gate decisions the list makes', () => {
  test('token rooms only: DMs never show', () => {
    expect(buildTokenRoomList([], [dm, filmRoom()])).toEqual([]);
  });
  test('held at or above the minimum → member room shows with holding', () => {
    const [e] = buildTokenRoomList([film('100')], [filmRoom()]);
    expect(e.status).toBe('member');
    expect(e.room?.ticker).toBe('FILM');
    expect(e.members).toBe(4);
  });
  test('below the room minimum → room disappears', () => {
    expect(buildTokenRoomList([film('99')], [filmRoom('100')])).toEqual([]);
  });
  test('sold → room disappears even though bChat still lists it', () => {
    expect(buildTokenRoomList([], [filmRoom()])).toEqual([]);
  });
  test("creator's own room shows even when this wallet can't see the tokens", () => {
    const mine = filmRoom('100', { created_by_handle: 'boase' });
    const [e] = buildTokenRoomList([], [mine], {}, '$Boase');
    expect(e.status).toBe('member');
    expect(e.room?.ticker).toBe('FILM');
    expect(e.holding.amountRaw).toBe('0');
    expect(roomHoldLine(4, '0', e.gate)).toBe('4 holders · your room');
    expect(buildTokenRoomList([film('5')], [mine], {}, 'boase')).toHaveLength(1);
    expect(buildTokenRoomList([], [mine], {}, 'someoneelse')).toEqual([]);
    expect(buildTokenRoomList([], [mine])).toEqual([]);
  });
  test('held, room exists, not a member → join', () => {
    const look = parseLookup({
      key: `bsv21:${FILM}`,
      room: { ticker: 'FILM', name: 'Film', members: 7 },
      gate: { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, min_raw: '100' },
      held_raw: '300',
      member: false,
    })!;
    const [e] = buildTokenRoomList([film('300')], [], { [look.key]: look });
    expect(e.status).toBe('join');
    expect(e.members).toBe(7);
  });
  test('held, no room yet → start (default minimum one whole token)', () => {
    expect(buildTokenRoomList([film('100')], [])[0].status).toBe('start');
    expect(buildTokenRoomList([film('50')], [])).toEqual([]);
  });
  test('collections: one item is enough by default', () => {
    expect(buildTokenRoomList([punks(1)], [])[0].gate.minRaw).toBe('1');
  });
  test('a room-specific minimum from lookup wins over the default', () => {
    const look = parseLookup({
      key: `bsv21:${FILM}`,
      room: { ticker: 'FILM', name: null, members: 2 },
      gate: { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, min_raw: '1000' },
    })!;
    expect(buildTokenRoomList([film('500')], [], { [look.key]: look })).toEqual([]);
  });
});

describe('several rooms on one token (rooms are not tokens)', () => {
  const gate = { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, minAmountRaw: '100' };
  // An open room a stranger gated on FILM first, before the issuer made theirs.
  const squat = filmRoom('100', {
    id: 's',
    ticker: 'FILMFANS',
    created_by_handle: 'mallory',
    created_at: '2026-01-01T00:00:00Z',
    metadata: { kind: 'open', tokenGate: gate },
  });
  const issuers = filmRoom('100', {
    id: 'i',
    ticker: 'FILMCLUB',
    created_by_handle: 'boase',
    created_at: '2026-06-01T00:00:00Z',
    metadata: { kind: 'open', tokenGate: gate, issuer: { address: '1x', kind: 'bsv21', handle: 'boase' } },
  });
  const tokens = filmRoom('100', { id: 't', created_at: '2026-03-01T00:00:00Z' });

  test("the issuer's room wins over an older stranger's", () => {
    expect(pickRoomForToken([squat, issuers])?.ticker).toBe('FILMCLUB');
    expect(pickRoomForToken([issuers, squat])?.ticker).toBe('FILMCLUB');
  });
  test("then the token's own room, then the oldest", () => {
    expect(pickRoomForToken([squat, tokens])?.ticker).toBe('FILM');
    const later = { ...squat, ticker: 'FILMLATE', created_at: '2026-02-01T00:00:00Z' };
    expect(pickRoomForToken([later, squat])?.ticker).toBe('FILMFANS');
    expect(pickRoomForToken([])).toBeNull();
  });
  test('an issuer claim on a room its claimant does not own does not count', () => {
    const fake = { ...squat, metadata: { ...(squat.metadata as object), issuer: { handle: 'boase' } } };
    expect(pickRoomForToken([fake, tokens])?.ticker).toBe('FILM');
  });
  test("bit-sign's pick comes first, so the list matches the lookup", () => {
    expect(pickRoomForToken([squat, issuers, tokens], 'filmfans')?.ticker).toBe('FILMFANS');
  });
  test("another room's lookup lends only the balance, never its charge or issuer", () => {
    const look = parseLookup({
      key: `bsv21:${FILM}`,
      room: { ticker: 'FILMCLUB', name: null, members: 2 },
      held_raw: '300',
      spend: { amount_raw: '5', per: 'message', to: 'issuer' },
      issuer: { address: '1x', handle: 'boase', claimed: true },
      you_are_issuer: true,
    })!;
    expect(lookupForRoom(look, '$filmclub')).toBe(look);
    expect(lookupForRoom(look, 'FILMFANS')).toEqual({ key: look.key, room: null, heldRaw: '300' });
    expect(lookupForRoom(null, 'FILM')).toBeNull();
  });
  test('the Chat list shows one entry per token, picked the same way', () => {
    const list = buildTokenRoomList([film('100')], [squat, issuers]);
    expect(list).toHaveLength(1);
    expect(list[0].room?.ticker).toBe('FILMCLUB');
    // Owner of two rooms on the token, holding none: still one entry, the issuer-owned one.
    const mine = { ...squat, created_by_handle: 'boase' };
    const own = buildTokenRoomList([], [mine, issuers], {}, 'boase');
    expect(own.map((e) => e.room?.ticker)).toEqual(['FILMCLUB']);
  });
});

describe('UI state from server refusals', () => {
  test('a token_gated 403 becomes the locked screen', () => {
    const r = parseGateRefusal({
      error: 'Hold 1 $FILM to join',
      token_gated: true,
      gate: { key: `bsv21:${FILM}`, symbol: 'FILM', dec: 2, min_raw: '100', min: '1' },
      held_raw: '0',
      room: { ticker: 'FILM', name: 'Film', members: 3 },
    });
    expect(r?.message).toBe('Hold 1 $FILM to join');
    expect(r?.gate.minRaw).toBe('100');
    expect(r?.room?.members).toBe(3);
  });
  test('other 403s are not lock screens', () => {
    expect(parseGateRefusal({ error: 'Not a member of this room' })).toBeNull();
    expect(parseGateRefusal(null)).toBeNull();
  });
  test('invitee input', () => {
    expect(parseInvitee('$Alice')).toEqual({ handle: 'alice' });
    expect(parseInvitee('1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).toEqual({
      address: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
    });
    expect(parseInvitee('not a handle!')).toBeNull();
  });
});

describe('space_start rule and server-checked holdings (15 Oct 2026)', () => {
  const gate = { key: `bsv21:${'a'.repeat(64)}_0`, symbol: 'MNEE', dec: 5, min_raw: '1', min: '0.00001' };
  test('space_start text is shown as-is, with its label', () => {
    const look = parseLookup({
      key: gate.key,
      room: null,
      space_start: { mode: 'any', value: null, text: 'Anyone in the room.', need_raw: null },
    });
    expect(look?.spaceStart?.text).toBe('Anyone in the room.');
    expect(spaceStartLine(look?.spaceStart)).toBe('Starting a Space: Anyone in the room.');
    expect(parseLookup({ key: gate.key, room: null })?.spaceStart).toBeNull();
    expect(parseSpaceStart({ mode: 'pct', text: '  ' })).toBeNull();
    expect(spaceStartLine(null)).toBeNull();
  });
  test('a balance only bit-sign sees (MNEE) becomes a holding', () => {
    const look = parseLookup({ key: gate.key, room: null, gate, held_raw: '250000' });
    expect(holdingFromLookup(look)).toEqual({
      kind: 'bsv21',
      id: `${'a'.repeat(64)}_0`,
      symbol: 'MNEE',
      dec: 5,
      amountRaw: '250000',
    });
    expect(holdingFromLookup(parseLookup({ key: gate.key, room: null, gate, held_raw: '0' }))).toBeNull();
    expect(
      holdingFromLookup(parseLookup({ key: gate.key, room: null, gate, held_raw: null, member: true }))?.amountRaw,
    ).toBe('1');
    expect(holdingFromLookup(null)).toBeNull();
  });
});
