import { expect, test } from 'bun:test';
import {
  blankCard,
  cardId,
  dropOldRemovals,
  keeperOf,
  withFrom,
  type Card,
  type Ident,
  type Rec,
  type Recs,
} from './cards';
import {
  changeRec,
  cleanRec,
  hiddenCard,
  isHere,
  joinRecs,
  mergeRec,
  mergeRecs,
  removedByPerson,
  removeRec,
  restoreRec,
  sweepMoved,
  type Stamp,
} from './edits';

const KEY = `02${'a'.repeat(64)}`;
const ID = `k:${KEY}`;
const blank = blankCard({ identityKey: KEY }, 'Ann');

/**
 * Up to four devices, edits by people and by the wallet, removals, blocks, old copies brought back, and syncing in any
 * order. Beside it, what each device had seen when something was changed, kept by the test alone: whatever nobody saw and
 * replaced has to be there in the end, and whatever somebody did replace has to be gone. Removed means erased, but a
 * device that hears of it keeps what it had (store.ts Gone), in case an edit made elsewhere shows the card is there.
 */
test('3,000 random histories: nothing a person wrote is lost, nobody is unblocked, and all devices end the same', () => {
  let seed = 11;
  const dice = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const seen = { both: 0, blocked: 0, removed: 0, restored: 0, exact: 0, erased: 0, followed: 0, again: 0 };
  const texts = (c: Card) => [c.nick, c.phone, c.email, c.birthday, c.notes].join('\n');
  const tokens = (s: string) => new Set(s.match(/<\d+>/g) ?? []);
  for (let run = 0; run < 3000; run++) {
    const devs = ['a', 'b', 'c', 'd'].slice(0, 2 + dice(3));
    const has: Record<string, Rec | undefined> = {};
    const kept: Record<string, Rec | undefined> = {};
    const saw: Record<string, Set<string>> = Object.fromEntries(devs.map((d) => [d, new Set<string>()]));
    /** As store.ts takeRecs does it. */
    const take = (dev: string, came: Rec) => {
      const was = has[dev];
      const now = mergeRec(was, came);
      const there = isHere;
      has[dev] = there(now) && !there(was) && kept[dev] ? mergeRec(kept[dev], now) : now;
      kept[dev] = there(now) ? undefined : there(was) ? was : kept[dev];
    };
    const clock: Record<string, number> = Object.fromEntries(devs.map((d) => [d, 1e12 + dice(5) * 1000]));
    const written = new Set<string>();
    const replaced = new Set<string>();
    // Every block set, and those a person lifted having seen them.
    const blocks: Record<string, Set<number>> = Object.fromEntries(devs.map((d) => [d, new Set<number>()]));
    const lifted = new Set<number>();
    const old: { r: Rec }[] = [];
    let n = 0;
    let restored = false;
    let removed = false;
    for (let i = 0; i < 12; i++) {
      const dev = devs[dice(devs.length)];
      // Clocks are apart, and sometimes the same.
      clock[dev] += dice(3) * 1000;
      const how: Stamp = { by: 'person', now: clock[dev], dev };
      const r = has[dev];
      const card = r?.v ?? (r ? { ...hiddenCard(r) } : blank);
      const put = (change: Partial<Card>, by: Stamp['by'] = 'person', more: Partial<Stamp> = {}) => {
        has[dev] = changeRec(ID, r, { ...card, ...change }, { ...how, by, ...more }) ?? r;
        // As store.ts put does it.
        if (by === 'person' || isHere(r) || !isHere(has[dev]) || !kept[dev]) return;
        has[dev] = mergeRec(kept[dev], has[dev]!);
        kept[dev] = undefined;
      };
      /** Set by a person after a removal: a new card, whatever was known of them. */
      const again = () => {
        if (r && !isHere(r)) for (const x of saw[dev]) replaced.add(x);
        kept[dev] = undefined;
      };
      const what = dice(14);
      if (what < 4) {
        const k = (
          run % 2 ? (['notes', 'notes', 'notes', 'notes'] as const) : (['notes', 'phone', 'nick', 'notes'] as const)
        )[what];
        const t = `<${++n}>`;
        for (const x of tokens(r ? hiddenCard(r)[k] : '')) replaced.add(x);
        again();
        saw[dev].add(t);
        // A number somebody else typed is in the notes too while both stand.
        written.add(t);
        put({ [k]: t });
      } else if (what === 4) {
        if (!card.blocked.length) again();
        put({ blocked: ['*'] });
        if (!card.blocked.length) blocks[dev].add(++n);
      } else if (what === 5 && card.blocked.length) {
        again();
        put({ blocked: [] });
        for (const b of blocks[dev]) lifted.add(b);
      } else if (what === 6 && r) {
        again();
        has[dev] = removeRec(r, how);
        for (const x of tokens(texts(card))) replaced.add(x);
        expect(JSON.stringify(has[dev])).not.toContain('<');
        kept[dev] = undefined;
        removed = true;
        seen.removed++;
      } else if (what === 7)
        put({ ...withFrom(r?.v ?? blank, { src: 'friend', acct: 'x' }), ...(r ? {} : blank) }, 'wallet');
      else if (what === 8)
        put({ ...blank, name: `W${dice(3)}` }, 'wallet'); // an empty card, made by the wallet
      else if (what === 12 && isHere(r)) {
        // The friends list came without them: the wallet follows it, and keeps what it had.
        has[dev] = removeRec(r!, { ...how, by: 'wallet' });
        kept[dev] = r;
        removed = true;
        seen.followed++;
      } else if (what === 13 && r && !isHere(r)) {
        // …and with them again. Removed by the person: new. Else as they were.
        if (removedByPerson(r)) for (const x of saw[dev]) replaced.add(x);
        put(withFrom({ ...blank, blocked: card.blocked }, { src: 'friend', acct: 'x' }), 'wallet', { again: true });
        kept[dev] = undefined;
        seen.again++;
      } else if (what === 9 && r) {
        old.push({ r });
      } else if (what === 10 && old.length) {
        has[dev] = restoreRec(r, old[dice(old.length)].r, how);
        again();
        for (const x of tokens(texts(hiddenCard(has[dev])))) saw[dev].add(x);
        restored = true;
        seen.restored++;
      } else {
        const from = devs[dice(devs.length)];
        if (has[from]) {
          take(dev, has[from]);
          for (const x of saw[from]) saw[dev].add(x);
          for (const b of blocks[from]) blocks[dev].add(b);
        }
      }
      // Stored and read back in between, as on a real device.
      if (has[dev] && !dice(4)) {
        const back = cleanRec(ID, JSON.parse(JSON.stringify(has[dev])));
        expect(back).toEqual(has[dev]!);
      }
    }
    const all = devs.flatMap((d) => (has[d] ? [has[d]] : []));
    if (!all.length) continue;
    // Without a removal one answer comes out of any order; with one, once every device has added what it kept.
    if (!removed) {
      const one = all.reduce((a, b) => mergeRec(a, b));
      expect([...all].reverse().reduce((a, b) => mergeRec(a, b))).toEqual(one);
      for (const r of all) expect(mergeRec(one, r)).toEqual(one);
    }
    for (const [i, r] of all.entries()) expect(mergeRec(all[0], r)).toEqual(i ? mergeRec(r, all[0]) : r);
    let server = all[0];
    const round = () => {
      for (const d of devs) {
        take(d, server);
        server = mergeRec(server, has[d]!);
      }
    };
    for (let i = 0; i < 3; i++) round();
    const end = server;
    round();
    expect(server).toEqual(end);
    for (const d of devs) expect(has[d]).toEqual(end);
    const says = tokens(texts(hiddenCard(end)));
    if (!isHere(end)) {
      expect(JSON.stringify(end)).not.toContain('<');
      seen.erased++;
    } else for (const t of written) if (!replaced.has(t)) expect(says).toContain(t);
    // With one text only it is exact. With several, an old one may also have gone into somebody's notes: kept, not lost.
    if (run % 2 && !restored && !removed) {
      seen.exact++;
      for (const t of replaced) expect(says).not.toContain(t);
    }
    if (says.size > 1) seen.both++;
    const stands = devs.some((d) => [...blocks[d]].some((b) => !lifted.has(b)));
    if (stands) {
      expect(end.v?.blocked).toEqual(['*']);
      seen.blocked++;
    } else if (!restored) expect(hiddenCard(end).blocked).toEqual([]);
  }
  // It did try all of it.
  for (const k of Object.keys(seen) as (keyof typeof seen)[]) expect([k, seen[k] > 50]).toEqual([k, true]);
}, 60_000);

