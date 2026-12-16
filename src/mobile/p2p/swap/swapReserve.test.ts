import { describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { releaseExpired, releaseSwap, type ReservationStore, type SwapReservation } from './swapActions';

const res = (ref: string, expiresAt: number): SwapReservation => ({
  ref,
  outpoint: `${'ab'.repeat(32)}.1`,
  tokenId: `${'cd'.repeat(32)}_0`,
  beef: '0100',
  ci: '{"protocolID":[1,"x"],"keyID":"k"}',
  expiresAt,
  at: 0,
});
const memStore = (rs: SwapReservation[]): ReservationStore & { m: Map<string, SwapReservation> } => {
  const m = new Map(rs.map((r) => [r.ref, r]));
  return {
    m,
    list: async () => [...m.values()],
    put: async (r) => void m.set(r.ref, r),
    drop: async (ref) => void m.delete(ref),
  };
};
const ctxWith = (internalize: (a: unknown) => Promise<unknown>) =>
  ({ wallet: { internalizeAction: internalize } }) as unknown as OneSatContext;

describe('offer reservations (reject / counter / expiry void the held token output)', () => {
  // A wallet that cannot spend the held output (no token indexer here): the spend-back of b-Aware 933 fails.
  test('a voided offer that cannot be spent back stays held, so Withdraw or expiry can retry', async () => {
    const store = memStore([res('r1', 9e15)]);
    const calls: unknown[] = [];
    expect(
      await releaseSwap(
        ctxWith(async (a) => calls.push(a)),
        store,
        'r1',
      ),
    ).toBe(false);
    // Not quietly put back in the basket: that would leave the signed half good.
    expect(calls).toEqual([]);
    expect(store.m.size).toBe(1);
  });

  test('unknown ref releases nothing', async () => {
    expect(
      await releaseSwap(
        ctxWith(async () => undefined),
        memStore([]),
        'nope',
      ),
    ).toBe(false);
  });

  test('an expired offer that cannot be spent back stays held for the next sweep (review of #702)', async () => {
    const store = memStore([res('old', 100), res('live', 10_000)]);
    const calls: unknown[] = [];
    await releaseExpired(
      ctxWith(async (a) => calls.push(a)),
      store,
      5_000,
    );
    // Not put back in the basket: that would leave the signed half good.
    expect(calls).toEqual([]);
    expect([...store.m.keys()].sort()).toEqual(['live', 'old']);
  });
});
