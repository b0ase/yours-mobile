import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { CallsClient } from '../calls/api';
import type { Http } from '../chat/api';
import type { Acct, Card, Rec } from './cards';

const store = new Map<string, string>();
const net = { down: false, room: true };
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (!net.room && /book|friends/.test(k)) throw new Error('QuotaExceededError');
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
  key: (n: number) => [...store.keys()][n] ?? null,
  get length() {
    return store.size;
  },
};
const K = (c: string) => `02${c.repeat(64)}`;
const save = (k: string, v: unknown) => void store.set(k, JSON.stringify(v));

/** The calls server: one friends list per identity key, and every write that reached it. */
type Row = { key: string; name: string; avatar?: string | null };
const db: Record<string, Map<string, Row>> = {};
let writes: string[] = [];
let account = '';
const http: Http = async ({ method, url, headers, body }) => {
  if (net.down) throw new Error('offline');
  if (url.endsWith('/session')) {
    const { identity_key } = body as { identity_key: string };
    const expires_at = new Date(Date.now() + 1e7).toISOString();
    return { status: 200, data: { token: `t:${identity_key}`, identity_key, expires_at } };
  }
  const me = headers.Authorization.slice('Bearer t:'.length);
  const list = (db[me] ??= new Map());
  if (method === 'GET') return { status: 200, data: { friends: [...list.values()] } };
  if (method === 'POST') {
    const f = body as Row;
    list.set(f.key, f);
    writes.push(`${nameOf(me)} + ${f.name}`);
  } else {
    const key = new URL(url).searchParams.get('key')!;
    writes.push(`${nameOf(me)} - ${list.get(key)?.name}`);
    list.delete(key);
  }
  return { status: 200, data: { ok: true } };
};
let client = null as CallsClient | null;
const F = await import('../calls/friends');
F._useClient(() => client);
const B = await import('./store');
const mail = await import('../bmail/store');
const { split } = await import('../bmail/route');
const D = await import('./draft');
const { blankCard, sameValue, UNKNOWN_MAX } = await import('./cards');
const { cleanRec } = await import('./edits');
const { newsLines } = await import('../friends/FriendsNotice');
const { canMessage, contactLine, mergeContacts, payTarget, proveLabels, provenLabel, sameContact } =
  await import('../chat/contacts');

/** Three accounts of one person, and the people in them. */
const boase: Acct = { key: K('1'), address: '1Boase' };
const b0asey: Acct = { key: K('2'), address: '1B0asey' };
const bwalletx: Acct = { key: K('3'), address: '1Bwalletx' };
const three = [boase, b0asey, bwalletx];
const nameOf = (key: string) => three.find((a) => a.key === key)?.address.slice(1) ?? key.slice(0, 6);
const [mira, tobias, ann, bo, cy] = ['a', 'b', 'c', 'd', 'e'].map(K);
const list = (a: Acct, ...people: [string, string][]) => {
  const rows = people.map(([key, name]) => ({ key, name, avatar: null }));
  save(`bwallet.calls.friends.${a.key}`, rows);
  db[a.key] = new Map(rows.map((r) => [r.key, r]));
};

const open = async (a: Acct) => {
  account = a.key;
  client = new CallsClient(http, { identityKey: async () => account, sign: async () => '00' }, 'https://x');
  await F.refreshFriends();
};
/** The app is started again: everything in memory is gone. */
const restart = () => {
  B._closeBook();
  B.openBook(three, null);
};
const names = () => (B.listed() ?? []).map((c) => c.name).sort();
const card = (key: string) => (B.listed() ?? []).find((c) => c.identityKey === key)!;
/** What the screens show: the book through mergeContacts. */
const onScreen = (proven: string[] = []) => {
  const all = B.listed()!;
  const friends = all.flatMap((e) =>
    e.identityKey ? [{ key: e.identityKey, name: e.name, avatar: e.avatar, entry: e }] : [],
  );
  const others = all.filter((e) => !e.identityKey);
  return mergeContacts([], friends, [], null, new Set(proven), others);
};
const settled = async () => {
  for (let i = 0; i < 3; i++) await F.refreshFriends().catch(() => undefined);
};

beforeEach(async () => {
  Object.assign(net, { down: false, room: true });
  B._closeBook();
  account = K('9');
  client = new CallsClient(http, { identityKey: async () => account, sign: async () => '00' }, 'https://x');
  await settled();
  store.clear();
  for (const k in db) delete db[k];
  writes = [];
});

// Every test file runs in one process: a book left open would answer for the next one's friends.
afterAll(() => B._closeBook());

