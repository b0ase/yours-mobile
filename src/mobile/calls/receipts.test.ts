import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { reduce, type CallState } from './machine';
import { FIRST_PAYMENT_S, FOREVER_S, GRACE_S, payNotice, type RateCard } from './rateCard';
import { ReceiptLookup, type Arrived, type Before, type LookupDeps, type When } from './receiptLookup';
import { INBOX_PAGE, noteReceived, paymailTaken } from '../names/paymail';
import { LockingScript, P2PKH, PrivateKey, Transaction } from '@bsv/sdk';
import { BSV21, Lock, OrdLockV2 } from '@1sat/templates';
import { isPlainToken } from '../../utils/plainPayment';
import { inboxBefore, mneeBefore, receiptDeps, whenOf } from './receiptSources';
import {
  CHECK_S,
  LOOK_AT_ONCE,
  MAX_PAID_S,
  MAX_PENDING,
  REPEAT_S,
  SentReceipts,
  asking,
  claimed,
  goFree,
  secondsFor,
  settled,
  startCharging,
  unpaid,
  verdict,
  type Charging,
} from './receipts';

const tx = (c: string) => c.repeat(64).slice(0, 64);
const MNEE: RateCard = { amount: 6, per: 'minute', asset: { kind: 'mnee', address: '1Me' } }; // 0.1 a second
const BSV: RateCard = { amount: 6, per: 'minute', asset: { kind: 'bsv' } };
const TOKEN: RateCard = {
  amount: 60,
  per: 'minute',
  asset: { kind: 'bsv21', id: `${tx('f')}_0`, sym: 'T', dec: 2, address: '1Me' },
};

describe('what the callee counts', () => {
  const paid = (c: Charging, id: string, units: number, at: number) => settled(claimed(c, id, at), id, units, at);

  test('an honest call keeps going, also when each payment takes a while to be found', () => {
    let c = startCharging(MNEE);
    // Pays a minute ahead, five seconds before it runs out; found twelve seconds later.
    for (let k = 0; k < 60; k++) {
      const at = k === 0 ? 1 : k * 60 - 5;
      for (let s = k === 0 ? 0 : (k - 1) * 60 + 7; s <= at; s++) expect([k, s, unpaid(c, s)]).toEqual([k, s, false]);
      c = claimed(c, tx(k.toString(16).padStart(2, '0')), at);
      for (let s = at; s < at + 12; s++) expect([k, s, unpaid(c, s)]).toEqual([k, s, false]);
      c = settled(c, tx(k.toString(16).padStart(2, '0')), 6, at + 12);
      expect(c.paidThroughS).toBe((k + 1) * 60);
    }
    expect(c.paidUnits).toBeCloseTo(360);
    expect(unpaid(c, 3600 + GRACE_S)).toBe(false);
    expect(unpaid(c, 3600 + GRACE_S + 1)).toBe(true);
  });
  test('nobody paid: it ends after the first free moments', () => {
    expect(unpaid(startCharging(MNEE), FIRST_PAYMENT_S)).toBe(false);
    expect(unpaid(startCharging(MNEE), FIRST_PAYMENT_S + 1)).toBe(true);
  });
  test('false transactions carry the call for one short wait, however many are sent', () => {
    let c = startCharging(MNEE);
    let ended = 0;
    for (let s = 1; s < 600 && !ended; s++) {
      if (s % 3 === 0) c = claimed(c, tx(s.toString(16).padStart(4, '0')), s);
      // Some are looked up and bring nothing.
      if (s % 7 === 0 && c.pending.length) c = settled(c, c.pending[0].txid, 0, s);
      if (unpaid(c, s)) ended = s;
    }
    expect(ended).toBeGreaterThan(FIRST_PAYMENT_S);
    expect(ended).toBeLessThanOrEqual(3 + CHECK_S + 1);
  });
  test('a little now and then doesn’t buy the wait again: what is owed stays small', () => {
    let c = startCharging(MNEE);
    let ended = 0;
    for (let s = 1; s < 2000 && !ended; s++) {
      if (s % 20 === 0) c = paid(c, tx(`a${s.toString(16).padStart(5, '0')}`), 0.5, s); // five seconds’ worth
      if (s % 20 === 1) c = claimed(c, tx(`b${s.toString(16).padStart(5, '0')}`), s); // and one for nothing
      if (unpaid(c, s)) ended = s;
    }
    expect(ended).toBeGreaterThan(0);
    expect(ended - c.paidThroughS).toBeLessThanOrEqual(CHECK_S + GRACE_S + 1);
  });
  test('the same payment twice counts once', () => {
    let c = paid(startCharging(MNEE), tx('a'), 6, 1);
    expect(claimed(c, tx('a'), 2)).toBe(c);
    c = settled(c, tx('a'), 6, 2);
    expect(c.paidThroughS).toBe(60);
  });
  test('too little buys only what it is worth; too much, no more than a call can last', () => {
    expect(paid(startCharging(MNEE), tx('a'), 0.05, 1).paidThroughS).toBe(0);
    expect(paid(startCharging(MNEE), tx('a'), 1, 1).paidThroughS).toBe(10);
    expect(paid(startCharging(MNEE), tx('a'), 1e12, 1).paidThroughS).toBe(MAX_PAID_S);
    for (const bad of [NaN, Infinity, -5, 0]) expect(paid(startCharging(MNEE), tx('a'), bad, 1).paidThroughS).toBe(0);
  });
  test('a flat price is paid in full or not at all', () => {
    const flat: RateCard = { ...MNEE, per: 'call' };
    expect(secondsFor(flat, 5.99)).toBe(0);
    expect(secondsFor(flat, 6)).toBe(FOREVER_S);
    const two = paid(paid(startCharging(flat), tx('a'), 3, 1), tx('b'), 3, 2);
    expect(two.paidThroughS).toBe(FOREVER_S);
  });
  test('BSV: two wallets’ dollar rates may differ a little, not a lot', () => {
    expect(secondsFor(BSV, 0.96)).toBeGreaterThanOrEqual(10);
    expect(secondsFor(BSV, 0.9)).toBeLessThan(10);
    expect(secondsFor(MNEE, 0.96)).toBe(9);
  });
  test('many can wait; one too many is a question, never an end, and is taken when it is named again', () => {
    const id = (i: number) => tx(i.toString(16).padStart(6, '0'));
    let c = startCharging(MNEE);
    for (let i = 0; i < MAX_PENDING; i++) c = claimed(c, id(i), 1);
    expect([c.pending.length, c.full]).toEqual([MAX_PENDING, false]);
    expect(claimed(c, null, 2)).toBe(c);
    c = claimed(c, id(999), 2);
    expect([c.pending.length, c.full]).toEqual([MAX_PENDING, true]);
    // All that waited come to nothing: there is still one nobody has looked for.
    let none = c;
    for (const p of c.pending) none = settled(none, p.txid, 0, 100);
    expect([none.pending.length, verdict(none, 500)]).toEqual([0, 'ask']);
    none = claimed(none, id(999), 101);
    expect(none.pending.map((p) => p.txid)).toEqual([id(999)]);
    expect(settled(none, id(999), 6, 102).paidUnits).toBe(6);
    // However long it waits, it keeps its place.
    expect(claimed(c, id(1000), 9000).pending).toHaveLength(MAX_PENDING);
  });
});

