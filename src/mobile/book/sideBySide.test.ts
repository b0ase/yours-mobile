/**
 * The address book before edits had dates (testing/bookBefore, frozen) beside this one: the old code writes a book, both
 * open that same book, and the same things are done in both. On one device, with no backup, nobody may see a difference.
 */
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { keepGlobals } from '../../testing/stubGlobals';
import { CallsClient } from '../calls/api';
import type { Http } from '../chat/api';
import type { Acct, Card } from './cards';

keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  key: (n: number) => [...mem.keys()][n] ?? null,
  get length() {
    return mem.size;
  },
};
const { blankCard } = await import('./cards');
const { changeRec } = await import('./edits');
const F = await import('../calls/friends');
const Now = await import('./store');
const Before = await import('../../testing/bookBefore/store');
type Code = Pick<
  typeof Before,
  | 'openBook'
  | 'listed'
  | 'addContact'
  | 'removeContact'
  | 'editContact'
  | 'setSender'
  | 'splitNames'
  | 'joinPeople'
  | 'takeBchat'
  | 'leaveBchat'
  | 'refreshFollows'
  | 'answerAway'
  | 'answerMissing'
  | 'writesFree'
  | '_book'
  | '_closeBook'
>;

const K = (c: string) => `02${c.repeat(64)}`;
const accounts: Acct[] = [
  { key: K('1'), address: '1One' },
  { key: K('2'), address: '1Two' },
];
const [ann, bo, cy] = ['a', 'b', 'c'].map(K);
const people = [ann, bo, cy];
const nameOf = (key: string) => ({ [ann]: 'Ann', [bo]: 'Bo', [cy]: 'Cy' })[key] ?? key.slice(0, 8);
const handleOf = (key: string) => nameOf(key).toLowerCase();
const mailOf = (key: string) => `${handleOf(key)}@one.test`;

/** The calls server. Another device of theirs, with the wallet as it was, writes here too. */
type Row = { key: string; name: string; avatar: null; at?: string };
let server: Record<string, Row[]> = {};
/** Does it say when it saved each one? */
let dated = false;
const row = (key: string, name: string): Row => ({
  key,
  name,
  avatar: null,
  ...(dated && { at: new Date(clock).toISOString() }),
});
let account = accounts[0].key;
const http: Http = async ({ method, url, headers, body }) => {
  if (url.endsWith('/session')) {
    const { identity_key } = body as { identity_key: string };
    const expires_at = new Date(Date.now() + 1e7).toISOString();
    return { status: 200, data: { token: `t:${identity_key}`, identity_key, expires_at } };
  }
  const me = headers.Authorization.slice('Bearer t:'.length);
  const list = (server[me] ??= []);
  if (method === 'GET') return { status: 200, data: { friends: list } };
  const key = method === 'POST' ? (body as Row).key : new URL(url).searchParams.get('key')!;
  server[me] = [...list.filter((r) => r.key !== key), ...(method === 'POST' ? [row(key, (body as Row).name)] : [])];
  return { status: 200, data: { ok: true } };
};

/** What can be done, or happen. `p`: which person, `n`: which of the ways. */
type Step = [what: keyof typeof steps, p?: number, n?: number];
const START = Date.parse('2026-06-01T12:00:00Z');
let clock = START;
const later = (ms: number) => setSystemTime(new Date((clock += ms)));
const heard = async () => {
  for (let i = 0; i < 3; i++) await F.refreshFriends();
};
/** Per person and field: what the old code has shown since the person last removed them, or changed that field. */
const had = new Map<string, Set<string>>();
const removed = new Set<string>();
/** They brought somebody back: under the name the card had. */
let brought = false;
/** They said, by hand, that these may not write without a stamp: that stays so when they are added again elsewhere. */
const stamped = new Set<string>();
const PLAIN = ['nick', 'phone', 'email', 'birthday', 'favourite', 'paymail', 'handle'] as const;
/** What a card says, one by one. */
const facts = (c: Card): [field: string, value: string][] => [
  ...PLAIN.flatMap((k): [string, string][] => (c[k] ? [[k, String(c[k])]] : [])),
  ...c.notes.split('\n').flatMap((l): [string, string][] => (l ? [['notes', l]] : [])),
  ...c.writesFree.map((a): [string, string] => ['writesFree', a]),
];
const blank = { notes: '', writesFree: [] as string[] } as unknown as Card;
const note = (key: string, c: Card) => {
  for (const f of facts(c)) had.set(key, (had.get(key) ?? new Set()).add(f.join(' ')));
};