describe('three accounts, one person', () => {
  beforeEach(() => {
    list(boase, [mira, 'Mira'], [tobias, 'Tobias'], [ann, 'Ann']);
    list(b0asey, [mira, 'Mira'], [bo, 'Bo']);
    list(bwalletx, [tobias, 'Tobias'], [cy, 'Cy'], [mira, 'Mira']);
  });

  test('everyone from every account is in one list, once', () => {
    B.openBook(three, null);
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Mira', 'Tobias']);
    expect(onScreen().map((c) => c.name)).toEqual(['Ann', 'Bo', 'Cy', 'Mira', 'Tobias']);
    expect(card(mira).from.map((f) => f.acct)).toEqual(three.map((a) => a.key));
  });

  test('the same list whichever account is open, and no account’s server list gets the others’ people', async () => {
    B.openBook(three, null);
    for (const a of three) {
      await open(a);
      await settled();
      expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Mira', 'Tobias']);
    }
    expect(writes).toEqual([]);
    expect([...db[b0asey.key].values()].map((r) => r.name)).toEqual(['Mira', 'Bo']);
  });

  test('it is the same after the app starts again', async () => {
    B.openBook(three, null);
    await open(b0asey);
    restart();
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Mira', 'Tobias']);
  });

  test('the account that is open is never called one that hasn’t been opened, also with no connection', async () => {
    net.down = true;
    B.openBook([boase], null);
    account = boase.key;
    client = new CallsClient(http, { identityKey: async () => account, sign: async () => '00' }, 'https://x');
    await settled();
    expect(names()).toEqual(['Ann', 'Mira', 'Tobias']);
    expect(B.unopened()).toBe(0);
  });

  test('added in one account: seen from every one, and written only to that one', async () => {
    B.openBook(three, null);
    await open(b0asey);
    await B.addContact({ key: K('f'), name: 'Dee' });
    await settled();
    await open(boase);
    expect(names()).toContain('Dee');
    expect(writes).toEqual(['B0asey + Dee']);
  });

  test('somebody only one account’s server knows arrives when that account is opened, and it says so until then', async () => {
    db[bwalletx.key].set(K('f'), { key: K('f'), name: 'Dee' });
    B.openBook(three, null);
    await open(boase);
    expect(names()).not.toContain('Dee');
    expect(B.unopened()).toBe(2);
    await open(b0asey);
    await open(bwalletx);
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Dee', 'Mira', 'Tobias']);
    expect(B.unopened()).toBe(0);
  });

  test('removed: from the book, and from each account’s list when it is next open', async () => {
    B.openBook(three, null);
    await open(boase);
    await B.removeContact([card(mira).id]);
    await settled();
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Tobias']);
    expect(writes).toEqual(['Boase - Mira']);
    await open(b0asey);
    await open(bwalletx);
    await settled();
    expect(writes).toEqual(['Boase - Mira', 'B0asey - Mira', 'Bwalletx - Mira']);
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Tobias']);
    restart();
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Tobias']);
  });

  test('removed and added again, offline too: there', async () => {
    B.openBook(three, null);
    await open(boase);
    for (const down of [false, true]) {
      net.down = down;
      await B.removeContact([card(mira).id]);
      await B.addContact({ key: mira, name: 'Mira' });
      expect(names()).toContain('Mira');
      net.down = false;
      await settled();
      expect(names()).toContain('Mira');
      expect(db[boase.key].has(mira)).toBe(true);
    }
  });

  test('an older wallet removes somebody from one account: still a contact of the others', async () => {
    B.openBook(three, null);
    await open(boase);
    db[boase.key].delete(mira);
    await settled();
    expect(names()).toContain('Mira');
    expect(card(mira).from.map((f) => f.acct)).toEqual([b0asey.key, bwalletx.key]);
  });

  test('…and somebody only that account had goes, with a way back that brings the notes too', async () => {
    B.openBook(three, null);
    await open(boase);
    B.editContact([card(ann).id], { identityKey: ann, name: 'Ann' }, { notes: 'Met in Leeds', nick: 'Annie' });
    db[boase.key].delete(ann);
    await settled();
    expect(names()).not.toContain('Ann');
    expect(F.friendsNews().away.map((f) => f.name)).toEqual(['Ann']);
    B.answerAway(true);
    await settled();
    expect(card(ann)).toMatchObject({ name: 'Ann', notes: 'Met in Leeds', nick: 'Annie' });
    expect(db[boase.key].has(ann)).toBe(true);
  });

  test('the server’s list comes back empty: nobody goes until the person says so', async () => {
    B.openBook(three, null);
    await open(boase);
    db[boase.key].clear();
    await settled();
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Mira', 'Tobias']);
    B.answerMissing(false);
    await settled();
    // Ann was only there. Mira and Tobias are in the other accounts.
    expect(names()).toEqual(['Bo', 'Cy', 'Mira', 'Tobias']);
    expect(db[boase.key].size).toBe(0);
  });

  test('renamed by an older wallet: the new name', async () => {
    B.openBook(three, null);
    await open(boase);
    db[boase.key].set(ann, { key: ann, name: 'Ann Lee' });
    await settled();
    expect(card(ann).name).toBe('Ann Lee');
  });

  test('this device’s copy of an account’s list is lost: nobody is lost with it', async () => {
    B.openBook(three, null);
    await open(boase);
    for (const k of [...store.keys()]) if (k.startsWith('bwallet.calls.friends')) store.delete(k);
    db[boase.key].delete(ann);
    await settled();
    expect(names()).toEqual(['Ann', 'Bo', 'Cy', 'Mira', 'Tobias']);
    expect(db[boase.key].has(ann)).toBe(true);
  });
});

