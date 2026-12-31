import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Acct } from './cards';

const store = new Map<string, string>();
let room = true;
const g = globalThis as { localStorage?: unknown; chrome?: unknown };
const real = { localStorage: g.localStorage, chrome: g.chrome };
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (!room && /book/.test(k)) throw new Error('QuotaExceededError');
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
  key: (n: number) => [...store.keys()][n] ?? null,
  get length() {
    return store.size;
  },
};
const kept = new Map<string, string>();
/** Chrome gives stored objects back with their fields in alphabetical order. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [z]) => (a < z ? -1 : 1))
            .map(([k, x]) => [k, sorted(x)]),
        )
      : v;
let writes = 0;
const area = {
  get: async (k: string) => (kept.has(k) ? { [k]: sorted(JSON.parse(kept.get(k)!)) } : {}),
  set: async (v: Record<string, unknown>) => {
    writes++;
    for (const [k, x] of Object.entries(v)) kept.set(k, JSON.stringify(x));
  },
};
const chrome = { storage: { local: area } };
const ours = g.localStorage;
afterAll(() => void Object.assign(g, real));

const B = await import('./store');
const A = await import('./appBook');
const { provenLabel } = await import('../chat/contacts');

// Keys of this file's own: CI runs every test file in one process, and the friends list remembers whose is open.
const K = (c: string) => `03${`e${c}`.repeat(32)}`;
const [me, mira, bo, cy] = ['1', 'a', 'b', 'c'].map(K);
const accounts: Acct[] = [{ key: me, address: '1Me' }];
const friends = (...people: [string, string][]) =>
  store.set(`bwallet.calls.friends.${me}`, JSON.stringify(people.map(([key, name]) => ({ key, name, avatar: null }))));
const settled = () => B._appsSettled();
const open = async () => {
  B._closeBook();
  B.openBook(accounts, null);
  await settled();
};
const told = async (since = 0, now?: number) => A.contactsSince((await A.readAppBook(me, area, now))!, since);
const named = async (name: string) => (await told()).contacts.find((c) => c.name === name)!;
const cards = () => Object.values(B._book()!.recs).flatMap((r) => (r.v ? [r.v] : []));
let n = 0;
/** As the background does it: plan against what the apps see, then the yes waits for the wallet page. */
const save = async (name: string, fields: import('../../services/contactsAction').ContactFields) => {
  const plan = A.planSave(A.knownIn((await A.readAppBook(me))!), fields);
  await A.queueSave({
    id: `s${n++}`,
    me,
    at: 1,
    name: plan.to?.name ?? name,
    to: plan.to?.id ?? null,
    fields: plan.fields,
  });
};

beforeEach(async () => {
  g.chrome = chrome;
  g.localStorage = ours;
  room = true;
  await settled();
  store.clear();
  kept.clear();
  B._closeBook();
});

