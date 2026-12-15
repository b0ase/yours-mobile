import { describe, expect, test } from 'bun:test';
import { IN_FLIGHT_MS, makeSentLedger, sentKey } from './sentOnce';

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('business-agent sends go out once (b-Aware 963)', () => {
  const key = sentKey('refund', 'Shop', 'ord1');

  test('a refund broadcast whose record failed refuses a second send, and keeps its txid for the retry', () => {
    const l = makeSentLedger(memStore());
    l.begin(key);
    l.sent(key, 'ab'.repeat(32));
    expect(() => l.begin(key)).toThrow(/already went out.*won't be sent again/);
    expect(l.held(key)).toEqual({ txid: 'ab'.repeat(32) });
    // The record lands: a new send is possible again (the server now says refunded, so refundCheck refuses it).
    l.clear(key);
    expect(l.held(key)).toBeNull();
  });

  test('the note survives a reload (a new ledger over the same storage)', () => {
    const st = memStore();
    makeSentLedger(st).sent(key, 'cd'.repeat(32));
    expect(makeSentLedger(st).held(key)).toEqual({ txid: 'cd'.repeat(32) });
  });

  test('a send still going out blocks a second tap, then lapses after IN_FLIGHT_MS', () => {
    let t = 1000;
    const l = makeSentLedger(memStore(), () => t);
    l.begin(key);
    expect(() => l.begin(key)).toThrow(/still going out/);
    t += IN_FLIGHT_MS + 1;
    expect(l.held(key)).toBeNull();
    l.begin(key);
  });

  test('a send that did not go out is cleared at once; orders and kinds are separate', () => {
    const l = makeSentLedger(memStore());
    l.begin(key);
    l.clear(key);
    l.begin(key);
    expect(l.held(sentKey('pay', 'shop', 'ord1'))).toBeNull();
    expect(l.held(sentKey('refund', 'SHOP', 'ord1'))).toEqual({ inFlight: true });
    expect(l.held(sentKey('refund', 'shop', 'ord2'))).toBeNull();
  });

  test('without storage it still guards the session', () => {
    const l = makeSentLedger(null);
    l.sent(key, 'ef'.repeat(32));
    expect(() => l.begin(key)).toThrow(/already went out/);
  });
});
