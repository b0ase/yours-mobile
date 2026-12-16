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

  test('an expired offer that cannot be spent back goes back in the token basket and is forgotten', async () => {
    const store = memStore([res('old', 100), res('live', 10_000)]);
    const calls: unknown[] = [];
    await releaseExpired(
      ctxWith(async (a) => calls.push(a)),
      store,
      5_000,
    );
    expect([...store.m.keys()]).toEqual(['live']);
    const a = calls[0] as {
      outputs: { outputIndex: number; protocol: string; insertionRemittance: { basket: string } }[];
    };
    expect(a.outputs[0]).toMatchObject({ outputIndex: 1, protocol: 'basket insertion' });
    expect(a.outputs[0].insertionRemittance.basket).toBeTruthy();
  });

  test('expiry: already spent (the buyer completed) just ends the reservation; other failures keep it', async () => {
    const spent = memStore([res('r1', 100)]);
    await releaseExpired(
      ctxWith(async () => Promise.reject(new Error('output already spent'))),
      spent,
      5_000,
    );
    expect(spent.m.size).toBe(0);
    const offline = memStore([res('r1', 100)]);
    await releaseExpired(
      ctxWith(async () => Promise.reject(new Error('offline'))),
      offline,
      5_000,
    );
    expect(offline.m.size).toBe(1);
  });
});