describe('what the apps see', () => {
  test('nothing at all is not an empty list; another account gets neither', async () => {
    expect(await A.readAppBook(me)).toBeNull();
    await open();
    expect(await told()).toMatchObject({ contacts: [], total: 0, whole: true });
    expect(await A.readAppBook(K('9'))).toBeNull();
    expect(await A.readAppBook('')).toBeNull();
  });

  test('only the fields they are given, whatever else is on the card; and the id says nothing', async () => {
    friends([mira, 'Mira']);
    await open();
    const id = B.listed()![0].id;
    B.editContact(
      [id],
      { identityKey: mira, name: 'Mira' },
      {
        nick: 'Mimi',
        notes: 'SECRET note',
        birthday: '1990-01-01',
        address: '1SecretAddress',
        email: 'mira@example.com',
        phone: '0123',
        favourite: true,
        avatar: 'https://img.example/m.png',
        trusted: ['*'],
        writesFree: [me],
      },
    );
    await settled();
    const { contacts } = await told();
    expect(contacts).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{24}$/) as unknown as string,
        name: 'Mira',
        identityKey: mira,
        email: 'mira@example.com',
        phone: '0123',
        avatar: 'https://img.example/m.png',
        favourite: true,
        updated: expect.any(Number) as unknown as number,
      },
    ]);
    // Nor is any of it lying where the background reads.
    // The salt and the ids are random hex, which can hold "1990" by chance: left out of what is searched.
    const text = kept.get(A.APP_BOOK)!.replace(/"[0-9a-f]{24,}"/g, '""');
    for (const no of ['SECRET', 'Mimi', '1990', '1SecretAddress', 'trusted', 'writesFree', 'friend'])
      expect(text).not.toContain(no);
  });

  test('a picture that is not a link is left out', async () => {
    friends([mira, 'Mira']);
    await open();
    B.editContact([B.listed()![0].id], { identityKey: mira, name: 'Mira' }, { avatar: 'data:image/png;base64,AAAA' });
    await settled();
    expect((await named('Mira')).avatar).toBeUndefined();
  });

  test('an agent’s own contacts are never given, and the person’s stay as they were', async () => {
    friends([mira, 'Mira']);
    await open();
    const before = kept.get(A.APP_BOOK);
    const agent = { key: K('8'), address: '1Agent' };
    store.set(`bwallet.calls.friends.${agent.key}`, JSON.stringify([{ key: bo, name: 'Customer', avatar: null }]));
    B.openBook(accounts, null, agent);
    await settled();
    expect(await A.readAppBook(agent.key)).toBeNull();
    expect(kept.get(A.APP_BOOK)).toBe(before!);
  });

  test('somebody blocked goes from the answer, and comes back when unblocked', async () => {
    friends([mira, 'Mira'], [bo, 'Bo']);
    await open();
    const first = await told();
    const undo = B.setSender(me, mira, { blocked: true });
    await settled();
    const after = await told(first.upTo);
    expect(after).toMatchObject({
      contacts: [],
      removed: [first.contacts.find((c) => c.name === 'Mira')!.id],
      total: 1,
    });
    expect(kept.get(A.APP_BOOK)).not.toContain(mira);
    undo();
    await settled();
    expect((await told(after.upTo)).contacts.map((c) => c.name)).toEqual(['Mira']);
  });
});

describe('whose a name is', () => {
  test('a $name is theirs, with their key, only while it was looked up lately', async () => {
    friends([mira, '$mira']);
    await open();
    expect(await named('$mira')).toMatchObject({ verified: false });
    expect((await named('$mira')).identityKey).toBeUndefined();
    const before = await told();
    const now = Date.now();
    await A.noteProofs({ [provenLabel('$mira', mira)]: true }, area, now);
    const [yes] = (await told(before.upTo)).contacts;
    expect(yes).toMatchObject({ name: '$mira', handle: 'mira', identityKey: mira });
    expect(yes.verified).toBeUndefined();
    // A day on, nobody has looked: told again, as not known.
    const [later] = (await told(yes.updated, now + A.PROOF_KEPT_MS)).contacts;
    expect(later).toMatchObject({ id: yes.id, verified: false });
    expect(later.identityKey).toBeUndefined();
  });

  test('a name that is somebody else’s now takes the key away at once', async () => {
    friends([mira, '$mira']);
    await open();
    await A.noteProofs({ [provenLabel('$mira', mira)]: true });
    await A.noteProofs({ [provenLabel('$mira', mira)]: false });
    expect(await named('$mira')).toMatchObject({ verified: false });
    expect((await named('$mira')).identityKey).toBeUndefined();
  });

  test('a name this wallet has paid at another key is never looked up here, nor taken as theirs', async () => {
    store.set('bwallet.names.seenKeys', JSON.stringify({ mira: cy }));
    friends([mira, '$mira']);
    await open();
    expect(A.namesToCheck((await A.readAppBook(me))!)).toEqual([]);
    await A.noteProofs({ [provenLabel('$mira', mira)]: true });
    expect(await named('$mira')).toMatchObject({ verified: false });
  });

  test('an unproven name never stands beside a proven one', async () => {
    friends([mira, '$somebodyelse']);
    await open();
    B.editContact([B.listed()![0].id], { identityKey: mira, name: '' }, { handle: 'mira', paymail: 'm@evil.example' });
    await settled();
    await A.noteProofs({ [provenLabel('$mira', mira)]: true });
    const [c] = (await told()).contacts;
    expect(c).toMatchObject({ name: '$mira', handle: 'mira', identityKey: mira });
    expect(JSON.stringify(c)).not.toContain('evil');
    expect(JSON.stringify(c)).not.toContain('somebodyelse');
  });

  test('with no key, only bChat’s own list says a $name is theirs', async () => {
    await open();
    B.takeBchat('$me', [{ handle: 'ann', name: 'Ann' }]);
    B.editContact([], { handle: 'cy', name: 'Cy' }, { notes: 'x' });
    await settled();
    const [ann, c] = [await named('Ann'), await named('Cy')];
    expect(ann).toMatchObject({ handle: 'ann' });
    expect(ann.verified).toBeUndefined();
    expect(c).toMatchObject({ handle: 'cy', verified: false });
  });
});

