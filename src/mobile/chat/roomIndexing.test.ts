import { describe, expect, it } from 'bun:test';
import { ChatApiError } from './api';
import {
  INDEXING_FAST_MS,
  INDEXING_FAST_WINDOW_MS,
  INDEXING_SLOW_MS,
  indexingMessage,
  indexingRetryDelay,
  isNotYetIndexed,
  isOwnTokenKey,
  classifyRoomIndex,
  notIndexedLine,
  readRoomIndex,
  roomIndexPending,
} from './roomIndexing';
import type { OneSatContext } from '@1sat/actions';

describe('isNotYetIndexed', () => {
  it('treats an unknown token (404) as still indexing', () => {
    expect(isNotYetIndexed(new ChatApiError('That is not a BSV-21 token.', 404))).toBe(true);
  });
  it('treats an indexer that did not answer (502) as still indexing', () => {
    expect(
      isNotYetIndexed(new ChatApiError('Could not verify that holding: the 1Sat indexer did not answer.', 502)),
    ).toBe(true);
    expect(isNotYetIndexed(new ChatApiError('Bad gateway', 502))).toBe(false);
  });
  it('treats a plain 403 as indexing only for your own token', () => {
    const e = new ChatApiError('Hold at least 1 $X to open its room', 403, { error: 'x' });
    expect(isNotYetIndexed(e, { ownToken: true })).toBe(true);
    expect(isNotYetIndexed(e)).toBe(false);
  });
  it('keeps a structured gate refusal as a refusal', () => {
    const e = new ChatApiError('no', 403, { token_gated: true });
    expect(isNotYetIndexed(e, { ownToken: true })).toBe(false);
  });
  it('leaves genuine errors alone', () => {
    expect(isNotYetIndexed(new ChatApiError('boom', 500))).toBe(false);
    expect(isNotYetIndexed(new ChatApiError('auth', 401))).toBe(false);
    expect(isNotYetIndexed(new Error('network'))).toBe(false);
  });
});

describe('indexing retry', () => {
  it('retries every 5s for 3 minutes, then slowly', () => {
    expect(indexingRetryDelay(0)).toBe(INDEXING_FAST_MS);
    expect(indexingRetryDelay(INDEXING_FAST_WINDOW_MS - 1)).toBe(INDEXING_FAST_MS);
    expect(indexingRetryDelay(INDEXING_FAST_WINDOW_MS)).toBe(INDEXING_SLOW_MS);
  });
  it('changes the message after the fast window', () => {
    expect(indexingMessage(0)).toBe('Indexing your token… your room opens shortly');
    expect(indexingMessage(INDEXING_FAST_WINDOW_MS)).toMatch(/^Still indexing/);
  });
});

describe('isOwnTokenKey', () => {
  it('matches by normalised id', () => {
    const own = [{ tokenId: 'abc_0' }];
    expect(isOwnTokenKey('bsv21:abc_0', own)).toBe(true);
    expect(isOwnTokenKey('bsv21:abc.0', own)).toBe(true);
    expect(isOwnTokenKey('bsv21:def_0', own)).toBe(false);
  });
});

describe('open room indexing card (RB, 5 Dec 2026)', () => {
  const FEE = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
  const details = (isActive: boolean) => ({
    status: { fee_address: FEE, fee_per_output: 1000, is_active: isActive, balance: 0, min_funding: 10_000_000 },
  });

  it('active = nothing; inactive = the card with the overlay status', () => {
    expect(classifyRoomIndex(details(true))).toEqual({ kind: 'active' });
    const s = classifyRoomIndex(details(false));
    expect(s.kind).toBe('needs');
    expect(s.kind === 'needs' && s.status.feeAddress).toBe(FEE);
    expect(roomIndexPending(s)).toBe(true);
    expect(roomIndexPending({ kind: 'active' })).toBe(false);
  });

  it('1Sat says "token not found" (404) = missing: the line shows, nothing to pay', () => {
    const s = classifyRoomIndex(undefined, Object.assign(new Error('token not found'), { status: 404 }));
    expect(s).toEqual({ kind: 'missing' });
    expect(roomIndexPending(s)).toBe(true);
  });

  it('1Sat silent, failing or odd = unknown: show nothing', () => {
    for (const e of [new Error('Indexer status timed out'), Object.assign(new Error('x'), { status: 502 }), null]) {
      const s = classifyRoomIndex(undefined, e);
      expect(s).toEqual({ kind: 'unknown' });
      expect(roomIndexPending(s)).toBe(false);
    }
    expect(classifyRoomIndex({ status: {} })).toEqual({ kind: 'unknown' });
    expect(roomIndexPending(null)).toBe(false);
  });

  it('reads fresh (bypassing the client cache) with the normalised id', async () => {
    const calls: [string, unknown][] = [];
    const ctx = (fn: (id: string) => Promise<unknown>) =>
      ({
        services: {
          bsv21: {
            getTokenDetails: (id: string, o?: unknown) => {
              calls.push([id, o]);
              return fn(id);
            },
          },
        },
      }) as unknown as OneSatContext;
    expect(
      await readRoomIndex(
        ctx(async () => details(false)),
        'ab.0',
      ),
    ).toMatchObject({ kind: 'needs' });
    expect(calls[0]).toEqual(['ab_0', { fresh: true }]);
    expect(
      await readRoomIndex(
        ctx(() => Promise.reject(Object.assign(new Error('nf'), { status: 404 }))),
        'ab_0',
      ),
    ).toEqual({ kind: 'missing' });
    expect(
      await readRoomIndex(
        ctx(() => new Promise(() => undefined)),
        'ab_0',
        5,
      ),
    ).toEqual({ kind: 'unknown' });
    expect(await readRoomIndex({ services: {} } as unknown as OneSatContext, 'ab_0')).toEqual({ kind: 'unknown' });
  });

  it('says why to everyone but the issuer', () => {
    expect(notIndexedLine('BWXTEST')).toBe(
      "$BWXTEST isn't indexed yet: other wallets can't see it until the issuer pays its indexing deposit",
    );
  });
});
