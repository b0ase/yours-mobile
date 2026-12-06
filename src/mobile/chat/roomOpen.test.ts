import { describe, expect, it } from 'bun:test';
import { ChatApiError } from './api';
import type { ChatRoom } from './messages';
import { opensAtOnce, openTokenRoom } from './roomOpen';
import type { TokenRoomEntry } from './tokenRooms';

const KEY = 'bsv21:2814d5778b49dd32a349e8b791a896b381097d3f485ceeaeb9070d59ce0ff26c_0';
const gate = { key: KEY, symbol: 'BWXTEST', dec: 0, minRaw: '1' };
const holding = { kind: 'bsv21' as const, id: KEY.slice(6), symbol: 'BWXTEST', dec: 0, amountRaw: '0' };
const room = (extra: Partial<ChatRoom> = {}): ChatRoom => ({
  id: 'BWXTEST',
  ticker: 'BWXTEST',
  name: null,
  party_count: 1,
  ...extra,
});
const entry = (over: Partial<TokenRoomEntry> = {}): TokenRoomEntry => ({
  key: KEY,
  holding,
  status: 'member',
  room: room(),
  gate,
  members: 1,
  ...over,
});
/** A wallet whose storage never answers (the account still moving its records to this device). */
const stuck = () => new Promise<never>(() => {});
const noStart = () => Promise.reject(new Error('startRoom should not be called'));

describe('openTokenRoom', () => {
  it("opens a room I'm already in without waiting on proveHoldings", async () => {
    let proved = 0;
    const res = await openTokenRoom(entry(), {
      prove: () => {
        proved++;
        return stuck();
      },
      startRoom: noStart,
      me: 'boase',
      ownToken: false,
      proveWaitMs: 60_000,
    });
    expect(res).toEqual({ kind: 'open', room: room() });
    await Promise.resolve();
    expect(proved).toBe(1); // still proved, in the background
  });

  it('opens my own gated room (wallet shows 0 tokens) at once', async () => {
    const mine = entry({ status: 'join', room: room({ created_by_handle: 'boase' }) });
    const res = await openTokenRoom(mine, {
      prove: stuck,
      startRoom: noStart,
      me: '$boase',
      ownToken: false,
      proveWaitMs: 60_000,
    });
    expect(res.kind).toBe('open');
  });

  it('opens the room for my own unindexed token instead of waiting in the list', async () => {
    const res = await openTokenRoom(entry({ status: 'join' }), {
      prove: stuck,
      startRoom: () => Promise.reject(new ChatApiError('That is not a BSV-21 token.', 404)),
      me: 'boase',
      ownToken: true,
      proveWaitMs: 60_000,
    });
    expect(res).toEqual({ kind: 'open', room: room() });
  });

  it("gives up on a stuck proof after the wait and lets bit-sign's gate decide", async () => {
    let started = '';
    const t0 = Date.now();
    const res = await openTokenRoom(entry({ status: 'start', room: null }), {
      prove: stuck,
      startRoom: (k) => {
        started = k;
        return Promise.resolve('NEWROOM');
      },
      me: 'alice',
      ownToken: false,
      proveWaitMs: 30,
    });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(started).toBe(KEY);
    expect(res).toEqual({ kind: 'open', room: { id: 'NEWROOM', ticker: 'NEWROOM', name: null, party_count: 1 } });
  });

  it("keeps waiting for someone else's token the indexer doesn't know yet", async () => {
    const res = await openTokenRoom(entry({ status: 'start', room: null }), {
      prove: () => Promise.resolve(1),
      startRoom: () => Promise.reject(new ChatApiError('That is not a BSV-21 token.', 404)),
      me: 'alice',
      ownToken: false,
    });
    expect(res).toEqual({ kind: 'indexing' });
  });

  it('a failing proof is not fatal, and a gate refusal comes back as an error', async () => {
    const refusal = new ChatApiError('Hold 1 BWXTEST', 403, { token_gated: true });
    const res = await openTokenRoom(entry({ status: 'start', room: null }), {
      prove: () => Promise.reject(new Error('wallet locked')),
      startRoom: () => Promise.reject(refusal),
      me: 'alice',
      ownToken: false,
    });
    expect(res).toEqual({ kind: 'error', error: refusal });
  });
});

describe('opensAtOnce', () => {
  it("is false for someone else's room I haven't joined", () => {
    expect(opensAtOnce(entry({ status: 'join', room: room({ created_by_handle: 'bob' }) }), 'alice', false)).toBe(
      false,
    );
  });
  it('is false with no room to open', () => {
    expect(opensAtOnce(entry({ status: 'start', room: null }), 'boase', true)).toBe(false);
  });
});