describe('keeping up to date', () => {
  test('nothing new is nothing; a change and a removal come once; the wallet writes only when something changed', async () => {
    friends([mira, 'Mira'], [bo, 'Bo']);
    await open();
    const a = await told();
    expect(a).toMatchObject({ whole: true, total: 2, removed: [] });
    const w = writes;
    await open();
    expect(await told(a.upTo)).toEqual({ contacts: [], removed: [], upTo: a.upTo, total: 2 });
    expect(writes).toBe(w);
    const id = (name: string) => B.listed()!.find((c) => c.name === name)!.id;
    B.editContact([id('Bo')], { identityKey: bo, name: 'Bo' }, { phone: '555' });
    await B.removeContact([id('Mira')]);
    await settled();
    const b = await told(a.upTo);
    expect(b.contacts.map((c) => c.phone)).toEqual(['555']);
    expect(b.removed).toEqual([a.contacts.find((c) => c.name === 'Mira')!.id]);
    expect(b.whole).toBeUndefined();
    expect(await told(b.upTo)).toMatchObject({ contacts: [], removed: [] });
  });

  test('one saved and one edited are the only two that changed, though Chrome stores fields in its own order', async () => {
    friends([mira, 'Mira'], [bo, 'Bo'], [cy, 'Cy']);
    await open();
    const a = await told();
    const w = writes;
    await A.readAppBook(me);
    expect(writes).toBe(w);
    const id = B.listed()!.find((c) => c.name === 'Bo')!.id;
    B.editContact([id], { identityKey: bo, name: 'Bo' }, { phone: '555' });
    await settled();
    await save('Dee', { handle: 'dee' });
    await open();
    expect((await told(a.upTo)).contacts.map((c) => c.name).sort()).toEqual(['Bo', 'Dee']);
  });

  test('2,000 an answer, and page by page everyone comes once', async () => {
    friends(
      ...Array.from({ length: 2100 }, (_, i): [string, string] => [`02${i.toString(16).padStart(64, '0')}`, `P${i}`]),
    );
    await open();
    const seen: string[] = [];
    let page = await told();
    expect(page).toMatchObject({ whole: true, more: true, total: 2100 });
    for (;;) {
      expect(page.contacts.length).toBeLessThanOrEqual(2000);
      seen.push(...page.contacts.map((c) => c.id));
      if (!page.more) break;
      page = await told(page.upTo);
      expect(page.whole).toBeUndefined();
    }
    expect(new Set(seen).size).toBe(2100);
    expect(seen.length).toBe(2100);
  });

  test('another person’s wallet, or a store that was cleared: the app starts again', async () => {
    friends([mira, 'Mira']);
    await open();
    const a = await told();
    kept.clear();
    await new Promise((go) => setTimeout(go, 5));
    await open();
    const b = await told(a.upTo);
    expect(b.whole).toBe(true);
    expect(b.contacts[0].id).not.toBe(a.contacts[0].id);
    store.clear();
    B._closeBook();
    B.openBook([{ key: K('7'), address: '1Other' }], null);
    await settled();
    expect(await A.readAppBook(me)).toBeNull();
  });
});