describe('the person called takes a while to join', () => {
  const peer = { key: `02${'c'.repeat(64)}`, label: 'x', verified: true };
  const flat: RateCard = { ...MNEE, per: 'call' };
  /**
   * The caller pays 3 s after the answer; what is said before the callee is in the call's room is lost, as it is there.
   * `joins`: seconds from the answer to their side being in the call; the room comes `room` seconds before that.
   */
  const call = (joins: number, room: number) => {
    let s: CallState = {
      phase: 'connecting',
      peer,
      callId: 'c',
      camera: false,
      facing: 'user',
      remoteVideo: false,
      charging: startCharging(flat),
    };
    const sent = new SentReceipts('c');
    for (let t = 0; t < 300; t++) {
      const say = t === 3 ? [sent.add(payNotice(1, 6, FOREVER_S, tx('a')), t)] : sent.due(t);
      if (t >= joins - room) for (const notice of say) s = reduce(s, { type: 'RECEIPT', notice, at: t * 1000 });
      if (t === joins) s = reduce(s, { type: 'MEDIA_UP', at: t * 1000 });
      if (s.phase !== 'active' || !s.charging) continue;
      for (const p of s.charging.pending)
        s = reduce(s, { type: 'RECEIVED', callId: 'c', txid: p.txid, units: 6, at: t * 1000 });
      if (s.phase === 'active' && verdict(s.charging!, t - joins) !== 'go') return t;
    }
    return 'went on';
  };
  test('fifteen seconds, with one flat payment: it isn’t cut off', () => {
    for (const room of [0, 1, 4, 14]) expect([room, call(15, room)]).toEqual([room, 'went on']);
    for (const joins of [1, 5, 30]) expect([joins, call(joins, 0)]).toEqual([joins, 'went on']);
  });
  test('one that arrives while still joining is kept, once', () => {
    const start: CallState = {
      phase: 'connecting',
      peer,
      callId: 'c',
      camera: false,
      facing: 'user',
      remoteVideo: false,
      charging: startCharging(flat),
    };
    const e = { type: 'RECEIPT', notice: payNotice(1, 6, FOREVER_S, tx('a')), at: 9000 } as const;
    const one = reduce(start, e);
    expect(reduce(one, e)).toBe(one);
    const on = reduce(one, { type: 'MEDIA_UP', at: 15_000 });
    expect(on.phase === 'active' && on.charging?.pending).toEqual([{ txid: tx('a'), atS: 0 }]);
  });
  test('said again every few seconds: all that can still be waiting there, each a small message', () => {
    const sent = new SentReceipts('c');
    expect(sent.due(100)).toEqual([]);
    for (let i = 0; i < 99; i++) sent.add(payNotice(i, 1, i, tx(`${i}`)), i);
    expect(sent.due(98 + REPEAT_S - 1)).toEqual([]);
    const again = sent.due(98 + REPEAT_S);
    expect([again.length, again[0].seq, again.at(-1)?.seq]).toEqual([MAX_PENDING, 99 - MAX_PENDING, 98]);
    for (const n of again) expect(JSON.stringify(n).length).toBeLessThan(300);
    expect(sent.due(98 + REPEAT_S)).toEqual([]);
  });
});