test('what the wallet does by itself never beats a person, whichever is later', () => {
  const t = 1e12;
  const mine = changeRec(
    ID,
    undefined,
    { ...blank, name: 'Annie', notes: 'met in May', blocked: ['*'] },
    { by: 'person', now: t, dev: 'a' },
  )!;
  const made = changeRec(ID, undefined, withFrom(blank, { src: 'friend', acct: 'x' }), {
    by: 'wallet',
    now: t * 2,
    dev: 'b',
  })!;
  for (const r of [mergeRec(mine, made), mergeRec(made, mine)])
    expect(r.v).toMatchObject({
      name: 'Annie',
      notes: 'met in May',
      blocked: ['*'],
      from: [{ src: 'friend', acct: 'x' }],
    });
  // Not even on the same card, seen: it clears no text and lifts no block.
  const after = changeRec(ID, mine, blank, { by: 'wallet', now: t * 2, dev: 'b' })!;
  expect(after.v).toMatchObject({ name: 'Ann', notes: 'met in May', blocked: ['*'] });
});

test('a card from before fields had dates: its notes are kept beside another device’s', () => {
  const was = (v: Partial<Card>, at: number, dev: string): Recs => ({
    [ID]: { id: ID, v: { ...blank, ...v }, at, dev },
  });
  const r = mergeRecs(was({ notes: 'one', phone: '1' }, 5, 'a'), was({ notes: 'two' }, 9, 'b'))[ID];
  expect(r.v).toMatchObject({ notes: 'two\none', phone: '1' });
});