describe('saving', () => {
  test('somebody new: what was said yes to and no more; no trust, no free writing, no star', async () => {
    await open();
    await save('Dee', { handle: 'dee', email: 'dee@example.com' });
    expect(cards()).toEqual([]); // it waits for the wallet page
    await open();
    expect(cards()).toEqual([
      expect.objectContaining({
        name: 'Dee',
        handle: 'dee',
        paymail: null,
        identityKey: null,
        email: 'dee@example.com',
        phone: '',
        favourite: false,
        blocked: [],
        trusted: [],
        writesFree: [],
      }) as never,
    ]);
    expect(kept.get(A.APP_SAVES)).toBe('[]');
    expect(await named('Dee')).toMatchObject({ handle: 'dee', verified: false });
  });

  test('somebody they have: only what is empty is filled', async () => {
    friends([mira, 'Mira']);
    await open();
    B.editContact(
      [B.listed()![0].id],
      { identityKey: mira, name: 'Mira' },
      { handle: 'mira', email: 'old@example.com' },
    );
    await settled();
    const [was] = cards();
    await save('Someone Else', { handle: 'mira', email: 'new@example.com', phone: '0123' });
    await open();
    expect(cards()).toEqual([{ ...was, phone: '0123' }]);
  });

  test('a name that is on another card is not put on this one, so two people never become one', () => {
    const base = { name: 'x', handle: null, paymail: null, email: '', phone: '' };
    const have = [
      { ...base, id: 'one', handle: 'ann' },
      { ...base, id: 'two', paymail: 'bo@example.com' },
    ];
    expect(A.planSave(have, { handle: 'ann', paymail: 'bo@example.com' })).toEqual({ to: have[0], fields: {} });
    // The same name written the other way.
    expect(A.planSave(have, { paymail: 'ann@bwalletx.com' })).toEqual({ to: have[0], fields: {} });
    // An email two contacts share says nothing about which.
    const twins = [1, 2].map((i) => ({ ...base, id: `${i}`, email: 'home@example.com' }));
    expect(A.planSave(twins, { email: 'home@example.com' }).to).toBeNull();
  });

  test('a $name or paymail somebody is saved under is theirs: it is never put on another card', async () => {
    friends([mira, '$mallory'], [bo, 'carl@example.com'], [cy, 'Carl']);
    await open();
    const have = A.knownIn((await A.readAppBook(me))!);
    const of = (name: string) => have.find((c) => c.name === name)!;
    expect(A.planSave(have, { handle: 'mallory', phone: '0123' })).toEqual({
      to: of('$mallory'),
      fields: { phone: '0123' },
    });
    expect(A.planSave(have, { handle: 'mallory', paymail: 'carl@example.com' }, of('Carl')).fields).toEqual({});
    B.editContact(
      [B.listed()!.find((c) => c.name === 'Carl')!.id],
      { identityKey: cy, name: 'Carl' },
      { email: 'c@example.com' },
    );
    await settled();
    await save('Carl', { email: 'c@example.com', handle: 'mallory' });
    await open();
    expect(await named('Carl')).toMatchObject({ identityKey: cy });
    expect((await named('Carl')).verified).toBeUndefined();
  });

  test('with only a phone number: kept, once however often it is saved, beside others like it', async () => {
    await open();
    await save('Plumber', { phone: '+44 20 7946 0000' });
    await save('Baker', { phone: '+44 20 7946 0001' });
    await open();
    await save('Plumber', { phone: '+442079460000' });
    await open();
    expect(
      cards()
        .map((c) => c.name)
        .sort(),
    ).toEqual(['Baker', 'Plumber']);
    const { mergeContacts } = await import('../chat/contacts');
    const shown = mergeContacts([], [], [], null, new Set(), B.listed()!);
    expect(new Set(shown.map((c) => c.id)).size).toBe(2);
  });

  test('no room on the device: it keeps waiting, and is filed when there is', async () => {
    await open();
    await save('Dee', { handle: 'dee' });
    room = false;
    await open();
    expect(kept.get(A.APP_SAVES)).toContain('dee');
    room = true;
    await open();
    expect(cards().map((c) => c.name)).toEqual(['Dee']);
    expect(kept.get(A.APP_SAVES)).toBe('[]');
  });

  test('another wallet on this device never takes it in', async () => {
    await open();
    await save('Dee', { handle: 'dee' });
    B._closeBook();
    B.openBook([{ key: K('7'), address: '1Other' }], null);
    await settled();
    expect(cards()).toEqual([]);
    expect(kept.get(A.APP_SAVES)).toContain('dee');
  });

  test('somebody blocked who is saved stays blocked, and stays out of the answers', async () => {
    friends([mira, 'Mira']);
    await open();
    B.editContact([B.listed()![0].id], { identityKey: mira, name: 'Mira' }, { handle: 'mira' });
    B.setSender(me, mira, { blocked: true });
    await settled();
    await save('Mira', { handle: 'mira', phone: '0123' });
    await open();
    expect(cards()).toEqual([expect.objectContaining({ phone: '0123', blocked: ['*'] }) as never]);
    expect(await told()).toMatchObject({ contacts: [], total: 0 });
  });
});
