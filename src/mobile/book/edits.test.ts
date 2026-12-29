import { expect, test } from 'bun:test';
import { blankCard, withFrom, type Card, type Rec, type Recs } from './cards';
import { changeRec, cleanRec, hiddenCard, mergeRec, mergeRecs, removeRec, restoreRec, type Stamp } from './edits';

const KEY = `02${'a'.repeat(64)}`;
const ID = `k:${KEY}`;
const blank = blankCard({ identityKey: KEY }, 'Ann');

/**
 * Up to four devices, edits by people and by the wallet, removals, blocks, old copies brought back, and syncing in any
 * order. Beside it, what each device had seen when something was changed, kept by the test alone: whatever nobody saw and
 * replaced has to be there in the end, and whatever somebody did replace has to be gone.
 */
test('3,000 random histories: nothing a person wrote is lost, nobody is unblocked, and all devices end the same', () => {
  let seed = 11;
  const dice = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const seen = { both: 0, blocked: 0, removed: 0, restored: 0, exact: 0 };
  const texts = (c: Card) => [c.nick, c.phone, c.email, c.birthday, c.notes].join('\n');
  const tokens = (s: string) => new Set(s.match(/<\d+>/g) ?? []);
  for (let run = 0; run < 3000; run++) {
    const devs = ['a', 'b', 'c', 'd'].slice(0, 2 + dice(3));
    const has: Record<string, Rec | undefined> = {};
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
      const put = (change: Partial<Card>, by: Stamp['by'] = 'person') =>
        (has[dev] = changeRec(ID, r, { ...card, ...change }, { ...how, by }) ?? r);
      const what = dice(12);
      if (what < 4) {
        const k = (
          run % 2 ? (['notes', 'notes', 'notes', 'notes'] as const) : (['notes', 'phone', 'nick', 'notes'] as const)
        )[what];
        const t = `<${++n}>`;
        // Written over what they had removed counts too.
        for (const x of tokens(r ? hiddenCard(r)[k] : '')) replaced.add(x);
        // A number somebody else typed is in the notes too while both stand.
        written.add(t);
        put({ [k]: t });
      } else if (what === 4) {
        put({ blocked: ['*'] });
        if (!card.blocked.length) blocks[dev].add(++n);
      } else if (what === 5 && card.blocked.length) {
        put({ blocked: [] });
        for (const b of blocks[dev]) lifted.add(b);
      } else if (what === 6 && r) {
        has[dev] = removeRec(r, how);
        removed = true;
        seen.removed++;
      } else if (what === 7)
        put({ ...withFrom(r?.v ?? blank, { src: 'friend', acct: 'x' }), ...(r ? {} : blank) }, 'wallet');
      else if (what === 8)
        put({ ...blank, name: `W${dice(3)}` }, 'wallet'); // an empty card, made by the wallet
      else if (what === 9 && r) {
        old.push({ r });
      } else if (what === 10 && old.length) {
        has[dev] = restoreRec(r, old[dice(old.length)].r, how);
        restored = true;
        seen.restored++;
      } else {
        const from = devs[dice(devs.length)];
        if (has[from]) {
          has[dev] = mergeRec(r, has[from]);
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
    const end = all.reduce((a, b) => mergeRec(a, b));
    expect([...all].reverse().reduce((a, b) => mergeRec(a, b))).toEqual(end);
    for (const r of all) expect(mergeRec(end, r)).toEqual(end);
    const says = tokens(texts(hiddenCard(end)));
    for (const t of written) if (!replaced.has(t)) expect(says).toContain(t);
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
  for (const k of Object.keys(seen) as (keyof typeof seen)[]) expect([k, seen[k] > 200]).toEqual([k, true]);
});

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