describe('a payment that shows late, or can’t be looked up', () => {
  /** The caller pays at 2 s and it is found at `found` (never: null), bringing `units`. When was the person asked, and what became of it? */
  const run = (card: RateCard, found: number | null, units: number, act?: (c: Charging, s: number) => Charging) => {
    let c = claimed(startCharging(card), tx('a'), 2);
    let asked = 0;
    for (let s = 2; s < 900; s++) {
      if (s === found) c = settled(c, tx('a'), units, s);
      c = act?.(c, s) ?? c;
      const v = verdict(c, s);
      if (v === 'end') return { asked, ended: s };
      if (v === 'ask') {
        asked ||= s;
        c = asking(c, s);
      }
    }
    return { asked, ended: 0, c };
  };
  const flat: RateCard = { ...MNEE, amount: 50, per: 'call' };
  test('somebody who really paid is never cut off: a flat price seen after 47 s, BSV after 30, a token after 60', () => {
    expect(run(flat, 47, 50)).toMatchObject({ asked: 0, ended: 0 });
    expect(run({ ...BSV, amount: 6000 }, 30, 120_000)).toMatchObject({ asked: 0, ended: 0 });
    const slow = run({ ...TOKEN, amount: 1 }, 60, 100);
    expect(slow).toMatchObject({ asked: 2 + CHECK_S + 1, ended: 0 });
    // Paid after all: the question goes by itself, and nobody was made to give it away.
    expect([slow.c?.askedAtS, slow.c?.free]).toEqual([null, false]);
  });
  test('it never shows: the callee is asked, and with no answer the call goes on', () => {
    const { asked, ended, c } = run(flat, null, 0);
    expect([asked, ended]).toEqual([2 + CHECK_S + 1, 0]);
    expect(c?.askedAtS).toBe(asked); // so the screen still says it isn't confirmed
  });
  test('it turns out to be nothing: that is a caller who hasn’t paid', () => {
    expect(run(flat, 60, 0)).toEqual({ asked: 2 + CHECK_S + 1, ended: 60 });
    expect(run(flat, 10, 0).ended).toBe(FIRST_PAYMENT_S + 1);
  });
  /**
   * The caller pays for ten seconds every ten seconds and says so, as the real one does; what is found: `found(t)`, looked
   * for every second, five at a time. Returns every second at which the wallet would have ended the call.
   */
  const everyTen = (until: number, found: (paidAt: number, now: number) => boolean) => {
    const card: RateCard = { ...MNEE, amount: 6 }; // 1 for ten seconds
    const sent = new SentReceipts('c');
    const when = new Map<string, number>();
    let c = startCharging(card);
    const ends: number[] = [];
    let most = 0;
    for (let t = 0; t < until; t++) {
      const say = sent.due(t);
      if (t % 10 === 0) {
        const id = tx(t.toString(16).padStart(6, '0'));
        when.set(id, t);
        say.push(sent.add(payNotice(t / 10 + 1, 1, t + 10, id), t));
      }
      for (const n of say) c = claimed(c, n.txid, t);
      most = Math.max(most, c.pending.length);
      for (let i = 0; i < c.pending.length; i += LOOK_AT_ONCE)
        for (const p of c.pending.slice(i, i + LOOK_AT_ONCE)) {
          if (verdict(c, t) === 'end') ends.push(t);
          if (found(when.get(p.txid) ?? 0, t)) c = settled(c, p.txid, 1, t);
        }
      const v = verdict(c, t);
      if (v === 'end') ends.push(t);
      if (v === 'ask') c = asking(c, t);
    }
    return { ends, most, c, paid: when.size };
  };
  test('paid every ten seconds, nothing found for two minutes, then all of it at once: every payment counts', () => {
    const { ends, c, paid } = everyTen(300, (at, now) => (now < 120 || now >= 240) && now >= at + 2);
    expect([ends, c.paidUnits, c.askedAtS]).toEqual([[], paid, null]);
  });
  test('forty of them found at once', () => {
    const { ends, most, c, paid } = everyTen(420, (_, now) => now >= 395);
    expect(most).toBe(40);
    expect([ends, c.paidUnits, c.askedAtS]).toEqual([[], paid, null]);
  });
  test('more than can wait: asked, never ended, and all of it counts in the end', () => {
    const { ends, most, c, paid } = everyTen(900, (_, now) => now >= 800);
    expect(most).toBe(MAX_PENDING);
    expect(ends).toEqual([]);
    expect([c.paidUnits, c.askedAtS]).toEqual([paid, null]);
  });
  test('one round reads the lists once for all that wait', async () => {
    const all = Array.from({ length: 40 }, (_, i) => tx(i.toString(16).padStart(6, '0')));
    const paymail = mock(async () => all.map((txid) => ({ txid, sats: 2e6, received: ANSWERED + 1 })));
    const collect = mock(async () => 0);
    const l = await answered(BSV, deps({ paymail, collect }));
    for (let round = 1; round < 3; round++) {
      l.round();
      expect((await Promise.all(all.map((t) => l.look(t)))).every((u) => u === 1)).toBe(true);
      expect([paymail.mock.calls.length, collect.mock.calls.length]).toEqual([round, round]);
    }
  });
  test('go on for free: it never ends for money again', () => {
    expect(run(flat, 60, 0, (c, s) => (s === 55 ? goFree(c) : c)).ended).toBe(0);
    expect(verdict(goFree(startCharging(MNEE)), 9999)).toBe('go');
  });
  test('nothing named: nobody is asked', () => {
    expect(verdict(startCharging(MNEE), FIRST_PAYMENT_S + 1)).toBe('end');
  });
  test('one that waits in the inbox and can’t be taken in yet is not there yet, not a No', async () => {
    const l = await answered(BSV, deps({ collect: async () => 0 }));
    expect(await l.look(tx('a'))).toBeNull(); // and so it stays named: asked about above
  });
  test('what the screen says', () => {
    const src = readFileSync(new URL('./QuoteSheet.tsx', import.meta.url), 'utf8');
    for (const words of [
      'We couldn’t confirm their payment',
      'Go on for free',
      'Payment not confirmed yet',
      'End call',
    ])
      expect(src).toContain(words);
  });
});

