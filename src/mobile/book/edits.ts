/**
 * How edits of one contact made on several devices come together. Pure.
 *
 * Every field has its own date and says who set it:
 *  - A person's edit is dated when it is made, and replaces what that device had seen. Two edits made apart, neither
 *    having seen the other, are both kept: of a text both texts are shown, of a block the block stays.
 *  - A change the wallet makes by itself (a name from the friends list, a picture, a proven key) gets no date. It counts
 *    as a step on top of the value it changed, so it never beats an edit a person made after that value. It never clears
 *    a text and never lifts a block.
 *  - Removing erases what the card said, here and in the record: that keeps only when each field was changed, so a text it
 *    had seen never comes back with somebody added again, and any block. The later of removing it and editing it, by a
 *    person, says whether the card is there; an edit made later elsewhere brings what that device still has. Somebody
 *    blocked where the removal wasn't known stays blocked, as a sender only.
 *
 * Merging gives the same answer in any order, however often: an edit is kept while no other side has seen and replaced it.
 * (After a removal, a text only one device had is on that device alone until its person answers: store.ts Gone. What was
 * written on a card while another device joined it into another one waits in its record: sweepMoved.)
 */
import {
  blankCard,
  both,
  cleanIdent,
  holds,
  joinCards,
  JOINED,
  KNOWN,
  sameValue,
  text,
  unknownFields,
  where,
  type Card,
  type Rec,
  type Recs,
  type Src,
} from './cards';

/** [date, device, steps the wallet took since, value]. Date 0, no device: nobody's but the wallet's. No value: as on the card. */
export type Version = [at: number, dev: string, steps: number, v?: unknown];
/** `s`: the edits that stand; none when it was erased. `c`: the last edit seen of each device, when that says more than `s` does. */
export type Field = { s: Version[]; c?: Record<string, number> };
/** By field; `from|<src>|<acct>` for each place the card came from; LIFE for whether it is there at all. */
export type Fields = Record<string, Field>;
export type By = 'person' | 'wallet' | 'older';
export type Stamp = {
  /** 'older': what a person wrote before there was an address book. When isn't known. */
  by: By;
  now: number;
  dev: string;
  /** The name isn't something the person typed: it is only what the card is called. */
  named?: false;
  /** The wallet has seen them added again since the person removed them. */
  again?: true;
  /** Removing: how the friends server had them, by account (its own time of saving). */
  was?: Record<string, string>;
};

const LIFE = '#';
const FROM = 'from|';
const WAS = 'was|';
const TEXTS = ['nick', 'phone', 'email', 'birthday'] as const;
/** One can stand on the card; another typed apart goes to the notes. */
const ONE = [...TEXTS, 'name', 'paymail'] as const;
/** Found out by the wallet, whoever is editing. */
const FOUND = ['identityKey', 'handle', 'paymail', 'address', 'avatar'];
const LISTS: readonly string[] = ['blocked', 'trusted', 'writesFree'];
const isText = (k: string) => k === 'notes' || (TEXTS as readonly string[]).includes(k);
/** What only a person says about somebody. */
const isTheirs = (k: string) => isText(k) || k === 'favourite' || k === 'blocked' || k === 'trusted' || !KNOWN.has(k);
/** Dates below this only count what a device brought in from its older lists. */
const UNDATED = 1_000_000;
/** What the device that removed them had seen by then: the last edit of each device. */
const SEEN = WAS;
/** Joined into another card: which one. */
const MOVED = JOINED;
const inside = (k: string) => k === LIFE || k.startsWith(WAS);
/** What a removed card is still known by, for as long as it is blocked. */
const isWho = (k: string) => k === 'name' || (FOUND.includes(k) && k !== 'avatar');
/** What removing takes away: all but the dates, a block and the lists it was in. */
const isErased = (k: string) => !inside(k) && !k.startsWith(FROM) && k !== 'blocked';

