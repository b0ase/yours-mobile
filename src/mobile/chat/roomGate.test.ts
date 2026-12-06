import { describe, expect, it } from 'bun:test';
import {
  gateIconUrl,
  lacksGate,
  lockedForMe,
  lockedLine,
  ownsGatedRoom,
  roomBsv21Token,
  roomTokenGate,
  withSavedGate,
} from './roomGate';
import { whoCanEnterLine } from './tokenRooms';

const ID = 'd5ffbbfd8310dcb6763c7180b8dbc725b708d0ce990f93cd27d00ff24aa0de02_1';
const META = {
  kind: 'open',
  site: 'https://www.tokenblaster.lol',
  tokenGate: { key: `bsv21:${ID}`, kind: 'bsv21', symbol: 'TERRORNODE', dec: 0, minAmountRaw: '1' },
};

describe('roomGate', () => {
  it('reads the ASSAULT gate', () => {
    expect(roomTokenGate(META)).toEqual({ key: `bsv21:${ID}`, symbol: 'TERRORNODE', dec: 0, minRaw: '1' });
    expect(roomTokenGate({ kind: 'open' })).toBeNull();
    expect(roomTokenGate({ tokenGate: { key: 'nonsense' } })).toBeNull();
  });
  it('locks only on a known balance below the minimum', () => {
    const g = roomTokenGate(META)!;
    expect(lacksGate(g, '0')).toBe(true);
    expect(lacksGate(g, '1')).toBe(false);
    expect(lacksGate(g, null)).toBe(false);
    expect(lacksGate(g, undefined)).toBe(false);
    expect(lacksGate(null, '0')).toBe(false);
  });
  it('keeps the creator / issuer exemption', () => {
    const room = { metadata: META, created_by_handle: 'tokenblaster' };
    // Creator holding 0 sees and enters.
    expect(lockedForMe(room, '$TokenBlaster', '0')).toBeNull();
    // Another non-holder sees it locked.
    expect(lockedForMe(room, 'alice', '0')?.symbol).toBe('TERRORNODE');
    // A holder sees it.
    expect(lockedForMe(room, 'alice', '1')).toBeNull();
    // Claimed issuer or bit-sign's you_are_issuer holding 0 gets in.
    expect(lockedForMe(room, 'bob', '0', { issuer: { handle: 'bob', claimed: true } })).toBeNull();
    expect(lockedForMe(room, 'bob', '0', { issuer: { handle: 'bob', claimed: false } })).not.toBeNull();
    expect(lockedForMe(room, null, '0', { youAreIssuer: true })).toBeNull();
    expect(ownsGatedRoom({ created_by_handle: '' }, '', null)).toBe(false);
  });
  it("uses the lookup's issuer facts only for the room it describes", () => {
    // Several rooms may be gated on one token; the lookup names the one bit-sign picked.
    const theirs = { ticker: 'ALICECLUB', metadata: META, created_by_handle: 'alice' };
    const issuerLook = { youAreIssuer: true, issuer: { handle: 'bob', claimed: true }, room: { ticker: 'TERRORNODE' } };
    // In someone else's room the issuer is a guest like anyone: the room's owner sets who enters.
    expect(lockedForMe(theirs, 'bob', '0', issuerLook)?.symbol).toBe('TERRORNODE');
    expect(ownsGatedRoom(theirs, 'bob', issuerLook)).toBe(false);
    // The owner of that room still gets in.
    expect(lockedForMe(theirs, 'alice', '0', issuerLook)).toBeNull();
    // In the room the lookup describes, the issuer gets in (ticker compared without $ and case).
    const own = { ticker: 'TerrorNode', metadata: META, created_by_handle: 'bob' };
    expect(lockedForMe({ ...own, created_by_handle: 'x' }, 'bob', '0', issuerLook)).toBeNull();
    expect(ownsGatedRoom({ ticker: '$terrornode' }, 'carol', issuerLook)).toBe(true);
    // A lookup that names no room keeps the older behaviour.
    expect(ownsGatedRoom(theirs, 'bob', { issuer: { handle: 'bob', claimed: true } })).toBe(true);
  });
  it('says what to hold', () => {
    const g = roomTokenGate(META)!;
    expect(lockedLine(g, true)).toBe('Hold 1 $TERRORNODE to join · Play to earn');
    expect(lockedLine({ ...g, dec: 2, minRaw: '250' }, false)).toBe('Hold 2.5 $TERRORNODE to join');
  });
  it('uses the on-chain icon', () => {
    expect(gateIconUrl(roomTokenGate(META))).toBe(`https://ordfs.network/content/${ID.slice(0, 64)}_0`);
    expect(gateIconUrl(null)).toBeNull();
  });
});

// One room, free; its owner picks the token inside it (RB, 6 Dec 2026).
describe('roomBsv21Token: the token a room\'s "List on 1Sat" card is about', () => {
  it('a token row: its holding', () => {
    expect(roomBsv21Token({ kind: 'bsv21', id: ID, symbol: 'TERRORNODE' }, null)).toEqual({
      id: ID,
      symbol: 'TERRORNODE',
    });
  });
  it('a collection row: none', () => {
    expect(roomBsv21Token({ kind: 'coll', id: ID, symbol: 'Foxes' }, META)).toBeNull();
  });
  it('an open room its owner gated: the gate', () => {
    expect(roomBsv21Token(null, META)).toEqual({ id: ID, symbol: 'TERRORNODE' });
  });
  it('an open room without a gate, or gated on a collection: none', () => {
    expect(roomBsv21Token(null, { kind: 'open' })).toBeNull();
    expect(roomBsv21Token(undefined, { tokenGate: { ...META.tokenGate, key: `coll:${ID}` } })).toBeNull();
  });
});

describe('withSavedGate: the gate just saved shows at once', () => {
  it('sets a new gate without touching the rest', () => {
    const m = withSavedGate(
      { kind: 'open', site: 'x' },
      { key: `bsv21:${ID}`, symbol: 'FILM', dec: 0, minAmountRaw: '2' },
    );
    expect(m.kind).toBe('open');
    expect(m.site).toBe('x');
    expect(roomTokenGate(m)).toEqual({ key: `bsv21:${ID}`, symbol: 'FILM', dec: 0, minRaw: '2' });
  });
  it('the same token keeps its other fields (spend rule)', () => {
    const m = withSavedGate(
      { tokenGate: { ...META.tokenGate, spend: { per: 'message' } } },
      { key: `bsv21:${ID}`, symbol: 'TERRORNODE', dec: 0, minAmountRaw: '5' },
    );
    expect((m.tokenGate as { spend?: unknown; minAmountRaw: string }).spend).toEqual({ per: 'message' });
    expect((m.tokenGate as { minAmountRaw: string }).minAmountRaw).toBe('5');
  });
  it('null takes the gate off and leaves the input alone', () => {
    const m = withSavedGate(META, null);
    expect(roomTokenGate(m)).toBeNull();
    expect(roomTokenGate(META)).not.toBeNull();
  });
});

describe('whoCanEnterLine', () => {
  it('plain words, never a room "that is a token"', () => {
    expect(whoCanEnterLine(null)).toBe('Who can enter: anyone with the link');
    expect(whoCanEnterLine(roomTokenGate(META))).toBe('Who can enter: holders of 1 $TERRORNODE');
    expect(whoCanEnterLine({ key: `coll:${ID}`, symbol: 'Foxes', dec: 0, minRaw: '2' })).toBe(
      'Who can enter: holders of 2 items from Foxes',
    );
  });
});