describe('what was written about people', () => {
  test('nicknames, both kinds of notes and favourites come in, joined to the right person; the old places keep theirs', () => {
    list(boase, [mira, 'Mira']);
    list(b0asey, [mira, 'Mira'], [bo, 'Bo']);
    save('bwallet.friends.local.1Boase', {
      nicknames: { [`k:${mira}`]: 'Mimi' },
      notes: { [`k:${mira}`]: 'Plays bass' },
    });
    save(`bwallet.abook.notes.1B0asey.${mira}`, { email: 'm@example.com', phone: '0123', text: 'Birthday in May' });
    save('bwallet.calls.favourites.1B0asey', [
      { id: `k:${bo}`, name: 'Bo', identityKey: bo, handle: null, avatar: null },
    ]);
    const before = JSON.stringify([...store]);
    B.openBook(three, null);
    expect(card(mira)).toMatchObject({
      nick: 'Mimi',
      notes: 'Plays bass\nBirthday in May',
      email: 'm@example.com',
      phone: '0123',
    });
    expect(card(bo).favourite).toBe(true);
    for (const [k, v] of JSON.parse(before) as [string, string][]) expect(store.get(k)).toBe(v);
  });

  test('a note about somebody in no list is kept, on a card of its own', () => {
    save('bwallet.abook.notes.1Boase.zoe@example.com', { email: '', phone: '', text: 'Owes me lunch' });
    B.openBook(three, null);
    expect(B.listed()).toMatchObject([{ paymail: 'zoe@example.com', notes: 'Owes me lunch' }]);
  });

  test('each account is taken in once: what is removed later doesn’t come back from the old places', async () => {
    list(boase, [mira, 'Mira'], [tobias, 'Tobias'], [ann, 'Ann']);
    save('bwallet.friends.local.1Boase', { nicknames: { [`k:${mira}`]: 'Mimi' } });
    B.openBook(three, null);
    await open(boase);
    await B.removeContact([card(mira).id]);
    await settled();
    restart();
    await settled();
    expect(names()).toEqual(['Ann', 'Tobias']);
  });

  test('follows are linked cards: one unfollowed goes, unless something was written about them', () => {
    save('bwallet.feed.follows', [
      { bapId: null, address: '1Aaa', name: 'Fay' },
      { bapId: null, address: '1Bbb', name: 'Gus' },
      { bapId: null, address: '1Ccc', name: 'Hal' },
    ]);
    B.openBook(three, null);
    expect(names()).toEqual(['Fay', 'Gus', 'Hal']);
    B.editContact([], { address: '1Bbb', name: 'Gus' }, { notes: 'Good photos' });
    save('bwallet.feed.follows', [{ bapId: null, address: '1Ccc', name: 'Hal' }]);
    B.refreshFollows();
    expect(names()).toEqual(['Gus', 'Hal']);
    // Not there at all: lost, not unfollowed.
    store.delete('bwallet.feed.follows');
    B.refreshFollows();
    expect(names()).toEqual(['Gus', 'Hal']);
  });

  test('two people of the same name stay two; one person under two proven names becomes one', () => {
    list(boase, [mira, 'Sam'], [tobias, 'Sam']);
    B.takeBchat('me', []);
    B.openBook(three, null);
    expect(names()).toEqual(['Sam', 'Sam']);
    B.takeBchat('me', [
      { handle: 'sam', name: 'Sam S' },
      { handle: 'me', name: 'Myself' },
    ]);
    expect(names()).toEqual(['Sam', 'Sam', 'Sam S']);
    B.editContact(['h:sam'], { handle: 'sam', name: 'Sam S' }, { notes: 'From chess' });
    B.joinPeople([[`k:${mira}`, 'h:sam']]);
    expect(names()).toEqual(['Sam', 'Sam']);
    expect(card(mira)).toMatchObject({ handle: 'sam', notes: 'From chess' });
    B.takeBchat('me', [{ handle: 'sam', name: 'Sam S' }]);
    expect(names()).toEqual(['Sam', 'Sam']);
  });
});