type State = Record<string, { s: Version[]; c: Record<string, number> }>;

/** One text for one value, whatever order its fields are in. */
const textOf = (v: unknown): string =>
  JSON.stringify(v ?? null, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );
const fuller = (a: unknown, b: unknown): number => {
  const [x, y] = [textOf(a), textOf(b)];
  return x.length - y.length || (x === y ? 0 : x > y ? 1 : -1);
};
/** Latest first. */
const order = (a: Version, b: Version) =>
  b[0] - a[0] || b[2] - a[2] || (a[1] === b[1] ? 0 : a[1] < b[1] ? 1 : -1) || fuller(b[3], a[3]);
const seenIn = (s: Version[]): Record<string, number> => {
  const c: Record<string, number> = {};
  for (const [at, dev] of s) if (dev) c[dev] = Math.max(c[dev] ?? 0, at);
  return c;
};
/** Has that side seen this one (and, not having it any more, replaced it)? Anything a person set replaces the wallet's own. */
const replaced = (f: State[string], [at, dev]: Version) => (dev ? (f.c[dev] ?? -1) >= at : Object.keys(f.c).length > 0);

/** The wallet's word where a person's was erased: a step on top of the last edit there was, so that one stays gone. */
const onTop = (c: Record<string, number>, v: unknown): Version => {
  const [dev, at] = Object.entries(c).sort(([d, m], [e, n]) => n - m || (d < e ? 1 : -1))[0];
  return [at, dev, 1, v];
};
const mergeField = (a: State[string] | undefined, b: State[string] | undefined): State[string] => {
  if (!a || !b) return (a ?? b)!;
  const same = (x: Version) => (y: Version) => x[0] === y[0] && x[1] === y[1];
  const s = a.s.flatMap((x) => {
    const y = b.s.find(same(x));
    // The same edit on both sides: with the wallet's later step, or the one that says more.
    if (y) return [x[2] - y[2] || fuller(x[3], y[3]) ? ((x[2] - y[2] || fuller(x[3], y[3])) > 0 ? x : y) : x];
    return replaced(b, x) ? [] : [x];
  });
  s.push(...b.s.filter((y) => !a.s.some(same(y)) && !replaced(a, y)));
  const c = { ...a.c };
  for (const [dev, at] of Object.entries(b.c)) c[dev] = Math.max(c[dev] ?? 0, at);
  return { s: s.sort(order), c };
};

/* ── What the card says ──────────────────────────────────────────────────────────────── */

const lines = (a: string, b: string): string => {
  if (!b || a.includes(b)) return a;
  const have = new Set(a.split('\n'));
  return [a, ...b.split('\n').filter((l) => !have.has(l))].filter(Boolean).join('\n');
};
const has = (v: unknown) =>
  v !== null && v !== undefined && v !== '' && v !== false && !(Array.isArray(v) && !v.length);
const valueOf = (k: string, s: Version[]): unknown => {
  if (s.length === 1) return s[0][3];
  const all = s.map((x) => x[3]);
  if (k === 'notes') return all.reduce((a: string, v) => lines(a, v as string), '');
  if (k === 'favourite') return all.some(Boolean);
  if (LISTS.includes(k)) return [...all.map((v) => v as string[]).reduce(both)].sort();
  return all.find(has) ?? all[0];
};
/** The whole card, there or removed. */
const cardOf = (st: State): Card => {
  const out: Record<string, unknown> = { ...blankCard({}), name: '' };
  const from: Card['from'] = [];
  for (const k of Object.keys(st).sort()) {
    if (inside(k) || !st[k].s.length) continue;
    if (k.startsWith(FROM)) {
      const at = k.indexOf('|', FROM.length);
      if (st[k].s[0][3]) from.push({ src: k.slice(FROM.length, at) as Src, acct: k.slice(at + 1) });
    } else out[k] = valueOf(k, st[k].s);
  }
  // Two numbers typed apart: the later one where it was typed, the other in the notes.
  for (const k of ONE)
    for (const [, dev, , v] of st[k]?.s ?? [])
      if (dev && v && v !== out[k]) out.notes = lines(out.notes as string, v as string);
  return { ...(out as unknown as Card), from };
};
/** LIFE says true, or when it was removed. */
const isThere = (st: State) => st[LIFE]?.s[0]?.[3] === true;
/** It went into another card, and nobody has said anything about it since. */
const isMoved = (st: State) => !isThere(st) && (st[MOVED]?.s[0]?.[0] ?? -1) > st[LIFE].s[0][0];
export const isHere = (r: Rec | undefined): boolean => !!r && isThere(unpack(r));
/**
 * Whether what is erased in `a` says anything about `b`. Erased by a person: about what is older than that. By the wallet,
 * which only follows a list: about nothing. (Each step of the wallet's on LIFE turns it round, so an odd number means the
 * person had said the opposite.)
 */