/** As store.ts does it: what a person writes on a card, and cards of one person becoming one. */
const book = (dev: string) => {
  let now = 1e12;
  const b = {
    recs: {} as Recs,
    later: (ms: number) => void (now += ms),
    write: (i: Ident, change: Partial<Card>) => {
      const id = cardId(i);
      const c = b.recs[id]?.v ?? withFrom(blankCard(i), { src: 'note', acct: '' });
      const how: Stamp = { by: 'person', now: (now += 1000), dev };
      b.recs = dropOldRemovals(
        { ...b.recs, [id]: changeRec(id, b.recs[id], { ...c, ...change }, how) ?? b.recs[id] },
        now,
      );
    },
    join: () => {
      const ids = Object.keys(b.recs).filter((id) => isHere(b.recs[id]));
      const how: Stamp = { by: 'wallet', now: (now += 1000), dev };
      const keep = keeperOf(ids);
      for (const id of ids)
        if (id !== keep) {
          b.recs[keep] = joinRecs(b.recs[keep], b.recs[id], how);
          b.recs[id] = removeRec(b.recs[id], how, keep);
        }
      b.recs = dropOldRemovals(b.recs, now);
    },
    take: (from: Recs) => {
      b.recs = dropOldRemovals(sweepMoved(mergeRecs(b.recs, from), { by: 'wallet', now: (now += 1000), dev }), now);
    },
    said: () =>
      JSON.stringify(
        Object.keys(b.recs)
          .sort()
          .flatMap((id) => b.recs[id].v ?? []),
      ),
  };
  return b;
};
const LONG = ['alexandersmith@x.test', 'alexandersmith@y.test'];

test('the same long name at two paymail servers, joined into one card: every note is there', () => {
  const b = book('a');
  b.write({ identityKey: KEY }, { notes: 'uno' });
  b.write({ paymail: LONG[0] }, { notes: 'dos' });
  b.write({ paymail: LONG[1] }, { notes: 'tres' });
  b.join();
  expect(b.recs[ID].v!.notes.split('\n').sort()).toEqual(['dos', 'tres', 'uno']);
});

for (const [when, ms] of [
  ['soon', 0],
  ['a year later, its removal long forgotten', 365 * 86_400_000],
] as const)
  test(`a card made again and joined a second time, ${when}: every note is there`, () => {
    const b = book('a');
    b.write({ identityKey: KEY }, { notes: 'one' });
    b.write({ paymail: 'ann@x.test' }, { notes: 'two' });
    b.join();
    b.write({ identityKey: KEY }, { paymail: 'ann@new.test' });
    b.later(ms);
    b.write({ paymail: 'ann@x.test' }, { notes: 'three' });
    b.join();
    expect(b.recs[ID].v!.notes.split('\n').sort()).toEqual(['one', 'three', 'two']);
  });

test('a note changed elsewhere while its card was joined here: what it says now is there', () => {
  const [a, b] = [book('a'), book('b')];
  a.write({ identityKey: KEY }, { notes: 'one' });
  a.write({ paymail: LONG[0] }, { notes: 'before' });
  b.take(a.recs);
  a.join();
  b.write({ paymail: LONG[0] }, { notes: 'after' });
  b.take(a.recs);
  a.take(b.recs);
  for (const x of [a, b]) {
    x.join();
    // The older text may stay beside it: from here it can't be told whether the one who wrote the new one had seen it.
    for (const t of ['one', 'after']) expect(x.recs[ID].v!.notes).toContain(t);
  }
});