describe('a name on a card is not proof of who has it now', () => {
  const sam = provenLabel('$sam', mira);
  const samMail = provenLabel('sam@example.com', mira);
  beforeEach(async () => {
    list(boase, [mira, 'Mira']);
    B.openBook(three, null);
    await open(boase);
    B.takeBchat('me', [{ handle: 'sam', name: 'Sam S' }]);
    B.joinPeople([[`k:${mira}`, 'h:sam']]);
    B.editContact([`k:${mira}`], { identityKey: mira, name: 'Mira' }, { paymail: 'sam@example.com' });
  });

  test('proven now: paid and written to. Not proven, or not known: shown as not confirmed, never a target', () => {
    expect(onScreen([sam, samMail])).toMatchObject([{ handle: 'sam', paymail: 'sam@example.com' }]);
    const [c] = onScreen();
    expect(c).toMatchObject({ name: 'Mira', handle: null, paymail: null, unconfirmed: '$sam' });
    expect([payTarget(c), canMessage(c)]).toEqual([null, false]);
    expect(contactLine(c)).toBe('$sam (not verified)');
  });

  test('it belongs to another key now: it leaves the card, and nothing written on the card is lost', async () => {
    B.editContact([`k:${mira}`], { identityKey: mira, name: 'Mira' }, { notes: 'From chess' });
    const all = B.listed()!;
    const friends = all.map((e) => ({ key: e.identityKey!, name: e.name, avatar: e.avatar, entry: e }));
    const moved = new Set<string>();
    expect([...(await proveLabels(friends, async () => tobias, moved))]).toEqual([]);
    expect([...moved].sort()).toEqual([sam, samMail].sort());
    B.splitNames(moved);
    expect(card(mira)).toMatchObject({ handle: null, paymail: null, notes: 'From chess\nUsed to be sam@example.com' });
    // Still a bChat contact, as whoever has the name now, and not Mira.
    const apart = onScreen().find((c) => c.handle === 'sam')!;
    expect(apart).toMatchObject({ identityKey: null, sources: ['bchat'] });
    expect(apart.cards).toEqual(['h:sam']);
  });

  test('the name could not be looked up: nothing is split off', async () => {
    const e = card(mira);
    const moved = new Set<string>();
    const friends = [{ key: mira, name: e.name, avatar: null, entry: e }];
    await proveLabels(friends, async () => Promise.reject(new Error('offline')), moved);
    B.splitNames(moved);
    expect(card(mira)).toMatchObject({ handle: 'sam', paymail: 'sam@example.com' });
  });

  test('a card with only a name, and no key: shown, not a target. A bChat contact can still be written to', () => {
    B.editContact([], { paymail: 'zoe@example.com', name: 'zoe@example.com' }, { nick: 'Zoe' });
    B.editContact([], { handle: 'yan', name: '$yan' }, { notes: 'x' });
    B.takeBchat('me', [{ handle: 'ola', name: 'Ola' }]);
    const at = (line: string) => onScreen().find((c) => contactLine(c) === line)!;
    for (const line of ['zoe@example.com (not verified)', '$yan (not verified)']) {
      expect([payTarget(at(line)), canMessage(at(line)), at(line).handle]).toEqual([null, false, null]);
    }
    expect(canMessage(at('$ola'))).toBe(true);
    // The same name proven for somebody with a key: that person's card.
    B.editContact([`k:${mira}`], { identityKey: mira, name: 'Mira' }, { handle: 'yan' });
    expect(onScreen([provenLabel('$yan', mira)]).filter((c) => c.handle === 'yan')).toHaveLength(1);
  });
});