const erasedFor = (a: State, b: State): boolean => {
  const life = a[LIFE].s[0];
  if (!life[2] && isThere(a)) return true; // the person's own card: what it doesn't have, they took away
  const byPerson = isThere(a) === life[2] % 2 > 0;
  return byPerson && order(life, b[LIFE].s[0]) <= 0;
};
/**
 * From a book kept before edits had dates: gone because a friends list no longer had them, not because the person said so
 * on this device. Its one date says neither.
 */
export const goneFromList = (r: Rec): Rec => ({ ...r, f: { [LIFE]: { s: [[r.at, r.dev || '?', 1, r.at]] } } });
/** The card, or what is left of a removed one. */
export const hiddenCard = (r: Rec): Card => cardOf(unpack(r));
/** Removed by the person, here or elsewhere: only they bring it back. */
export const removedByPerson = (r: Rec | undefined): boolean => {
  if (!r) return false;
  const [, dev, steps, v] = unpack(r)[LIFE].s[0];
  return v !== true && !!dev && !steps;
};
/** The person took them out of this account's friends: on which device, and how the server had them then. */
export const saidNotFriend = (r: Rec, acct: string): { dev: string; was?: string } | null => {
  const st = unpack(r);
  const flag = st[`${FROM}friend|${acct}`]?.s[0];
  const said = removedByPerson(r) ? st[LIFE].s[0] : flag && !flag[3] && flag[1] && !flag[2] ? flag : null;
  const was = st[WAS + acct]?.s[0]?.[3];
  return said && { dev: said[1], ...(typeof was === 'string' && was ? { was } : {}) };
};

/* ── As it is stored ─────────────────────────────────────────────────────────────────── */