const cardsOf = (c: Code, key: string) =>
  Object.values(c._book()!.recs).filter(
    (r) => r.v && (r.v.identityKey === key || r.v.handle === handleOf(key) || r.v.paymail === mailOf(key)),
  );
const edit = (c: Code, key: string, change: Partial<Card>) => {
  const ids = cardsOf(c, key).map((r) => r.id);
  if (c === Before) note(key, { ...blank, ...change });
  c.editContact(ids, { identityKey: key, handle: null, paymail: null, address: null, name: nameOf(key) }, change);
};
const start = async (c: Code) => {
  Before._closeBook();
  Now._closeBook();
  F._closeFriends();
  const client = new CallsClient(http, { identityKey: async () => account, sign: async () => '00' }, 'https://x');
  F._useClient(() => client);
  c.openBook(accounts, null);
  await heard();
};
const steps = {
  add: async (c: Code, key: string, n: number) => {
    const more = [{}, { paymail: mailOf(key) }, { notes: 'met at the fair' }, { imported: true }][n % 4];
    if (c === Before) note(key, { ...blank, ...more } as Card);
    await c.addContact({ key, name: nameOf(key), ...more });
  },
  remove: (c: Code, key: string) => c.removeContact(cardsOf(c, key).map((r) => r.id)),
  write: (c: Code, key: string, n: number) =>
    edit(
      c,
      key,
      [
        { notes: `note ${n}` },
        { nick: `nick ${n}` },
        { phone: `0${n}` },
        { email: `${n}@post.test` },
        { favourite: true },
        { birthday: '05-01' },
        { notes: '' },
        { writesFree: [] },
      ][n % 8],
    ),
  block: (c: Code, key: string, n: number) =>
    void c.setSender(
      account,
      key,
      [{ blocked: true }, { blocked: false }, { trusted: true }, { trusted: false }][n % 4],
    ),
  /** The name they were known by turns out to be somebody else's. */
  notTheirs: (c: Code, key: string) =>
    c.splitNames(new Set([`${mailOf(key)}|${key}`, `$${handleOf(key)}|${key}`, `${mailOf(key)}|null`])),
  /** Their cards turn out to be one person's. */
  join: (c: Code, key: string) => c.joinPeople([cardsOf(c, key).map((r) => r.id)]),
  bchat: (c: Code, key: string, n: number) =>
    c.takeBchat('me', n % 2 ? [{ handle: handleOf(key), name: nameOf(key) }] : []),
  leaveBchat: (c: Code, key: string) => c.leaveBchat('me', handleOf(key)),
  follow: (c: Code, key: string, n: number) => {
    const follows = n % 2 ? [{ address: `1${nameOf(key)}`, name: nameOf(key) }] : [];
    mem.set('bwallet.feed.follows', JSON.stringify(follows));
    c.refreshFollows();
  },
  /** On their other device. */
  addedElsewhere: (_c: Code, key: string, n: number) => {
    const me = accounts[n % 2].key;
    server[me] = [
      ...(server[me] ?? []).filter((r) => r.key !== key),
      row(key, n % 3 ? nameOf(key) : `${nameOf(key)} B`),
    ];
  },
  removedElsewhere: (_c: Code, key: string, n: number) => {
    const me = accounts[n % 2].key;
    server[me] = (server[me] ?? []).filter((r) => r.key !== key);
  },
  answer: (c: Code, _key: string, n: number) => {
    c.answerAway(n % 2 > 0);
  },
  answerMissing: (c: Code, _key: string, n: number) => {
    c.answerMissing(n % 2 > 0);
  },
  /** The other account is opened. */
  account: (_c: Code, _key: string, n: number) => {
    account = accounts[n % 2].key;
  },
  restart: (c: Code) => start(c),
};
const run = async (c: Code, todo: Step[]) => {
  for (const [what, p = 0, n = 0] of todo) {
    later(60_000);
    const key = people[p];
    const there = cardsOf(c, key).length > 0;
    await steps[what](c, key, n);
    await heard();
    if (c === Now) continue;
    if (what === 'answer' && n % 2) brought = true;
    if (what === 'write' && n % 8 === 7) stamped.add(key);
    // An import says nothing about it, so a stamp is needed then too.
    if (what === 'add') stamped[n % 4 === 3 ? 'add' : 'delete'](key);
    if (what === 'remove' && there) had.delete(key);
    if (what === 'remove' || what === 'leaveBchat') removed.add(nameOf(key));
    for (const k of people) for (const { v } of cardsOf(c, k)) note(k, v!);
  }
};