describe('the mailbox', () => {
  const letters = (from: string[]) =>
    from.map((k, i) => ({ id: `m${i}`, from: k, at: 1000 + i, verifiedSats: 0, env: { id: `m${i}`, from: k } }));
  /** Every letter's folder, before the update (this account's own friends) and after it (the address book). */
  const folders = (me: string, isFriend: (k: string) => boolean) => {
    const s = mail.loadMail(me);
    const live = s.received.filter((r) => mail.isLive(r, s.blocked));
    const b = split(live, { isFriend, priceSats: 1000 });
    return {
      inbox: b.inbox.map((r) => r.id),
      requests: b.requests.map((r) => r.id),
      quarantine: s.received.filter((r) => mail.isQuarantined(r, s.blocked)).map((r) => r.id),
      links: s.received.filter((r) => mail.isTrustedSender(s, r.from, isFriend)).map((r) => r.id),
    };
  };

  test('a mailbox from before the update: every letter is in the same folder after it, in every account', async () => {
    list(boase, [mira, 'Mira'], [tobias, 'Tobias']);
    list(b0asey, [bo, 'Bo']);
    list(bwalletx, [cy, 'Cy']);
    const everyone = [mira, tobias, ann, bo, cy, K('f')];
    // Trusted here, blocked there, a friend in only one of them, and somebody written to.
    save(`bw-bmail:${boase.key}`, {
      received: letters(everyone),
      trusted: [ann],
      blocked: [tobias, bo],
      contacts: [K('f')],
    });
    save(`bw-bmail:${b0asey.key}`, { received: letters(everyone), trusted: [mira], blocked: [cy] });
    save(`bw-bmail:${bwalletx.key}`, { received: letters(everyone) });
    const before = three.map((a) => folders(a.key, (k) => F.listOf(a.key).some((f) => f.key === k)));
    expect(before[0]).toEqual({
      inbox: ['m0'],
      requests: ['m5', 'm4', 'm2'],
      quarantine: ['m1', 'm3'],
      links: ['m0', 'm2', 'm5'],
    });

    B.openBook(three, null);
    const after = () => three.map((a) => folders(a.key, (k) => B.writesFree(k, a.key)));
    expect(after()).toEqual(before);
    for (const a of three) {
      await open(a);
      await settled();
    }
    expect(after()).toEqual(before);
    restart();
    expect(after()).toEqual(before);
  });

  test('added by hand: writes free. Imported or followed: needs a stamp. An import doesn’t change a friend', async () => {
    list(boase, [mira, 'Mira']);
    save('bwallet.feed.follows', [{ bapId: null, address: '1Aaa', name: 'Fay' }]);
    B.openBook(three, null);
    await open(boase);
    await B.addContact({ key: tobias, name: 'Tobias' });
    await B.addContact({ key: ann, name: 'ann@example.com', paymail: 'ann@example.com', notes: 'x', imported: true });
    await B.addContact({ key: mira, name: 'Mira', imported: true });
    await settled();
    restart();
    await settled();
    expect([mira, tobias, ann].map((k) => B.writesFree(k, boase.key))).toEqual([true, true, false]);
    expect(B.writesFree(tobias, bwalletx.key)).toBe(true);
    expect(B.writesFree(mira, bwalletx.key)).toBe(false);
    expect(B.listed()!.find((c) => c.address === '1Aaa')?.writesFree).toEqual([]);
    expect(card(ann)).toMatchObject({ paymail: 'ann@example.com', notes: 'x' });
  });

  test('block and trust go through the book, for every account, and undo puts back what was there', () => {
    save(`bw-bmail:${b0asey.key}`, { received: letters([ann]), blocked: [ann] });
    B.openBook(three, null);
    const blocked = (a: Acct) => mail.loadMail(a.key).blocked;
    const undo = B.setSender(boase.key, ann, { blocked: true });
    expect(three.map(blocked)).toEqual([[ann], [ann], [ann]]);
    undo();
    expect(three.map(blocked)).toEqual([[], [ann], []]);
    B.setSender(boase.key, bo, { trusted: true, blocked: false });
    expect(mail.loadMail(boase.key).trusted).toEqual([bo]);
    // A sender is not a contact for that.
    expect(names()).toEqual([]);
  });

  test('free everywhere, then no longer a friend of one account: a stamp there, free in the others', async () => {
    list(boase, [mira, 'Mira'], [bo, 'Bo'], [cy, 'Cy']);
    list(b0asey, [mira, 'Mira']);
    B.openBook(three, null);
    await open(boase);
    B.setSender(boase.key, bo, { trusted: true });
    B.takeBchat('me', [{ handle: 'cy', name: 'Cy' }]);
    B.joinPeople([[`k:${cy}`, 'h:cy']]);
    for (const [key, name] of [
      [mira, 'Mira'],
      [cy, 'Cy'],
    ])
      await B.addContact({ key, name });
    await settled();
    expect(card(mira).writesFree).toEqual(['*']);
    db[boase.key].delete(mira);
    await settled();
    expect(three.map((a) => B.writesFree(mira, a.key))).toEqual([false, true, true]);
    // In no friends list any more, only in bChat's: no longer free anywhere.
    db[boase.key].delete(cy);
    db[boase.key].set(K('f'), { key: K('f'), name: 'Dee' });
    db[boase.key].set(ann, { key: ann, name: 'Ann' });
    await settled();
    await settled();
    B.answerMissing(false);
    expect(card(cy)).toMatchObject({ writesFree: [], handle: 'cy' });
  });

  test('a block reaches what the background reads for every account at once, not only the open one', async () => {
    const data: Record<string, unknown> = {};
    const g = globalThis as { chrome?: unknown };
    const real = g.chrome;
    g.chrome = {
      storage: {
        local: {
          get: async (k: string) => ({ [k]: data[k] }),
          set: async (v: Record<string, unknown>) => void Object.assign(data, v),
        },
      },
    };
    try {
      B.openBook(three, null);
      B.setSender(boase.key, bo, { blocked: true });
      for (const a of three) expect(await mail.readBlockedMirror(a.key)).toEqual(new Set([bo]));
    } finally {
      g.chrome = real;
    }
  });

  test('blocked before the book has opened: kept, also over a restart, and in the book once it opens', () => {
    list(boase, [mira, 'Mira'], [tobias, 'Tobias']);
    B.openBook(three, null);
    const blocked = () => three.map((a) => mail.loadMail(a.key).blocked);
    expect(blocked()).toEqual([[], [], []]);
    B._closeBook();
    B.setSender(boase.key, mira, { blocked: true });
    const undone = B.setSender(boase.key, tobias, { blocked: true });
    undone();
    B._closeBook(); // the app is closed before the book ever opened
    B.openBook(three, null);
    expect(blocked()).toEqual([[mira], [mira], [mira]]);
    restart();
    expect(blocked()).toEqual([[mira], [mira], [mira]]);
    // Applied once: unblocking later isn't undone by the next start.
    B.setSender(boase.key, mira, { blocked: false });
    restart();
    expect(blocked()).toEqual([[], [], []]);
  });

  test('…undone after it opened: not blocked; and never in another person’s book', () => {
    B._closeBook();
    const undo = B.setSender(boase.key, mira, { blocked: true });
    B.openBook([{ key: K('7'), address: '1Other' }], null);
    expect(B._book()!.recs).toEqual({});
    B._closeBook();
    B.openBook(three, null);
    expect(mail.loadMail(boase.key).blocked).toEqual([mira]);
    undo();
    expect(mail.loadMail(boase.key).blocked).toEqual([]);
  });

  test('a contact who was blocked and is removed stays blocked', async () => {
    list(boase, [mira, 'Mira'], [bo, 'Bo'], [cy, 'Cy']);
    save(`bw-bmail:${boase.key}`, { blocked: [mira] });
    B.openBook(three, null);
    await open(boase);
    await B.removeContact([card(mira).id]);
    expect(names()).toEqual(['Bo', 'Cy']);
    expect(mail.loadMail(boase.key).blocked).toEqual([mira]);
  });
});