const isDate = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const cleanValue = (k: string, v: unknown): unknown => {
  if (k === LIFE) return v === true || isDate(v) ? v : 0;
  if (k === SEEN) return text(v, 1_000);
  if (k === MOVED) return text(v, 300);
  if (k.startsWith(WAS)) return text(v, 60);
  if (k === 'favourite' || k.startsWith(FROM)) return v === true;
  if (LISTS.includes(k)) return where(v);
  if (k === 'identityKey' || k === 'handle' || k === 'paymail' || k === 'address')
    return typeof v === 'string' ? cleanIdent({ [k]: v })[k] : null;
  if (k === 'avatar') return typeof v === 'string' ? v : null;
  if (!KNOWN.has(k)) return v;
  return text(v, { name: 200, nick: 80, phone: 40, email: 254, birthday: 40 }[k] ?? 20_000);
};
/** A card from before fields had dates: what a person says about somebody has the card's, the rest is the wallet's. */
const undated = (r: Rec, st: State = {}): State => {
  const add = (k: string, v: unknown, dated: boolean) => {
    if (st[k] || !has(v)) return;
    const s: Version[] = [dated ? [r.at, r.dev || '?', 0, v] : [0, '', 0, v]];
    st[k] = { s, c: seenIn(s) };
  };
  const whole = !r.f;
  // Of a removed one nothing is on the card: what it said is in `f`.
  if (r.v && (whole || !st[LIFE] || isThere(st))) {
    const { from, ...rest } = r.v;
    for (const [k, v] of Object.entries(rest)) add(k, v, whole && isTheirs(k));
    for (const f of from) add(`${FROM}${f.src}|${f.acct}`, true, false);
  }
  const s: Version[] = [[r.at, r.dev || '?', 0, r.v ? true : r.at]];
  st[LIFE] ??= { s, c: seenIn(s) };
  return st;
};
const unpack = (r: Rec): State => {
  const st: State = {};
  for (const [k, f] of Object.entries(r.f ?? {})) {
    if (k === '__proto__' || k === 'from' || !Array.isArray(f?.s)) continue;
    const s = f.s.flatMap((x): Version[] =>
      Array.isArray(x) && isDate(x[0]) && typeof x[1] === 'string'
        ? [[x[0], x[1], isDate(x[2]) ? x[2] : 0, cleanValue(k, x.length > 3 ? x[3] : (r.v as never)?.[k])]]
        : [],
    );
    const c = seenIn(s);
    for (const [dev, at] of Object.entries(f.c ?? {})) if (isDate(at)) c[dev] = Math.max(c[dev] ?? 0, at);
    // The wallet's own goes once a person has set it.
    const stand = Object.keys(c).length ? s.filter((x) => x[1]) : s;
    if (stand.length || Object.keys(c).length) st[k] = { s: stand.sort(order), c };
  }
  return undated(r, st);
};
/** Blocked, though removed: a sender only, in no list. */
const senderOnly = (c: Card): Card => ({
  ...blankCard(c, c.name),
  blocked: c.blocked,
  trusted: c.trusted,
  from: [{ src: 'mail', acct: '' }],
});
const pack = (id: string, st: State): Rec => {
  const there = isThere(st);
  if (!there) {
    const blocked = (st.blocked?.s ?? []).some((x) => where(x[3]).length);
    // Only a person's removal says that what it saw is to stay gone; the wallet's follows a list, and says nothing.
    const byPerson = st[LIFE].s[0][2] % 2 === 0;
    // Went into another card: what was written here apart from that, which the join hadn't seen, waits to go too (sweepMoved).
    const moved = isMoved(st);
    st = Object.fromEntries(
      Object.entries(st).flatMap(([k, x]): [string, State[string]][] =>
        !isErased(k) || (blocked && (isWho(k) || k === 'trusted'))
          ? [[k, x]]
          : moved && isTheirs(k)
            ? [[k, { s: x.s.filter((v) => v[1] && has(v[3])), c: x.c }]]
            : byPerson || moved
              ? [[k, { s: [], c: x.c }]]
              : [],
      ),
    );
  }
  const card = cardOf(st);
  const v = there ? card : card.blocked.length ? senderOnly(card) : null;
  const f: Fields = {};
  let last: Version = [0, '', 0];
  for (const k of Object.keys(st).sort()) {
    const { s, c } = st[k];
    if (!s.length) {
      if (Object.keys(c).length) f[k] = { s: [], c };
      continue;
    }
    if (order(s[0], last) < 0) last = s[0];
    const shown =
      there && s.length === 1 && !inside(k) && (k.startsWith(FROM) ? !!s[0][3] : sameValue(card[k as 'name'], s[0][3]));
    const own = seenIn(s);
    const more = Object.keys(c).some((d) => c[d] !== own[d]);
    // The wallet's own, as the card says; or nothing at all.
    if (!more && s.length === 1 && !s[0][1] && !s[0][2] && k !== LIFE && (shown || !has(s[0][3]))) continue;
    f[k] = {
      s: shown && !k.startsWith(FROM) ? [[s[0][0], s[0][1], s[0][2]]] : s,
      ...(more ? { c: Object.fromEntries(Object.entries(c).sort(([a], [b]) => (a < b ? -1 : 1))) } : {}),
    };
  }
  // What the notes show there was typed elsewhere on the card: read back, it isn't a note of its own.
  if (there && card.notes && !f.notes && !has(st.notes?.s[0]?.[3])) f.notes = { s: [[0, '', 0, '']] };
  const gone = there ? 0 : Number(st[LIFE].s[0][3]) || 0;
  return { id, v, at: Math.max(last[0], gone), dev: last[1], f };
};