/** Everything a person can see or notice. */
const seen = (c: Code) => {
  const lines = (s: string) => s.split('\n').filter(Boolean).sort();
  return {
    cards: Object.values(c._book()!.recs)
      .flatMap((r) => (r.v ? [{ id: r.id, ...r.v }] : []))
      .map(({ id, notes, from, blocked, trusted, writesFree, ...card }) => ({
        id,
        ...card,
        notes: lines(notes),
        from: from.map((f) => `${f.src} ${f.acct}`).sort(),
        blocked: [...blocked].sort(),
        trusted: [...trusted].sort(),
        writesFree: [...writesFree].sort(),
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    asked: (c === Now ? Now.awayContacts() : F.friendsNews().away).map((a) => a.name).sort(),
    missing: F.friendsNews().missing.map((f) => f.name),
    lists: Object.fromEntries(accounts.map((a) => [a.address, (server[a.key] ?? []).map((r) => r.name).sort()])),
  };
};
/**
 * What went wrong: whatever the old code shows and this one doesn't, and whatever this one shows that wasn't so before.
 * These differences are meant, because the old code dropped what the person had written:
 *  - somebody only blocked or trusted now, or who came back, still has it;
 *  - where it can't be put back by itself, the person is asked;
 *  - whoever the person removed themselves isn't asked about any more.
 */
const faults = ({ old, now }: Awaited<ReturnType<typeof both>>): string[] => {
  const out: string[] = [];
  for (const k of ['missing', 'lists'] as const)
    if (!Bun.deepEquals(old[k], now[k])) out.push(`${k}: ${JSON.stringify(old[k])} > ${JSON.stringify(now[k])}`);
  const texts = (name: string) => [...(had.get(people.find((p) => name.startsWith(nameOf(p))) ?? '') ?? [])];
  for (const name of now.asked)
    if (!old.asked.includes(name) && !texts(name).some((f) => !f.startsWith('writesFree'))) out.push(`asked: ${name}`);
  for (const name of old.asked)
    if (!now.asked.some((n) => n[0] === name[0]) && !removed.has(name.slice(0, 3).trim()))
      out.push(`not asked: ${name}`);
  for (const id of new Set([...old.cards, ...now.cards].map((c) => c.id))) {
    const [a, b] = [old, now].map((s) => s.cards.find((c) => c.id === id));
    if (!b) {
      out.push(`gone: ${id}`);
      continue;
    }
    const said = (c: typeof b) => facts({ ...c, notes: c.notes.join('\n') } as never).map((f) => f.join(' '));
    const key = people.find((p) => p === b.identityKey || handleOf(p) === b.handle || mailOf(p) === b.paymail) ?? '';
    const [x, y] = [a ? said(a) : [], said(b)];
    // In the notes now: an older number, or a name of theirs that turned out to be somebody else's.
    const once = (f: string) =>
      f.startsWith('notes ') &&
      [...(had.get(key) ?? [])].some((h) => h.endsWith(` ${f.slice(6).replace(/^Used to be [$]?/, '')}`));
    for (const f of y) if (!x.includes(f) && !had.get(key)?.has(f) && !once(f)) out.push(`new: ${f}`);
    if (!a) {
      // Written after they were gone from the list: a card of the person's own.
      if (b.from.join() !== 'note ' || !y.length) out.push(`there: ${id}`);
      continue;
    }
    const free = y.includes('writesFree *');
    // What adding somebody brings is for when they have no notes, and here the person's own are still there.
    const own = y.some((f) => f.startsWith('notes ') && !x.includes(f));
    const meant = (f: string) =>
      f.startsWith('writesFree') ? free || stamped.has(key) : own && f === 'notes met at the fair';
    for (const f of x) if (!y.includes(f) && !meant(f)) out.push(`lost: ${f}`);
    if (a.name !== b.name && !a.identityKey?.startsWith(a.name) && !brought) out.push(`name: ${a.name} > ${b.name}`);
    for (const k of ['blocked', 'trusted'] as const)
      if (!Bun.deepEquals(a[k], b[k])) out.push(`${k}: ${a[k]} > ${b[k]}`);
    const more = b.from.filter((f) => !a.from.includes(f) && f !== 'mail ' && f !== 'note ');
    if (more.length || a.from.some((f) => !b.from.includes(f))) out.push(`from: ${a.from} > ${b.from}`);
  }
  return out;
};
/** The old code writes a book; then `after` is done in it by the old code and by this one. */
const both = async (before: Step[], after: Step[]) => {
  mem.clear();
  // The old code never forgets the name it was given first, so it is always this one.
  mem.set('bwallet.book.device', '"here"');
  had.clear();
  removed.clear();
  stamped.clear();
  brought = false;
  clock = START;
  // A list that comes back without most of its people is doubted, so each has two who stay.
  server = Object.fromEntries(accounts.map((a) => [a.key, [row(K('e'), 'Di'), row(K('f'), 'Ed')]]));
  account = accounts[0].key;
  later(0);
  await start(Before);
  await run(Before, before);
  const [book, lists, at, who] = [[...mem], structuredClone(server), clock, account];
  const out = [];
  for (const c of [Before, Now] as Code[]) {
    mem.clear();
    for (const [k, v] of book) mem.set(k, v);
    server = structuredClone(lists);
    account = who;
    clock = at;
    later(0);
    await start(c);
    await run(c, after);
    out.push(seen(c));
  }
  return { old: out[0], now: out[1] };
};
const closeAll = () => {
  Before._closeBook();
  Now._closeBook();
  F._closeFriends();
};
beforeEach(closeAll);
afterEach(() => void setSystemTime());
afterAll(closeAll);

const noteOf = (s: ReturnType<typeof seen>, key: string) => s.cards.find((c) => c.identityKey === key)?.notes;

describe('found once: lost after the update, kept before it', () => {
  test('a name that was somebody else’s: the line that says so stays', async () => {
    const r = await both([['add', 0, 1]], [['notTheirs', 0], ['restart'], ['restart']]);
    expect(noteOf(r.old, ann)).toEqual(['Used to be ann@one.test']);
    expect(r.now).toEqual(r.old);
  });
  test('…also when the card is joined with one that has a note', async () => {
    const r = await both(
      [
        ['add', 0, 1],
        ['bchat', 0, 1],
        ['notTheirs', 0],
      ],
      [['restart'], ['write', 0, 0], ['join', 0], ['restart']],
    );
    expect(r.now).toEqual(r.old);
  });
  const kept: Step[] = [
    ['add', 0, 0],
    ['write', 0, 0],
    ['removedElsewhere', 0, 0],
  ];
  test('removed elsewhere before the update, not answered, and added by hand after it: with their note', async () => {
    const r = await both(kept, [['add', 0, 0]]);
    expect(noteOf(r.old, ann)).toEqual(['note 0']);
    expect(r.now).toEqual(r.old);
  });
  test('…or added again elsewhere', async () => {
    const r = await both(kept, [['addedElsewhere', 0, 2]]);
    expect(noteOf(r.old, ann)).toEqual(['note 0']);
    expect(r.now).toEqual(r.old);
  });
});

describe('found by the runs below, once in thousands', () => {
  const kept: Step[] = [
    ['add', 0, 2],
    ['removedElsewhere', 0, 0],
  ];
  test('back from what the old book had kept: a line the wallet adds doesn’t replace their note', async () => {
    const r = await both(kept, [['addedElsewhere', 0, 2], ['add', 0, 1], ['notTheirs', 0], ['restart']]);
    expect(noteOf(r.old, ann)).toEqual(['Used to be ann@one.test', 'met at the fair']);
    expect(r.now).toEqual(r.old);
  });
  test('renamed, gone and back under another name: that is what they are called', async () => {
    const r = await both(
      [['add', 0, 2]],
      [
        ['addedElsewhere', 0, 12],
        ['removedElsewhere', 0, 0],
        ['addedElsewhere', 0, 22],
      ],
    );
    expect(r.old.cards.find((c) => c.identityKey === ann)?.name).toBe('Ann');
    expect(r.now).toEqual(r.old);
  });
  test('added by hand with a note, while an older address of theirs was kept: both are there', async () => {
    const r = await both(
      [
        ['add', 0, 3],
        ['write', 0, 3],
        ['removedElsewhere', 0, 0],
      ],
      [
        ['write', 0, 11],
        ['add', 0, 2],
      ],
    );
    expect(noteOf(r.old, ann)).toEqual(['met at the fair']);
    expect(noteOf(r.now, ann)).toEqual(['3@post.test', 'met at the fair']);
  });
});

describe('and then a note comes from another device, that had never seen this one’s', () => {
  const id = `k:${ann}`;
  /** Their card as it is on a device that has the backup too. */
  const fromElsewhere = () => {
    const card = { ...blankCard({ identityKey: ann }, 'Ann'), notes: 'plays chess' };
    const rec = changeRec(id, undefined, card, { by: 'person', now: clock, dev: 'there' })!;
    Now.takeRecs(account, { [id]: rec });
    return Now._book()!.recs[id].v!.notes.split('\n').sort();
  };
  test('a note the old book had kept, back with the person', async () => {
    await both(
      [
        ['add', 0, 2],
        ['removedElsewhere', 0, 0],
      ],
      [['addedElsewhere', 0, 2]],
    );
    expect(fromElsewhere()).toEqual(['met at the fair', 'plays chess']);
  });
  test('the line about a name that was somebody else’s', async () => {
    await both([['add', 0, 1]], [['notTheirs', 0]]);
    expect(fromElsewhere()).toEqual(['Used to be ann@one.test', 'plays chess']);
  });
});

/** The same ones each time. After a change to the book: BOOK_RUNS=60000, about two minutes. */
const RUNS = Number(process.env.BOOK_RUNS ?? 1500);
test(
  `${RUNS} books written by the old code, and the same steps in both`,
  async () => {
    const often = ['add', 'write', 'write', 'notTheirs', 'removedElsewhere', 'addedElsewhere', 'restart'] as const;
    const kinds = [...(Object.keys(steps) as (keyof typeof steps)[]), ...often];
    const wrong: unknown[] = [];
    for (let seed = 1; seed <= RUNS; seed++) {
      let x = seed * 2654435761;
      const rnd = (n: number) => {
        x = (Math.imul(x ^ (x >>> 15), 2246822507) + 0x9e3779b9) | 0;
        return ((x ^ (x >>> 13)) >>> 0) % n;
      };
      const some = (n: number) =>
        Array.from({ length: n }, (): Step => [kinds[rnd(kinds.length)], rnd(4) ? 0 : 1 + rnd(2), rnd(24)]);
      const [a, b]: Step[][] = [
        [['add', 0, rnd(24)], ...some(1 + rnd(7))],
        [...some(1 + rnd(6)), ['restart']],
      ];
      dated = seed % 2 > 0;
      const r = await both(a, b);
      const bad = faults(r);
      if (bad.length) wrong.push({ seed, bad, a, b, ...r });
    }
    expect(wrong.slice(0, 1)).toEqual([]);
  },
  Math.max(60_000, RUNS * 5),
);