const ME = `02${'a'.repeat(64)}`;
const ANSWERED = 1_800_000_000_000;
const TIP = 930_000;
const LATER = { at: ANSWERED + 5000 };
const deps = (over: Partial<LookupDeps> = {}) => {
  let used: string[] = [];
  const d: LookupDeps = {
    paymail: async () => [],
    collect: async () => undefined,
    usdPerBsv: async () => 50,
    mnee: async () => [],
    before: async () => ({ txids: [], coversFrom: 0 }),
    times: async () => false,
    isCaller: async () => false,
    token: async () => [],
    tip: async () => TIP,
    used: { load: () => used, save: (v) => void (used = v) },
    ...over,
  };
  return d;
};
/** A call answered once its list of what was there before is complete. */
const answered = async (card: RateCard, d: LookupDeps) => {
  const l = new ReceiptLookup(card, d);
  await l.ready();
  l.answered(ANSWERED);
  return l;
};
describe('looking it up', () => {
  test('a false transaction, or one that paid somebody else, is not in this wallet', async () => {
    for (const card of [BSV, MNEE, TOKEN]) expect(await (await answered(card, deps())).look(tx('a'))).toBeNull();
    const theirs = deps({
      token: async () => [
        { address: '1Else', amt: '6000', plain: true, ...LATER },
        { amt: '6000', plain: true, ...LATER },
      ],
    });
    expect(await (await answered(TOKEN, theirs)).look(tx('a'))).toBeNull();
  });
  test('BSV: what this wallet took in, in dollars at its own rate, after collecting its inbox', async () => {
    let inbox: { txid: string; sats: number; received?: number }[] = [];
    const collect = mock(async () => void (inbox = [{ txid: tx('a'), sats: 2_000_000, received: ANSWERED + 1 }]));
    const l = await answered(BSV, deps({ paymail: async () => inbox, collect }));
    expect(await l.look(tx('a'))).toBeCloseTo(1);
    expect(collect).toHaveBeenCalled();
    expect(await l.look(tx('b'))).toBeNull();
    inbox = [];
    const noRate = await answered(BSV, deps({ paymail: async () => inbox, collect, usdPerBsv: async () => 0 }));
    expect(await noRate.look(tx('a'))).toBe('unsure');
  });
  test('MNEE at the card’s address, and only the card’s own token', async () => {
    let there: Arrived[] = [];
    const mnee = mock(async (_: string) => there);
    const l = await answered(MNEE, deps({ mnee }));
    there = [{ txid: tx('a'), units: 6, ...LATER }];
    expect(await l.look(tx('a'))).toBe(6);
    expect(mnee).toHaveBeenCalledWith('1Me');
    const token = mock(async (_id: string, _tx: string) => [
      { address: '1Me', amt: '1000', plain: true, ...LATER },
      { address: '1Me', amt: '500', plain: true, ...LATER },
      { address: '1Else', amt: '99999', plain: true, ...LATER },
      { address: '1Me', amt: '-5', plain: true, ...LATER },
    ]);
    expect(await (await answered(TOKEN, deps({ token }))).look(tx('a'))).toBe(15);
    expect(token).toHaveBeenCalledWith(`${tx('f')}_0`, tx('a'));
  });
});

