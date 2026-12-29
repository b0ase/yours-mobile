import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { clockS, FREE_S, GONE_S, goneS, linkChanged, LOST_S, START_CLOCK, type Link } from './clock';
import { END_TEXT, paidClock, reduce, type CallState } from './machine';
import { decideMeterPayment, FIRST_PAYMENT_S, GRACE_S, recordPayment, startMeter, type RateCard } from './rateCard';
import { claimed, settled, startCharging, verdict } from './receipts';

const CARD: RateCard = { amount: 6, per: 'minute', asset: { kind: 'mnee', address: '1Me' } }; // 1 for ten seconds
const tx = (n: number) => n.toString(16).padStart(64, '0');
const between = (t: number, a: number, b: number) => t >= a && t < b;

/**
 * The callee's side, second by second, from their answer. `link(t)`: what their room says; `pays`: does the caller pay for
 * ten seconds more now? Nobody can pay from outside the room. When did it end for money, and how much was never paid?
 */
const run = (until: number, link: (t: number) => Link, pays: (paidToS: number, nowS: number) => boolean) => {
  let clock = linkChanged(START_CLOCK, link(0), null, 0);
  let c = startCharging(CARD);
  let n = 0;
  let together = 0;
  for (let t = 0; t < until; t++) {
    const paid = c.paidThroughS > 0;
    clock = linkChanged(clock, link(t), 0, t * 1000, { paid, grace: true });
    if (link(t) !== 'gone') together++;
    const s = clockS(clock, 0, t * 1000, paid);
    if (link(t) === 'here' && pays(c.paidThroughS, s)) c = settled(claimed(c, tx(++n), s), tx(n), 1, s);
    if (verdict(c, s) === 'end') return { ended: t, free: together - c.paidThroughS, paid: n, clock };
  }
  return { ended: 0, free: together - c.paidThroughS, paid: n, clock };
};
/** Pays five seconds before what is paid runs out. */
const honest = (paidToS: number, nowS: number) => nowS >= paidToS - 5;
const never = () => false;

describe('the money clock', () => {
  test('one honest drop of 45 s in a paid call: it goes on, and nothing is charged for it', () => {
    for (const drop of [
      (t: number): Link => (between(t, 60, 105) ? 'gone' : 'here'),
      // The connection is bad for a while before the room says they have gone.
      (t: number): Link => (between(t, 60, 75) ? 'lost' : between(t, 75, 105) ? 'gone' : 'here'),
    ]) {
      const { ended, paid, clock } = run(600, drop, honest);
      expect([ended, clock.goneMs + clock.lostMs]).toEqual([0, (45 + GRACE_S) * 1000]);
      expect(paid * 10).toBeLessThanOrEqual(600 - 45 + 10);
    }
  });
  const HERE = linkChanged(START_CLOCK, 'here', null, 0);
  const PAID = { paid: true };
  test('it stands still while one is gone, and goes on where it stood', () => {
    let k = linkChanged(HERE, 'gone', 0, 30_000, PAID);
    expect([clockS(k, 0, 30_000, true), clockS(k, 0, 80_000, true)]).toEqual([30, 30]);
    k = linkChanged(k, 'here', 0, 80_000, PAID);
    expect([clockS(k, 0, 80_000, true), clockS(k, 0, 90_000, true)]).toEqual([30, 40]);
  });
  test('a bad connection stops it for fifteen seconds in the whole call, as they may still hear', () => {
    let k = HERE;
    for (const at of [10_000, 30_000, 50_000]) {
      k = linkChanged(k, 'lost', 0, at, PAID);
      k = linkChanged(k, 'here', 0, at + 10_000, PAID);
    }
    expect([k.lostMs, k.goneMs, clockS(k, 0, 60_000, true)]).toEqual([LOST_S * 1000, 0, 60 - LOST_S]);
  });
  test('gone uses its own three minutes, and then it runs as normal', () => {
    const k = linkChanged(HERE, 'gone', 0, 10_000, PAID);
    expect(clockS(k, 0, (10 + FREE_S) * 1000, true)).toBe(10);
    expect(clockS(k, 0, (10 + FREE_S + 25) * 1000, true)).toBe(35);
  });
  test('until a payment is there, only the first wait for them is free', () => {
    expect(clockS(START_CLOCK, 0, 20_000, false)).toBe(0);
    let k = linkChanged(START_CLOCK, 'here', 0, 20_000);
    expect(clockS(k, 0, 25_000, false)).toBe(5);
    k = linkChanged(k, 'gone', 0, 25_000);
    expect(clockS(k, 0, 45_000, false)).toBe(25);
    k = linkChanged(k, 'here', 0, 45_000, { grace: true });
    expect([clockS(k, 0, 45_000, false), k.goneMs]).toEqual([25, 20_000]);
  });
  test('dropping in and out without paying: nothing is free but the first moments, however it is split', () => {
    const ways: ((t: number) => Link)[] = [
      (t) => (t % 61 < 59 ? 'lost' : t % 61 < 60 ? 'gone' : 'here'), // lost for 59 s, gone for one, back
      (t) => (t > 5 ? 'lost' : 'here'),
      (t) => (t % 2 ? 'gone' : 'here'),
      (t) => (t % 10 < 5 ? 'gone' : 'here'),
      (t) => (t % 40 < 30 ? 'lost' : 'here'),
      () => 'lost',
    ];
    for (const [i, way] of ways.entries()) {
      const { ended, free } = run(6000, way, never);
      expect([i, ended > 0, free <= FIRST_PAYMENT_S + LOST_S + 2]).toEqual([i, true, true]);
    }
  });
  test('…and after one payment, no more than the budgets', () => {
    for (const [i, way] of [
      (t: number): Link => (t < 5 ? 'here' : t % 61 < 59 ? 'lost' : t % 61 < 60 ? 'gone' : 'here'),
      (t: number): Link => (t < 5 ? 'here' : t % 2 ? 'gone' : 'here'),
      (t: number): Link => (t < 5 ? 'here' : t % 40 < 30 ? 'lost' : 'here'),
    ].entries()) {
      const { ended, free, paid } = run(6000, way, (paidToS) => paidToS === 0);
      expect([i, paid, ended > 0, free <= LOST_S + FREE_S + GRACE_S + 2]).toEqual([i, 1, true, true]);
    }
  });
  test('gone is counted in a row, and a bad connection is not gone', () => {
    let k = linkChanged(HERE, 'lost', 0, 10_000);
    expect(goneS(k, 0, 99_000)).toBe(0);
    k = linkChanged(k, 'gone', 0, 20_000);
    expect(goneS(k, 0, 79_000)).toBe(59);
    k = linkChanged(linkChanged(k, 'here', 0, 79_000), 'gone', 0, 80_000);
    expect(goneS(k, 0, 100_000)).toBe(20);
  });
});