/** A record as stored or as another device sent it, or null when it isn't one. */
export const cleanRec = (id: string, r: unknown): Rec | null => {
  const x = r as Rec | null;
  if (!x || typeof x !== 'object' || !Number.isFinite(x.at)) return null;
  const v = x.v as (Partial<Card> & Record<string, unknown>) | null;
  if (typeof v !== 'object') return null;
  const card = v && {
    ...unknownFields(v),
    ...(Object.fromEntries(
      [...KNOWN].filter((k) => k !== 'from').map((k) => [k, cleanValue(k, v[k])]),
    ) as unknown as Card),
    from: Array.isArray(v.from)
      ? v.from.flatMap((f) => (f && typeof f.src === 'string' && typeof f.acct === 'string' ? [f] : []))
      : [],
  };
  const f = x.f && typeof x.f === 'object' && !Array.isArray(x.f) ? x.f : undefined;
  // A field over the limit went from the card, so its dates go too.
  const kept =
    f &&
    Object.fromEntries(
      Object.entries(f).filter(([k]) => KNOWN.has(k) || inside(k) || k.startsWith(FROM) || !x.v || k in x.v),
    );
  return pack(id, unpack({ id, v: card, at: x.at, dev: text(x.dev, 40), ...(kept && { f: kept }) }));
};

/* ── Coming together ─────────────────────────────────────────────────────────────────── */

export const mergeRec = (a: Rec | undefined, b: Rec): Rec => {
  if (!a || a === b) return b;
  const [x, y] = [unpack(a), unpack(b)];
  // There or not is one answer, never two: the later one.
  const s = [x[LIFE].s[0], y[LIFE].s[0]].sort(order).slice(0, 1);
  const out: State = { [LIFE]: { s, c: seenIn(s) } };
  const there = isThere(out);
  // A side whose erasing says nothing about the other: only what it does have counts.
  const only = (g: State[string] | undefined, whole: boolean) =>
    !g || whole ? g : g.s.length ? { s: g.s, c: seenIn(g.s) } : undefined;
  const [p, q] = [erasedFor(x, y), erasedFor(y, x)];
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (k === LIFE) continue;
    const [m, n] = [x[k], y[k]];
    if (there && isErased(k)) {
      const [a, b] = [only(m, p), only(n, q)];
      if (a || b) out[k] = mergeField(a, b);
    } else if (!there && isWho(k) && m && n && !m.s.length !== !n.s.length) {
      // Erased on one side: a sender who is blocked keeps the name the other has.
      const { c } = mergeField(m, n);
      const s = (m.s.length ? m.s : n.s).map((v) => (v[1] || !Object.keys(c).length ? v : onTop(c, v[3])));
      out[k] = { s, c };
    } else out[k] = mergeField(m, n);
  }
  return pack(b.id, out);
};
export const mergeRecs = (a: Recs, b: Recs): Recs => {
  const out = { ...a };
  for (const r of Object.values(b)) out[r.id] = mergeRec(out[r.id], r);
  return out;
};

/* ── Changing one ────────────────────────────────────────────────────────────────────── */

/** After everything this card has seen. */
const nextDate = (st: State, now: number) =>
  Math.max(now, 1 + Math.max(0, ...Object.values(st).flatMap((f) => [...f.s.map((v) => v[0]), ...Object.values(f.c)])));