describe('keeping it', () => {
  test('no room: said so, kept while the app is open, and written once there is room', async () => {
    list(boase, [mira, 'Mira']);
    B.openBook(three, null);
    await open(boase);
    net.room = false;
    expect(await B.addContact({ key: tobias, name: 'Tobias' })).toBe('memory');
    expect(B.editContact([card(mira).id], { identityKey: mira, name: 'Mira' }, { notes: 'Hi' })).toBe(false);
    expect(B.bookUnwritten()).toBe(true);
    expect(names()).toEqual(['Mira', 'Tobias']);
    net.room = true;
    B.editContact([card(tobias).id], { identityKey: tobias, name: 'Tobias' }, { favourite: true });
    expect(B.bookUnwritten()).toBe(false);
    restart();
    expect(names()).toEqual(['Mira', 'Tobias']);
    expect(card(mira).notes).toBe('Hi');
  });

  test('before the book is open an edit is not said to be saved', () => {
    expect(B.editContact([], { identityKey: mira, name: 'Mira' }, { notes: 'Hi' })).toBe(false);
  });
});

describe('whose book it is', () => {
  const stored = (key: string) => store.has(`bwallet.book.${key}`);

  test('the first account; the main account once syncing has one: the book moves, whole', () => {
    list(boase, [mira, 'Mira']);
    B.openBook(three, null);
    expect(stored(boase.key)).toBe(true);
    B.openBook(three, bwalletx.address);
    expect(names()).toEqual(['Mira']);
    expect([stored(boase.key), stored(bwalletx.key)]).toEqual([false, true]);
  });

  test('the first account is deleted: the others still have everybody', () => {
    list(boase, [mira, 'Mira']);
    B.openBook(three, null);
    B._closeBook();
    B.openBook([b0asey, bwalletx], null);
    expect(names()).toEqual(['Mira']);
  });

  test('another person’s wallet on this device never gets it', () => {
    list(boase, [mira, 'Mira']);
    B.openBook(three, null);
    B._closeBook();
    B.openBook([{ key: K('7'), address: '1Other' }], null);
    expect(names()).toEqual([]);
    expect(stored(boase.key)).toBe(true);
  });

  test('no room to move it: it stays where it was, and moves the next time', () => {
    list(boase, [mira, 'Mira']);
    B.openBook(three, null);
    net.room = false;
    B.openBook(three, bwalletx.address);
    expect(names()).toEqual(['Mira']);
    expect(stored(boase.key)).toBe(true);
    B._closeBook();
    net.room = true;
    B.openBook(three, bwalletx.address);
    expect(names()).toEqual(['Mira']);
    expect(stored(boase.key)).toBe(false);
  });
});

describe('two devices', () => {
  const rec = (v: Partial<Card> | null, at: number, dev = 'a'): Rec => ({ id: 'k:x', v: v as Card | null, at, dev });
  test('the later of removing and editing wins, and two at the same moment end the same on both', async () => {
    const { dropOldRemovals, REMOVED_KEPT_MS } = await import('./cards');
    const { mergeRec, mergeRecs } = await import('./edits');
    const say = (notes: string, at: number) => rec({ ...blankCard({}), notes }, at);
    const [old, removed, newer] = [say('Old', 1), rec(null, 2), say('New', 3)];
    expect(mergeRec(removed, newer).v?.notes).toBe('New');
    expect(mergeRec(newer, removed).v?.notes).toBe('New');
    expect(mergeRec(old, removed).v).toBeNull();
    const [x, y] = [rec(blankCard({}, 'X'), 5, 'a'), rec(blankCard({}, 'Y'), 5, 'b')];
    expect(mergeRecs({ 'k:x': x }, { 'k:x': y })).toEqual(mergeRecs({ 'k:x': y }, { 'k:x': x }));
    expect(Object.keys(dropOldRemovals({ 'k:x': removed }, REMOVED_KEPT_MS + 3))).toEqual([]);
    expect(Object.keys(dropOldRemovals({ 'k:x': old }, REMOVED_KEPT_MS + 3))).toEqual(['k:x']);
  });
});