describe('both sides of one call, $6 a minute', () => {
  /** Payments take `delay` seconds to arrive. When did the callee's side end it for money? */
  const two = (caller: (t: number) => Link, callee: (t: number) => Link, delay: number) => {
    let a = { phase: 'active', since: 0, paying: { meter: startMeter(CARD, 1000) } } as unknown as CallState;
    let b = { phase: 'active', since: 0, charging: startCharging(CARD) } as unknown as CallState;
    const onTheWay: { at: number; id: string; units: number }[] = [];
    let n = 0;
    for (let t = 0; t < 300; t++) {
      a = reduce(a, { type: 'LINK', link: caller(t), at: t * 1000 });
      b = reduce(b, { type: 'LINK', link: callee(t), at: t * 1000 });
      if (a.phase !== 'active' || !a.paying || b.phase !== 'active' || !b.charging) throw new Error('not on');
      const d = decideMeterPayment(a.paying.meter, paidClock(a, t * 1000));
      if (d.ok && a.clock?.link !== 'gone') {
        a = { ...a, paying: { ...a.paying, meter: recordPayment(a.paying.meter, d, tx(++n)) } };
        onTheWay.push({ at: t + delay, id: tx(n), units: d.units });
      }
      const s = paidClock(b, t * 1000);
      for (const p of onTheWay.filter((x) => x.at === t))
        b = { ...b, charging: settled(claimed(b.charging!, p.id, s), p.id, p.units, s) };
      if (verdict(b.charging!, s) === 'end') return t;
    }
    return 0;
  };
  const bad = (t: number): Link => (between(t, 60, 100) ? 'lost' : 'here');
  const fine = (): Link => 'here';
  test('40 s of a bad connection, told to one side only or to both: an honest caller is never “not paid”', () => {
    for (const delay of [0, 2, 5, 8])
      expect([delay, two(bad, fine, delay), two(fine, bad, delay), two(bad, bad, delay)]).toEqual([delay, 0, 0, 0]);
  });
});