const added = (k: string, old: unknown, v: unknown): unknown => {
  if (LISTS.includes(k)) return where(v).filter((a) => !where(old).includes(a));
  if (k === 'notes' && old && (v as string).startsWith(old as string))
    return (v as string).slice((old as string).length).trim();
  return v;
};
const set = (st: State, k: string, v: unknown, how: Stamp, at: number, old?: unknown) => {
  const was = st[k];
  if (how.by === 'person' && !FOUND.includes(k) && !(k === 'name' && how.named === false)) {
    st[k] = { s: [[at, how.dev, 0, v]], c: { ...was?.c, [how.dev]: at } };
    return;
  }
  if (how.by === 'older' && isTheirs(k)) {
    // Before everything that has a date; beside what is there, never instead of it. This device's own go together.
    const next = (was?.c[how.dev] ?? 0) + 1;
    const more = added(k, old, v);
    // Nor is what nobody dated lost by it. To a note the wallet adds a line, whenever that was written.
    const own = was?.s.find((x) => !x[1] || (x[1] === how.dev && (k === 'notes' || x[0] < UNDATED)));
    const all = !own
      ? more
      : k === 'notes'
        ? lines(own[3] as string, more as string)
        : LISTS.includes(k)
          ? both(where(own[3]), where(more))
          : v;
    const s = [...(was?.s ?? []).filter((x) => x[1] && x !== own), [next, how.dev, 0, all] as Version].sort(order);
    st[k] = { s, c: { ...was?.c, [how.dev]: next } };
    return;
  }
  if (!was) {
    st[k] = { s: [[0, '', 0, v]], c: {} };
    return;
  }
  if (!was.s.length) {
    st[k] = { s: [onTop(was.c, v)], c: was.c };
    return;
  }
  // On what a person says about somebody only the latest is added to: the others stand. The rest is the wallet's to set.
  const s = was.s.map((x, i): Version => (i && isTheirs(k) ? x : [x[0], x[1], x[2] + 1, v]));
  st[k] = { s: s.sort(order), c: was.c };
};
const live = (st: State, there: boolean, how: Stamp, at: number) => {
  const v = there || how.now;
  const by: Version = how.by === 'person' ? [at, how.dev, 0, v] : (st[LIFE]?.s[0] ?? [0, '', -1]);
  if (how.by !== 'person' && st[LIFE] && isThere(st) === there) return;
  const s: Version[] = [how.by === 'person' ? by : [by[0], by[1], by[2] + 1, v]];
  st[LIFE] = { s, c: seenIn(s) };
};
/** The card as it is said to be now. Null: nothing changed, or it isn't the wallet's to change. */
export const changeRec = (id: string, r: Rec | undefined, next: Card, how: Stamp): Rec | null => {
  if (how.by !== 'person' && !how.again && removedByPerson(r)) return null;
  if (r?.v && sameValue(r.v, next)) return null;
  const st = r ? unpack(r) : {};
  const was = cardOf(st);
  const at = nextDate(st, how.now);
  const now = { ...blankCard({}), ...next } as unknown as Record<string, unknown>;
  const old = was as unknown as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter((k) => k !== 'from');
  let changed = keys.filter((k) => !sameValue(old[k], now[k]));
  if (how.by !== 'person')
    // The wallet adds to what a person says about somebody. It takes nothing of it away.
    changed = changed.filter((k) => {
      if (!isTheirs(k)) return true;
      if (LISTS.includes(k)) return where(old[k]).every((a) => holds(where(now[k]), a));
      return has(now[k]);
    });
  // Texts that were typed apart are shown together: with a person's word on one of them, that is what they say.
  else if (changed.some((k) => isText(k) || k === 'name')) {
    const apart = ONE.filter((k) => (st[k]?.s.length ?? 0) > 1);
    if (apart.length) changed = [...new Set([...changed, ...apart, 'notes'])];
  }
  for (const k of changed) set(st, k, now[k], how, at, old[k]);
  const key = (f: Card['from'][number]) => `${FROM}${f.src}|${f.acct}`;
  const [had, has2] = [new Set(was.from.map(key)), new Set(next.from.map(key))];
  for (const k of new Set([...had, ...has2])) if (had.has(k) !== has2.has(k)) set(st, k, has2.has(k), how, at);
  for (const [acct, t] of Object.entries(how.was ?? {})) set(st, WAS + acct, t, how, at);
  live(st, true, how, at);
  return pack(id, st);
};
const lastSeen = (st: State): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [k, f] of Object.entries(st))
    if (isTheirs(k) && !inside(k) && !k.startsWith(FROM))
      for (const [dev, at] of Object.entries(f.c)) out[dev] = Math.max(out[dev] ?? 0, at);
  return out;
};
/**
 * They were removed since `had` and are there again (`now`), and a text of `had` that whoever removed them had never seen
 * went with it. One that was seen is meant to be gone.
 */