describe('an old payment pays for nothing', () => {
  const before = (coversFrom = 0) => ({ before: async () => ({ txids: [tx('a')], coversFrom }) });
  const paidIn = (when: When): [RateCard, Partial<LookupDeps>][] => [
    [BSV, { paymail: async () => [{ txid: tx('a'), sats: 2e6, received: when.at }] }],
    [MNEE, { mnee: async () => [{ txid: tx('a'), units: 6, ...when }] }],
    [TOKEN, { token: async () => [{ address: '1Me', amt: '600', plain: true, ...when }] }],
  ];
  test('what was there before the call, in all three moneys, whatever time the indexer gives it now', async () => {
    // Sent again, a waiting transaction gets a new time there; and it can go into a block after the answer.
    for (const when of [{}, LATER, { height: TIP + 1 }])
      for (const [card, d] of paidIn(when))
        expect(await (await answered(card, deps({ ...d, ...before() }))).look(tx('a'))).toBe(0);
  });
  test('the list came after the answer: what is on it is never sure, whatever the indexer says', async () => {
    for (const when of [{}, LATER, { height: TIP + 1 }])
      for (const [card, d] of paidIn(when)) {
        let list = (_: Before) => undefined as void;
        const l = new ReceiptLookup(card, deps({ ...d, before: () => new Promise((ok) => (list = ok)) }));
        const from = Date.now();
        await l.ready(20); // the call is answered all the same
        expect(Date.now() - from).toBeLessThan(1000);
        l.answered(ANSWERED);
        list({ txids: [tx('a')], coversFrom: 0 });
        // Only our own server's word that it came after the answer (BSV) is proof.
        const proof = card.asset.kind === 'bsv' && when === LATER;
        const got = await l.look(tx('a'));
        expect([card.asset.kind, when, got === 'unsure']).toEqual([card.asset.kind, when, !proof]);
      }
  });
  test('…and what came after that list counts: a late list costs an honest caller one payment, not the call', async () => {
    let list = (_: Before) => undefined as void;
    const l = new ReceiptLookup(BSV, deps({ ...paidIn(LATER)[0][1], before: () => new Promise((ok) => (list = ok)) }));
    await l.ready(1);
    l.answered(ANSWERED);
    list({ txids: [tx('9')], coversFrom: 0 });
    expect(await l.look(tx('a'))).toBeCloseTo(1);
  });
  test('BSV: an inbox that can’t be read is no list and no look, so nothing counts as new', async () => {
    const down = async () => Promise.reject(new Error('offline'));
    const [, d] = paidIn({})[0];
    expect(await (await answered(BSV, deps({ ...d, before: down }))).look(tx('a'))).toBe('unsure');
    expect(await (await answered(BSV, deps({ collect: down }))).look(tx('a'))).toBe('unsure');
    const src = readFileSync(new URL('./receiptSources.ts', import.meta.url), 'utf8');
    const f = src.slice(src.indexOf('const paymailBefore'), src.indexOf('const tokenBefore'));
    expect(f.indexOf('paymailInboxTxids(')).toBeLessThan(f.indexOf('listActions('));
    expect(f).not.toContain('catch');
  });
  test('BSV: more waits in the inbox than one page, so each page is taken in to see the next', async () => {
    const inbox = (waiting: number, stuck = 0) => {
      let all = Array.from({ length: waiting }, (_, i) => tx(i.toString(16).padStart(8, '0')));
      return [
        async () => ({ txids: all.slice(0, INBOX_PAGE), more: all.length >= INBOX_PAGE }),
        // What can't be taken in stays, and it is the oldest that is given first.
        async () => void (all = [...all.slice(0, stuck), ...all.slice(Math.max(stuck, INBOX_PAGE))]),
      ] as const;
    };
    for (const n of [0, INBOX_PAGE - 1, INBOX_PAGE, INBOX_PAGE * 2 + 7]) {
      const got = await inboxBefore(...inbox(n));
      expect([n, got.txids.length, got.more]).toEqual([n, n, false]);
    }
    // A page of ones that can't be taken in hides the rest: the list says it is not complete.
    const got = await inboxBefore(...inbox(INBOX_PAGE * 2, INBOX_PAGE));
    expect([got.txids.length, got.more]).toEqual([INBOX_PAGE, true]);
    // One of the hidden ones, taken in later: not on the list, and still not taken for new.
    const [card, d] = paidIn({})[0];
    const hidden = deps({ ...d, before: async () => ({ txids: got.txids, coversFrom: Infinity }) });
    expect(await (await answered(card, hidden)).look(tx('a'))).toBe('unsure');
    // The page is as long as the server's.
    const store = readFileSync(new URL('../../../site/lib/paymailStore.js', import.meta.url), 'utf8');
    expect(store).toContain(`status=eq.received&order=received_at.asc&limit=${INBOX_PAGE}\``);
  });
  test('BSV: on the list, it never counts, however late the server says it took it in', async () => {
    const paymail = async () => [{ txid: tx('a'), sats: 2e6, received: ANSWERED + 60_000 }];
    const onTime = await answered(BSV, deps({ paymail, ...before() }));
    expect(await onTime.look(tx('a'))).toBe(0);
    // A late list may hold this call's own payment: the server's time, after the answer, is proof enough.
    let list = (_: Before) => undefined as void;
    const late = new ReceiptLookup(BSV, deps({ paymail, before: () => new Promise((ok) => (list = ok)) }));
    await late.ready(1);
    late.answered(ANSWERED);
    list({ txids: [tx('a')], coversFrom: 0 });
    expect(await late.look(tx('a'))).toBeCloseTo(1);
  });
  test('BSV: taken in twice, the first time counts', async () => {
    const two = [ANSWERED + 60_000, ANSWERED - 1].map((received) => ({ txid: tx('a'), sats: 1e6, received }));
    expect(await (await answered(BSV, deps({ paymail: async () => two }))).look(tx('a'))).toBe(0);
    const [early, later] = ['2026-12-29T12:00:00.000Z', '2026-12-29T13:00:00.000Z'];
    for (const at of [later, early, later]) noteReceived([{ txid: tx('7'), receivedAt: at, sender: '$al' }]);
    expect(paymailTaken(tx('7'))).toEqual({ at: Date.parse(early), from: '$al' });
  });
  test('BSV: not on the list, the time the server took it in settles it', async () => {
    for (const [received, units] of [
      [ANSWERED + 1, 1],
      [ANSWERED, 0],
      [ANSWERED - 9e5, 0],
    ])
      for (const list of [
        { txids: [], coversFrom: 0 },
        { txids: [], coversFrom: Infinity },
      ]) {
        const paymail = async () => [{ txid: tx('a'), sats: 2e6, received }];
        const l = await answered(BSV, deps({ paymail, before: async () => list }));
        expect(await l.look(tx('a'))).toBeCloseTo(units);
      }
  });
  test('BSV: no time from the server is not good enough; it is asked again, as another page may have taken it in', async () => {
    const [card, d] = paidIn({})[0];
    expect(await (await answered(card, deps(d))).look(tx('a'))).toBe('unsure');
    let received: number | undefined;
    const paymail = async () => [{ txid: tx('a'), sats: 2e6, received }];
    const times = async () => !!(received = ANSWERED + 1);
    expect(await (await answered(card, deps({ paymail, times }))).look(tx('a'))).toBeCloseTo(1);
    const src = readFileSync(new URL('../names/paymail.ts', import.meta.url), 'utf8');
    const restore = src.slice(src.indexOf('export const restorePaymailHistory'));
    expect(restore.indexOf('noteReceived(payments)')).toBeGreaterThan(0);
  });
  test('a payment that says it is from somebody else is not sure; from the caller, or unsaid, it counts', async () => {
    for (const [from, isCaller, units] of [
      ['$else', async () => false, 'unsure'],
      ['$else', async () => Promise.reject(new Error('offline')), 'unsure'],
      ['$zoe', async (name: string) => name === '$zoe', 1],
      [undefined, async () => false, 1],
    ] as const) {
      const paymail = async () => [{ txid: tx('a'), sats: 2e6, received: ANSWERED + 1, from }];
      const got = await (await answered(BSV, deps({ paymail, isCaller }))).look(tx('a'));
      expect([from, typeof got === 'number' ? Math.round(got) : got]).toEqual([from, units]);
    }
  });
  test('MNEE, a list cut short: not being on it proves nothing about what is older', async () => {
    const cut = { before: async () => ({ txids: [tx('9')], coversFrom: TIP - 10 }) };
    for (const [when, units] of [
      [{ height: TIP - 10 }, 0],
      [{ height: TIP - 500 }, 0],
      [{ height: TIP + 1 }, 6],
      [LATER, 6], // waits for a block: those are all on the list
      [{}, 'unsure'],
    ] as const) {
      const [card, d] = paidIn(when)[1];
      expect([when, await (await answered(card, deps({ ...d, ...cut }))).look(tx('a'))]).toEqual([when, units]);
    }
    const [card, d] = paidIn(LATER)[1];
    const l = await answered(card, deps({ ...d, before: async () => ({ txids: [], coversFrom: Infinity }) }));
    expect(await l.look(tx('a'))).toBe('unsure');
  });
  test('MNEE’s history: read back into the blocks, and it says how far', async () => {
    const history = (n: number, waiting: number, order = 1) => {
      const all = Array.from({ length: n }, (_, i) => ({
        txid: tx(i.toString(16).padStart(8, '0')),
        height: i < waiting ? 0 : TIP - i,
        score: i < waiting ? 1.8e9 - i : TIP - i * order,
      }));
      return {
        getTxHistory: async (_: string, from = Infinity, limit = 50) =>
          all.filter((e) => e.score < from || from === Infinity).slice(0, limit),
      };
    };
    expect(await mneeBefore({ getTxHistory: async () => null }, '1Me')).toEqual({ txids: [], coversFrom: 0 });
    expect(await mneeBefore(history(30, 2), '1Me')).toMatchObject({ coversFrom: 0 });
    expect(await mneeBefore(history(500, 2), '1Me')).toMatchObject({ coversFrom: TIP - 99 });
    const deep = await mneeBefore(history(500, 150), '1Me');
    expect([deep.txids.length, deep.coversFrom]).toEqual([200, TIP - 199]);
    expect((await mneeBefore(history(900, 900), '1Me')).coversFrom).toBe(Infinity);
    expect((await mneeBefore(history(500, 2, -1), '1Me')).coversFrom).toBe(Infinity);
  });
  test('MNEE: a block needs to be after the answer, and not known is not good enough', async () => {
    for (const [when, units] of [
      [{ height: TIP + 1 }, 6],
      [{ height: TIP }, 0],
      [{}, 'unsure'],
    ] as const) {
      const [card, d] = paidIn(when)[1];
      expect([when, await (await answered(card, deps(d))).look(tx('a'))]).toEqual([when, units]);
    }
  });
  test('a token also needs a time after the answer, or a block after it; not known is not good enough', async () => {
    for (const [when, units] of [
      [LATER, 60],
      [{ at: ANSWERED - 1000 }, 0],
      [{ height: TIP + 1 }, 60],
      [{ height: TIP }, 0],
      [{}, 'unsure'],
    ] as const) {
      const token = async () => [{ address: '1Me', amt: '6000', plain: true, ...when }];
      expect([when, await (await answered(TOKEN, deps({ token }))).look(tx('a'))]).toEqual([when, units]);
    }
    const token = async () => [{ address: '1Me', amt: '6000', plain: true, height: TIP + 1 }];
    const tip = async () => Promise.reject(new Error('offline'));
    expect(await (await answered(TOKEN, deps({ token, tip }))).look(tx('a'))).toBe('unsure');
  });
  test('the list could not be loaded: nothing counts until it is, and then only what is not on it', async () => {
    for (const [card, d] of paidIn(LATER)) {
      let down = true;
      const l = await answered(
        card,
        deps({
          ...d,
          before: async () => {
            if (down) throw new Error('offline');
            return { txids: [tx('9')], coversFrom: 0 };
          },
        }),
      );
      expect(await l.look(tx('a'))).toBe('unsure');
      down = false;
      expect(await l.look(tx('a'))).toBeGreaterThan(0);
    }
  });
  test('it paid for an earlier call', async () => {
    let there: Arrived[] = [];
    const d = deps({ mnee: async () => there });
    const first = await answered(MNEE, d);
    there = [{ txid: tx('b'), units: 6, ...LATER }];
    expect(await first.look(tx('b'))).toBe(6);
    first.count(tx('b'));
    there = [];
    const later = await answered(MNEE, d);
    there = [{ txid: tx('b'), units: 6, ...LATER }];
    expect(await later.look(tx('b'))).toBe(0);
  });
  test('a token counts only when the callee alone can spend it: not a listing, not a lock that names them', async () => {
    const me = PrivateKey.fromRandom().toAddress();
    const other = PrivateKey.fromRandom().toAddress();
    const id = `${tx('f')}_0`;
    const own = new P2PKH().lock(me);
    const token = (to: unknown) =>
      BSV21.transfer(id, 6000n)
        .lock(to as never)
        .toHex();
    const listing = token(OrdLockV2.lock(me, me, 1000));
    const lock = token(Lock.lock(me, 999_999));
    expect(isPlainToken(token(own), me)).toBe(true);
    for (const [what, script] of [
      ['a listing', listing],
      ['a time lock', lock],
      ['somebody else’s', token(new P2PKH().lock(other))],
      ['more after it', `${token(own)}51`],
      ['something before it', `51${token(own)}`],
      ['no token at all', own.toHex()],
      ['nonsense', 'zz'],
      ['', ''],
    ])
      expect([what, isPlainToken(script, me)]).toEqual([what, false]);
    // As the wallet looks it up: the index names the callee each time, and the script decides.
    const card: RateCard = { ...TOKEN, asset: { kind: 'bsv21', id, sym: 'T', dec: 2, address: me } };
    for (const [script, units] of [
      [token(own), 60],
      [listing, 0],
      [lock, 0],
    ] as const) {
      const t = new Transaction(1, [], [{ lockingScript: LockingScript.fromHex(script), satoshis: 1 }]);
      const txid = t.id('hex');
      const services = {
        bsv21: {
          getHistory: async () => [],
          validateOutputs: async () => [
            { outpoint: `${txid}.0`, score: LATER.at / 1000, data: { bsv21: { id, amt: '6000', address: me } } },
          ],
        },
        getBeefForTxid: async () => ({ findTxid: () => ({ tx: t }) }),
        chaintracks: { currentHeight: async () => TIP },
      };
      const real = receiptDeps({ services } as never, ME);
      expect(await (await answered(card, { ...real, used: deps().used })).look(txid)).toBe(units);
      const unread = { ...services, getBeefForTxid: async () => Promise.reject(new Error('offline')) };
      const down = receiptDeps({ services: unread } as never, ME);
      expect(await (await answered(card, { ...down, used: deps().used })).look(txid)).toBe('unsure');
    }
  });
  test('the indexers’ one number: a time while it waits, then a block', () => {
    expect(whenOf(1734567890.5)).toEqual({ at: 1734567890500 });
    expect(whenOf(883989.000000368)).toEqual({ height: 883989 });
    for (const x of [0, -1, NaN, undefined, '5', 1.7e12]) expect(whenOf(x)).toEqual({});
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  test('what a receipt says about money or time is never read', () => {
    const machine = src('./machine.ts');
    expect(machine).toContain('claimed(s.charging, e.notice.txid,');
    expect(machine).not.toMatch(/notice\.(units|throughS)|\bn\.(units|throughS)/);
  });
  test('the list of what was there before is read before the caller hears the answer', () => {
    const store = src('./store.ts');
    const accept = store.slice(store.indexOf('export async function accept('));
    expect(accept.indexOf('new ReceiptLookup(')).toBeGreaterThan(0);
    expect(accept.indexOf('new ReceiptLookup(')).toBeLessThan(accept.indexOf("client.act(s.callId, 'accept')"));
    expect(store).toContain('verdict(s.charging, elapsedS)');
    expect(accept.indexOf('await receipts?.lookup.ready()')).toBeLessThan(
      accept.indexOf("client.act(s.callId, 'accept')"),
    );
    // The answer’s time is the server’s, and it is told only once the server has it.
    expect(accept).toMatch(/client\.act\(s\.callId, 'accept'\);[\s\S]{0,160}lookup\.answered\(Date\.parse\(/);
  });
});