describe('what counts as paid', () => {
  test('a speck, or part of a flat price, unlocks nothing, however often they drop out for a second', () => {
    const flat: RateCard = { ...CARD, amount: 50, per: 'call' };
    for (const [card, units] of [
      [flat, 49],
      [CARD, 0.001],
    ] as const) {
      const charging = settled(claimed(startCharging(card), tx(1), 1), tx(1), units, 1);
      expect(charging.paidUnits).toBeGreaterThan(0);
      let s = { phase: 'active', since: 0, charging } as unknown as CallState;
      s = reduce(s, { type: 'LINK', link: 'here', at: 0 });
      let ended = 0;
      for (let t = 1; t < 600 && !ended; t++) {
        s = reduce(s, { type: 'LINK', link: t % 3 ? 'here' : 'gone', at: t * 1000 });
        if (s.phase !== 'active' || !s.charging) throw new Error('not on');
        if (verdict(s.charging, paidClock(s, t * 1000)) === 'end') ended = t;
      }
      expect([units, ended]).toEqual([units, FIRST_PAYMENT_S + 1]);
    }
  });
  test('coming back earns no more than was missed', () => {
    let k = linkChanged(START_CLOCK, 'here', null, 0);
    for (const at of [10_000, 20_000, 30_000]) {
      k = linkChanged(k, 'gone', 0, at, { paid: true });
      k = linkChanged(k, 'here', 0, at + 1000, { paid: true, grace: true });
    }
    expect([k.goneMs, clockS(k, 0, 40_000, true)]).toEqual([6000, 34]);
  });
});

describe('in the call', () => {
  const base = { peer: { key: 'k', label: 'x', verified: true }, callId: 'c', camera: false, facing: 'user' } as const;
  const paying = { meter: startMeter(CARD, 100), payTo: { address: '1Me' } } as never;
  test('they join 20 s after they answered: the caller’s clock starts there, and it isn’t running before', () => {
    let s: CallState = { phase: 'ringing-out', ...base, remoteVideo: false, paying };
    s = reduce(s, { type: 'LINK', link: 'gone', at: 1000 }); // we are in the room, and nobody else is
    s = reduce(s, { type: 'REMOTE', callId: 'c', status: 'active', at: 10_000 });
    if (s.phase !== 'active') throw new Error(s.phase);
    expect([(s.clock ?? START_CLOCK).link, paidClock(s, 29_000)]).toEqual(['gone', 0]);
    s = reduce(s, { type: 'LINK', link: 'here', at: 30_000 });
    expect(s.phase === 'active' && [s.clock?.link, paidClock(s, 30_000), paidClock(s, 40_000)]).toEqual([
      'here',
      0,
      10,
    ]);
  });
  test('who was there while we joined is kept', () => {
    let s: CallState = { phase: 'connecting', ...base, remoteVideo: false, charging: startCharging(CARD) };
    s = reduce(s, { type: 'LINK', link: 'here', at: 1000 });
    s = reduce(s, { type: 'MEDIA_UP', at: 5000 });
    expect(s.phase === 'active' && [s.clock?.link, paidClock(s, 15_000)]).toEqual(['here', 10]);
  });
  test('nobody has said who is there: nobody is', () => {
    const s = reduce({ phase: 'connecting', ...base, remoteVideo: false }, { type: 'MEDIA_UP', at: 5000 });
    expect(s.phase === 'active' && [paidClock(s, 65_000), goneS(s.clock ?? START_CLOCK, s.since, 65_000)]).toEqual([
      0, 60,
    ]);
  });
  test('wiring', () => {
    const src = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
    const tick = src.slice(src.indexOf('async function meterTick('));
    const seen = tick.indexOf("if (!s.paying || !ctxRef || (s.clock?.link ?? 'gone') === 'gone') return;");
    expect(seen).toBeGreaterThan(0);
    expect(seen).toBeLessThan(tick.indexOf('decideMeterPayment('));
    const hang = src.slice(src.indexOf('>= GONE_S) {'));
    expect(hang.indexOf('media?.whoIsAway()')).toBeLessThan(
      hang.indexOf("await hangUp(away === 'ours' ? 'cut' : 'lost');"),
    );
    expect([GONE_S, END_TEXT.lost, END_TEXT.cut]).toEqual([
      60,
      'They lost their connection',
      'The connection was lost',
    ]);
    const media = readFileSync(new URL('./media.ts', import.meta.url), 'utf8');
    expect(media).toContain("let [ours, theirs]: Link[] = ['here', 'gone'];");
    expect(media.indexOf("theirs = room.remoteParticipants.size ? 'here' : 'gone'")).toBeGreaterThan(
      media.indexOf('await room.connect('),
    );
  });
});