export const lostUnseen = (had: Rec, now: Rec): boolean => {
  const [a, b] = [unpack(had), unpack(now)];
  const knew = (a[SEEN]?.s ?? []).map((v) => v[0] + v[1]);
  const seen = (b[SEEN]?.s ?? []).flatMap(([at, dev, , v]) => {
    if (knew.includes(at + dev)) return [];
    try {
      return [JSON.parse(v as string) as Record<string, number>];
    } catch {
      return [{}]; // not known: then nothing was seen
    }
  });
  if (!seen.length) return false;
  const card = cardOf(b) as unknown as Record<string, unknown>;
  const shown = (k: string, v: unknown) =>
    sameValue(card[k], v) || (typeof v === 'string' && (card.notes as string).includes(v));
  return Object.entries(a).some(
    ([k, f]) =>
      (isText(k) || !KNOWN.has(k)) &&
      !inside(k) &&
      !k.startsWith(FROM) &&
      f.s.some(([at, dev, , v]) => dev && has(v) && !shown(k, v) && seen.every((s) => !((s[dev] ?? -1) >= at))),
  );
};
/** `moved`: into this other card (joinRecs), its marks too. */
export const removeRec = (r: Rec, how: Stamp, moved = ''): Rec => {
  const st = unpack(r);
  const at = nextDate(st, how.now);
  if (moved) {
    for (const k of Object.keys(st))
      if (k === 'blocked' || k === 'trusted')
        st[k] = { ...st[k], s: st[k].s.map((x): Version => [x[0], x[1], x[2] + 1, []]) };
      else if (isErased(k)) st[k] = { s: [], c: st[k].c };
    st[MOVED] = { s: [[at, how.dev, 0, moved]], c: { ...st[MOVED]?.c, [how.dev]: at } };
  }
  if (how.by === 'person' && !moved) set(st, SEEN, JSON.stringify(lastSeen(st)), how, at);
  for (const [acct, t] of Object.entries(how.was ?? {})) set(st, WAS + acct, t, how, at);
  if (!moved || isThere(st)) live(st, false, moved ? { ...how, by: 'wallet' } : how, at);
  return pack(r.id, st);
};
/** Two cards of one person: what a person wrote on `other` goes into `keep` with its own date. By the wallet: a key was proven. */
export const joinRecs = (keep: Rec, other: Rec, how: Stamp, card = other.v!): Rec => {
  const st = unpack(keep);
  const from = unpack(other);
  // Another card's edits: having seen this device's here says nothing about them, so they go by a name of their own: that
  // card's, and which time it is joined. Made again after a join it starts empty, and has replaced nothing that went then.
  const name = `~${other.id}~${from[MOVED]?.s[0]?.[0] ?? ''}`;
  for (const [k, f] of Object.entries(from)) {
    if (!isTheirs(k) || inside(k) || k.startsWith(FROM)) continue;
    // A mark the wallet emptied went into another card with an earlier join. It wasn't lifted, so that isn't passed on.
    const s = f.s
      .filter((x) => x[1] && !(x[2] && LISTS.includes(k) && !has(x[3])))
      .map((x): Version => [x[0], x[1] + name, x[2], x[3]]);
    if (s.length) st[k] = mergeField(st[k], { s, c: seenIn(s) });
  }
  const both = pack(keep.id, st);
  return changeRec(keep.id, both, joinCards(both.v!, card), { ...how, by: 'wallet' }) ?? both;
};
/**
 * What was written on a card while another device joined it into the one it is in now, goes there too. Any device does it;
 * until one has, it waits in the record (pack). If that card was removed by the person, only a block stays.
 */