test('a card that says the same is not a change, whatever order its fields were stored in', () => {
  list(boase, [mira, 'Mira']);
  B.openBook(three, null);
  // Taken in again, over the card as it was stored.
  const k = `bwallet.book.${boase.key}`;
  save(k, { ...JSON.parse(store.get(k)!), brought: [] });
  const { at } = B._book()!.recs[`k:${mira}`];
  restart();
  expect(B._book()!.recs[`k:${mira}`].at).toBe(at);
  expect(sameValue({ a: 1, b: undefined }, { b: undefined, a: 1 })).toBe(true);
  expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  expect(sameValue({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  expect(sameValue({ a: null }, { a: {} })).toBe(false);
  expect(sameValue([], {})).toBe(false);
});

describe('review of 658d17c2', () => {
  beforeEach(() => list(boase, [mira, 'Mira']));

  test('somebody only trusted or blocked in the mailbox has no name of their own, so the real one is looked up', () => {
    B.openBook(three, null);
    B.setSender(boase.key, tobias, { trusted: true });
    B.setSender(boase.key, ann, { blocked: true });
    expect([B.nameInBook(tobias), B.nameInBook(ann)]).toEqual([undefined, undefined]);
    expect(B.nameInBook(mira)).toBe('Mira');
  });

  test('an old text on an open screen never takes a newer one away', () => {
    B.openBook(three, null);
    const who = { identityKey: mira, name: 'Mira' };
    const edit = (change: Partial<Card>, was?: Partial<Card>) => B.editContact([`k:${mira}`], who, change, was);
    edit({ notes: 'Met in Oslo', phone: '1' });
    // Another tab adds a line; then this one saves only the phone it changed.
    edit({ notes: 'Met in Oslo\nLikes tea' });
    edit({ phone: '2' }, { phone: '1' });
    expect(card(mira)).toMatchObject({ phone: '2', notes: 'Met in Oslo\nLikes tea' });
    // The same note changed in both places: both stay, and what they share is there once.
    edit({ notes: 'Met in Bergen' }, { notes: 'Met in Oslo' });
    expect(card(mira).notes).toBe('Met in Bergen\nLikes tea');
    edit({ notes: 'New words' }, { notes: 'Something else' });
    expect(card(mira).notes).toBe('New words\nMet in Bergen\nLikes tea');
    // Two phone numbers: the one typed here, the other in the notes.
    edit({ phone: '4' }, { phone: '3' });
    expect(card(mira)).toMatchObject({ phone: '4', notes: 'New words\nMet in Bergen\nLikes tea\n2' });
    // Emptied on purpose, with nothing changed elsewhere.
    edit({ notes: '' }, { notes: card(mira).notes });
    expect(card(mira).notes).toBe('');
  });

  test('a field follows the card until it is typed in; touching it writes nothing', () => {
    let d = {};
    expect(D.shownIn(d, 'notes', 'a')).toBe('a');
    expect(D.shownIn(d, 'notes', 'a, b')).toBe('a, b');
    expect(D.changedIn(d, ['notes'])).toBeNull();
    d = D.typing(d, 'notes', 'a', 'a!');
    d = D.typing(d, 'notes', 'a, b', 'a!!');
    expect(D.shownIn(d, 'notes', 'a, b')).toBe('a!!');
    expect(D.changedIn(d, ['notes', 'phone'])).toEqual({ change: { notes: 'a!!' }, was: { notes: 'a' } });
    expect(D.changedIn(D.typing(d, 'notes', 'x', 'a '), ['notes'])).toBeNull();
  });

  test('an open card follows the person when their cards are joined or a name is proven', () => {
    const c = (id: string, over: object = {}) => ({ id, name: '', identityKey: null, ...over }) as never;
    const was = c('h:sam', { cards: ['h:sam'] });
    const now = c('k:1', { cards: [`k:${mira}`, 'h:sam'] });
    expect(sameContact([c('h:x'), now], was)).toBe(now);
    const keyed = c('k:2', { identityKey: mira });
    const named = c('h:mira', { identityKey: mira });
    expect(sameContact([named], keyed)).toBe(named);
    expect(sameContact([c('h:x')], keyed)).toBe(keyed);
  });

  test('a bChat contact removed on another device: still here, asked about, and gone or back as they say', () => {
    B.openBook(three, null);
    const ola = { handle: 'ola', name: 'Ola' };
    const pia = { handle: 'pia', name: 'Pia' };
    B.takeBchat('$me', [ola, pia]);
    expect(B.leftBchat()).toEqual([]);
    B.takeBchat('$me', [pia]);
    expect(B.leftBchat()).toEqual([{ me: 'me', handle: 'ola', name: 'Ola' }]);
    expect(names()).toEqual(['Mira', 'Ola', 'Pia']);
    const [line] = newsLines({ ...F.friendsNews(), leftBchat: B.leftBchat() });
    expect(line.text).toBe('Removed from bChat on another of your devices: Ola. They are still here.');
    expect(line.does?.map((x) => x.label)).toEqual(['Bring back', 'Remove here too']);
    // Still asked after a restart, and only under that bChat name.
    restart();
    B.takeBchat('$other', []);
    expect(B.leftBchat()).toEqual([]);
    B.takeBchat('$me', [pia]);
    expect(B.leftBchat()).toHaveLength(1);
    // Brought back: in the server's list again.
    B.takeBchat('$me', [ola, pia]);
    expect(B.leftBchat()).toEqual([]);
    B.takeBchat('$me', []);
    expect(B.leftBchat()).toHaveLength(2);
    B.leaveBchat('me', 'ola');
    B.leaveBchat('me', 'pia');
    expect(names()).toEqual(['Mira']);
    // Removed by hand here: nothing to ask.
    B.takeBchat('$me', [ola]);
    B.leaveBchat('$me', 'ola');
    B.takeBchat('$me', []);
    expect(B.leftBchat()).toEqual([]);
  });

  test('an agent’s contacts stay in a book of its own', async () => {
    const agent: Acct = { key: K('8'), address: '1Agent' };
    list(agent, [cy, 'Customer']);
    save('bwallet.feed.follows', [{ bapId: null, address: '1Aaa', name: 'Fay' }]);
    B.openBook(three, null);
    const mine = names();
    // The agent's account comes on screen before its book is open…
    await open(agent);
    expect(names()).toEqual(mine);
    await B.addContact({ key: bo, name: 'Bo' });
    expect(names()).toEqual(mine);
    // …and then with it.
    B.openBook(three, null, agent);
    expect(names()).toEqual(['Bo', 'Customer']);
    expect(B.editContact([`k:${cy}`], { identityKey: cy, name: 'Customer' }, { notes: 'Pays late' })).toBe(true);
    expect(B.writesFree(bo, agent.key)).toBe(true);
    B.openBook(three, null);
    expect(names()).toEqual(mine);
    expect(B.writesFree(cy, boase.key)).toBe(false);
    B.openBook(three, null, agent);
    expect(card(cy).notes).toBe('Pays late');
  });
});

describe('a field only a newer wallet knows', () => {
  const extra = { pronouns: 'they', work: { at: ['Mill'], since: 2019 } };
  const stored = (key: string) => JSON.parse(store.get(`bwallet.book.${boase.key}`)!).recs[`k:${key}`].v;
  /** As it comes from a newer wallet: on the card in storage. */
  const newer = () => {
    list(boase, [mira, 'Mira'], [ann, 'Ann']);
    restart();
    const book = JSON.parse(store.get(`bwallet.book.${boase.key}`)!);
    Object.assign(book.recs[`k:${mira}`].v, extra);
    save(`bwallet.book.${boase.key}`, book);
    restart();
  };

  test('an edit in this version changes what was edited, and keeps the rest', () => {
    newer();
    B.editContact([`k:${mira}`], { identityKey: mira, name: 'Mira' }, { notes: 'met in May' });
    expect(stored(mira)).toMatchObject({ ...extra, notes: 'met in May', name: 'Mira' });
    B.setSender(boase.key, mira, { trusted: true });
    restart();
    expect(stored(mira)).toMatchObject({ ...extra, trusted: ['*'] });
  });

  test('two cards made one keep it', () => {
    newer();
    B.joinPeople([[`k:${ann}`, `k:${mira}`]]);
    expect(Object.values(B._book()!.recs).filter((r) => r.v)).toHaveLength(1);
    expect(Object.values(B._book()!.recs).find((r) => r.v)!.v).toMatchObject(extra);
  });

  test('has a limit, never stands in for a known field, and our apps never see it', async () => {
    const v = { ...blankCard({ identityKey: mira }, 'Mira'), ...extra, huge: 'x'.repeat(UNKNOWN_MAX), blocked: 'yes' };
    const rec = cleanRec('k', { id: 'k', v, at: 1, dev: 'd' })!.v!;
    expect(rec).toMatchObject({ ...extra, blocked: [] });
    expect(rec).not.toHaveProperty('huge');
    const area = new Map<string, unknown>();
    const g = globalThis as { chrome?: unknown };
    const chromeWas = g.chrome;
    g.chrome = {
      storage: {
        local: {
          get: async (k: string) => ({ [k]: area.get(k) }),
          set: async (o: object) => void Object.entries(o).forEach(([k, x]) => area.set(k, x)),
          remove: async (k: string) => void area.delete(k),
        },
      },
    };
    try {
      newer();
      await B._appsSettled();
      const seen = JSON.stringify([...area.values()]);
      expect(seen).toContain('Mira');
      expect(seen).not.toContain('Mill');
    } finally {
      g.chrome = chromeWas;
    }
  });
});