/** Long names, cards joined again and again, paymails that change: on one device, and on three that sync now and then. */
for (const [count, runs] of [
  [1, 1000],
  [3, 300],
])
  test(`${runs} random histories of joined cards on ${count} device(s): no note is lost`, () => {
    let seed = 7;
    const dice = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const WHO: Ident[] = [{ identityKey: KEY }, { handle: 'alexandersmith' }, ...LONG.map((paymail) => ({ paymail }))];
    const lost: string[] = [];
    let joins = 0;
    for (let run = 0; run < runs; run++) {
      const devs = ['a', 'b', 'c'].slice(0, count).map(book);
      const written: string[] = [];
      const check = (b: (typeof devs)[number], what: string) =>
        written.forEach((t) => !b.said().includes(t) && lost.push(`${run} ${what} ${t}`));
      for (let i = 0; i < 14; i++) {
        const b = devs[dice(count)];
        const what = dice(10);
        const who = WHO[dice(WHO.length)];
        const has = b.recs[cardId(who)]?.v;
        if (what < 5) {
          const t = `<${i}>`;
          written.push(t);
          const field = (['notes', 'notes', 'nick', 'phone'] as const)[dice(4)];
          // Typed after what is there, as a person who takes nothing away.
          b.write(
            who,
            field === 'notes' || has?.[field] ? { notes: `${has?.notes ?? ''}\n${t}`.trim() } : { [field]: t },
          );
        } else if (what < 8) {
          b.join();
          joins++;
        } else if (what < 9) b.write({ identityKey: KEY }, { paymail: dice(2) ? `new${i}@x.test` : LONG[dice(2)] });
        else if (count > 1) b.take(devs[dice(count)].recs);
        else b.later(dice(2) * 200 * 86_400_000);
        if (count === 1) check(b, 'at once');
      }
      for (let round = 0; round < 3; round++)
        for (const b of devs) {
          for (const x of devs) b.take(x.recs);
          b.join();
        }
      for (const b of devs) for (const x of devs) b.take(x.recs);
      for (const b of devs) check(b, 'in the end');
      expect(new Set(devs.map((b) => b.said())).size).toBe(1);
    }
    expect(joins).toBeGreaterThan(2 * runs);
    expect({ runs: new Set(lost.map((l) => l.split(' ')[0])).size, first: lost[0] }).toEqual({
      runs: 0,
      first: undefined,
    });
  });

test('a line the wallet writes in empty notes is there when the card is read back', () => {
  const how: Stamp = { by: 'wallet', now: 5, dev: 'a' };
  const r = changeRec(ID, undefined, { ...blank, notes: 'Used to be ann@one.test' }, how)!;
  expect(cleanRec(ID, JSON.parse(JSON.stringify(r)))!.v!.notes).toBe('Used to be ann@one.test');
});

test('…and one added to notes that have no date doesn’t replace them', () => {
  const how = (by: Stamp['by']): Stamp => ({ by, now: 5, dev: 'a' });
  const r = changeRec(ID, undefined, { ...blank, notes: 'plays chess' }, how('wallet'))!;
  const more = changeRec(ID, r, { ...blank, notes: 'plays chess\nUsed to be ann@one.test' }, how('older'))!;
  expect(more.v!.notes).toBe('plays chess\nUsed to be ann@one.test');
});

test('a line the wallet adds to the notes stands beside what was written there on another device', () => {
  const how = (by: Stamp['by'], now: number, dev: string): Stamp => ({ by, now, dev });
  const line = 'Used to be ann@one.test';
  const card = changeRec(ID, undefined, blank, how('person', 1e12, 'a'))!;
  const here = changeRec(ID, card, { ...blank, notes: line }, how('older', 1e12 + 1, 'a'))!;
  const there = changeRec(ID, card, { ...blank, notes: 'plays chess' }, how('person', 1e12 + 2, 'b'))!;
  for (const r of [mergeRec(here, there), mergeRec(there, here)])
    expect(r.v!.notes.split('\n').sort()).toEqual([line, 'plays chess']);
  // On the note itself: one text, that the person can change or clear.
  const both = changeRec(ID, there, { ...blank, notes: `plays chess\n${line}` }, how('older', 1e12 + 3, 'b'))!;
  expect(both.v!.notes).toBe(`plays chess\n${line}`);
  expect(mergeRec(there, both).v!.notes).toBe(`plays chess\n${line}`);
  const cleared = changeRec(ID, both, blank, how('person', 1e12 + 4, 'b'))!;
  expect(mergeRec(both, cleared).v!.notes).toBe('');
});