export const sweepMoved = (recs: Recs, how: Stamp): Recs => {
  const out = { ...recs };
  for (const id of Object.keys(recs).sort()) {
    const st = unpack(out[id]);
    if (!isMoved(st)) continue;
    const waits = (k: string) => isTheirs(k) && !inside(k) && !k.startsWith(FROM) && st[k].s.some((v) => has(v[3]));
    if (!Object.keys(st).some(waits)) continue;
    const goesTo = (x: string) => unpack(out[x])[MOVED].s[0][3] as string;
    let to = goesTo(id);
    for (const been = [id]; out[to] && isMoved(unpack(out[to])) && !been.includes(to); to = goesTo(to)) been.push(to);
    if (to !== id && isHere(out[to])) {
      out[to] = joinRecs(out[to], out[id], how, { ...cardOf(st), from: [] });
      out[id] = removeRec(out[id], how, to);
    } else if (Object.keys(st).some((k) => waits(k) && isErased(k) && k !== 'trusted'))
      out[id] = pack(
        id,
        Object.fromEntries(
          Object.entries(st).map(([k, f]) => [k, isErased(k) && !isWho(k) && k !== 'trusted' ? { s: [], c: f.c } : f]),
        ),
      );
  }
  return out;
};
/**
 * An older copy's card, brought back by the person. Nothing written since goes: where both say something, today's stays
 * and the older text is added to the notes. Whoever is blocked now stays blocked, and whoever isn't isn't blocked again.
 */
export const restoreRec = (now: Rec | undefined, old: Rec, how: Omit<Stamp, 'by'>): Rec => {
  if (!old.v || (now?.v && sameValue(now.v, old.v))) return now ?? old;
  if (!now) return changeRec(old.id, undefined, old.v, { ...how, by: 'person' })!;
  const here = hiddenCard(now);
  const card = joinCards(here, old.v);
  if (isThere(unpack(now))) Object.assign(card, { blocked: here.blocked, trusted: here.trusted });
  if (card.blocked.length) card.trusted = here.trusted;
  return changeRec(old.id, now, card, { ...how, by: 'person' }) ?? now;
};
/** Without what belongs to these accounts only. Null: all of it does. */
export const withoutAccounts = (r: Rec, accts: ReadonlySet<string>): Rec | null => {
  const st = unpack(r);
  const from = Object.keys(st).filter((k) => k.startsWith(FROM));
  const theirs = from.filter((k) => accts.has(k.slice(k.indexOf('|', FROM.length) + 1)));
  const lists = LISTS.filter((k) => st[k]?.s.some((x) => (x[3] as string[]).some((a) => accts.has(a))));
  if (!theirs.length && !lists.length) return r;
  if (theirs.length === from.length) return null;
  for (const k of theirs) delete st[k];
  for (const a of accts) delete st[WAS + a];
  for (const k of lists)
    st[k] = {
      ...st[k],
      s: st[k].s.map((x): Version => [x[0], x[1], x[2], (x[3] as string[]).filter((a) => !accts.has(a))]),
    };
  return pack(r.id, st);
};
