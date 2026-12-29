/**
 * Contacts on two pretend devices with both pretend servers: the backup's, and the friends list older wallets share.
 * Which of the two answers first is up to the network, so what matters is tried in both orders.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { keepGlobals } from '../../testing/stubGlobals';
import type { Keys } from '../../utils/keys';
import { Device } from '../accountSync/testDevices';
import type { Card } from '../book/cards';
import {
  _book,
  _closeBook,
  addContact,
  answerAway,
  awayContacts,
  editContact,
  joinPeople,
  listed,
  openBook,
  removeContact,
  setSender,
} from '../book/store';
import { _closeFriends, _useClient, refreshFriends } from '../calls/friends';
import { setAddressBook } from './addressBook';
import { bookLink } from './bookLink';
import { backUpNow, bringBack, includeInBackup, markNoticed, olderCopies } from './engine';
import { openRecords } from './seal';
import { makeWorld, ORIGIN, type World } from './testServer';

keepGlobals('chrome', 'localStorage');
const K = (c: string) => `02${c.repeat(64)}`;
const [ann, bo] = ['a', 'b'].map(K);
const DAY = 86_400_000;
const realNow = Date.now;

let world: World;
let phone: Device;
let laptop: Device;
let main: Keys;
let accounts: Keys[];
/** The friends server: one list per account, each with the server's own time of saving. */
let lists: Record<string, Map<string, { key: string; name: string; avatar: string | null; at: string }>>;
let friendsDown = false;
let saves = 0;
const pubOf = (k: Keys) => PrivateKey.fromWif(k.identityWif).toPublicKey().toString();
const acct = (k: Keys) => ({ key: pubOf(k), address: k.identityAddress });
const rowsOf = (k = main) => (lists[pubOf(k)] ??= new Map());
const client = (me: Keys) => {
  const up = () => {
    if (friendsDown) throw new Error('offline');
  };
  return {
    whoami: async () => pubOf(me),
    friends: async () => (up(), [...rowsOf(me).values()]),
    saveFriend: async (f: { key: string; name: string; avatar?: string | null }) => {
      up();
      rowsOf(me).set(f.key, { key: f.key, name: f.name, avatar: null, at: `save ${++saves}` });
    },
    removeFriend: async (key: string) => (up(), void rowsOf(me).delete(key)),
  };
};
const deps = (d: Device) => ({
  store: d.store,
  fetch: world.fetch,
  now: () => world.clock.t,
  enabled: true,
  origin: ORIGIN,
  device: d.name,
});
const later = (ms = 60_000) => void (world.clock.t += ms);
/** Pick a device up, as when the app starts there with this account open. */
const on = async (d: Device, open = main) => {
  await d.use();
  _closeBook();
  _closeFriends();
  const c = client(open) as never;
  _useClient(() => c);
  later();
  openBook(accounts.map(acct), null);
};
const friends = async () => {
  for (let i = 0; i < 3; i++) await refreshFriends().catch(() => undefined);
};
const backup = async (d: Device) => {
  later();
  return backUpNow(deps(d));
};
const ORDERS = ['friends first', 'backup first'] as const;
const sync = async (d: Device, order: (typeof ORDERS)[number] = 'friends first') => {
  if (order === 'friends first') await friends();
  await backup(d);
  await friends();
  await backup(d);
};
const edit = (key: string, change: Partial<Card>) => {
  later(1000);
  editContact([], { identityKey: key, name: 'Ann' }, change);
};
const card = (key: string) => _book()!.recs[`k:${key}`]?.v ?? null;
const names = () => (listed() ?? []).map((c) => c.name).sort();
const saved = async () => {
  const c = world.server.of(pubOf(main))[0];
  return openRecords(c.bundle, PrivateKey.fromWif(main.identityWif), c.n);
};

beforeEach(async () => {
  world = makeWorld();
  lists = {};
  friendsDown = false;
  Date.now = () => world.clock.t;
  setAddressBook(bookLink);
  phone = new Device('phone', world as never);
  laptop = new Device('laptop', world as never);
  await phone.use();
  main = await phone.create('Main');
  accounts = [main];
  await markNoticed(deps(phone));
  await laptop.use();
  await laptop.importKeys(main, 'Main');
  await markNoticed(deps(laptop));
});
afterEach(() => {
  Date.now = realNow;
  setAddressBook(null);
  _useClient(() => null);
  _closeFriends();
  _closeBook();
});

describe('what the wallet does by itself never counts as newer', () => {
  for (const order of ORDERS) {
    test(`a new device set up from the words: notes, number and block are there on both (${order})`, async () => {
      await on(phone);
      await addContact({ key: ann, name: 'Ann' });
      edit(ann, { notes: 'met in May', phone: '123', birthday: '02-29' });
      setSender(pubOf(main), bo, { blocked: true });
      await sync(phone);
      later(2 * DAY);
      await on(laptop);
      await sync(laptop, order);
      expect(card(ann)).toMatchObject({ name: 'Ann', notes: 'met in May', phone: '123', birthday: '02-29' });
      expect(card(bo)!.blocked).toEqual(['*']);
      await on(phone);
      await sync(phone, order);
      expect(card(ann)).toMatchObject({ name: 'Ann', notes: 'met in May', phone: '123', birthday: '02-29' });
      expect(card(bo)!.blocked).toEqual(['*']);
    });

    test(`renamed with a note, renamed and blocked (${order})`, async () => {
      await on(phone);
      for (const [key, name] of [
        [ann, 'Ann'],
        [bo, 'Bo'],
      ])
        await addContact({ key, name });
      await sync(phone);
      await on(laptop);
      await sync(laptop, order);
      later(DAY);
      await on(phone);
      await addContact({ key: ann, name: 'Annie' });
      edit(ann, { notes: 'moved to Leeds' });
      await addContact({ key: bo, name: 'Bob' });
      setSender(pubOf(main), bo, { blocked: true });
      await sync(phone);
      later(2 * DAY);
      for (const d of [laptop, phone]) {
        await on(d);
        await sync(d, order);
        expect(card(ann)).toMatchObject({ name: 'Annie', notes: 'moved to Leeds' });
        expect(card(bo)).toMatchObject({ name: 'Bob', blocked: ['*'] });
        expect(names()).toEqual(['Annie', 'Bob']);
      }
    });
  }

  test('and then nobody keeps saving', async () => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    edit(ann, { notes: 'met in May' });
    await sync(phone);
    for (const d of [laptop, phone, laptop, phone]) {
      await on(d);
      await sync(d);
    }
    const n = world.server.heads.get(pubOf(main));
    world.net.ops.length = 0;
    for (const d of [laptop, phone]) {
      await on(d);
      await sync(d);
    }
    expect(world.server.heads.get(pubOf(main))).toBe(n);
    expect(new Set(world.net.ops)).toEqual(new Set(['head']));
  });
});

describe('both offline, the same contact', () => {
  const apart = async (a: Partial<Card>, b: Partial<Card>) => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    edit(ann, { notes: 'first' });
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    await on(phone);
    edit(ann, a);
    later(DAY);
    await on(laptop);
    edit(ann, b);
    await sync(laptop);
    for (const d of [phone, laptop]) {
      await on(d);
      await sync(d);
    }
    const there = card(ann)!;
    await on(phone);
    expect(card(ann)).toEqual(there);
    return there;
  };
  test('a note on one, a number on the other', async () => {
    expect(await apart({ notes: 'phone' }, { phone: '123' })).toMatchObject({ notes: 'phone', phone: '123' });
  });
  test('the same note: both, and an edit after that is the last word', async () => {
    expect((await apart({ notes: 'phone' }, { notes: 'laptop' })).notes).toBe('laptop\nphone');
    edit(ann, { notes: 'tidied' });
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    expect(card(ann)!.notes).toBe('tidied');
  });
  test('two numbers: the later where it was typed, the other in the notes', async () => {
    expect(await apart({ phone: '1' }, { phone: '2' })).toMatchObject({ phone: '2', notes: 'first\n1' });
  });
  test('blocked on one, edited on the other', async () => {
    expect(await apart({ blocked: ['*'] }, { notes: 'laptop' })).toMatchObject({ blocked: ['*'], notes: 'laptop' });
  });
  test('blocked on one, removed later on the other: still blocked, in no list', async () => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    await on(phone);
    setSender(pubOf(main), ann, { blocked: true });
    await on(laptop);
    await removeContact([`k:${ann}`]);
    await sync(laptop);
    for (const d of [phone, laptop]) {
      await on(d);
      await sync(d);
      expect(card(ann)!.blocked).toEqual(['*']);
      expect(names()).toEqual([]);
    }
  });
  test('only a person lifts a block, and then it is lifted everywhere', async () => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    setSender(pubOf(main), ann, { blocked: true });
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    setSender(pubOf(main), ann, { blocked: false });
    await sync(laptop);
    await on(phone);
    await sync(phone);
    expect(card(ann)!.blocked).toEqual([]);
  });
});

describe('removed on another device', () => {
  const both = async () => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    edit(ann, { notes: 'met in May' });
    await sync(phone);
    await on(laptop);
    await sync(laptop);
  };
  for (const order of ORDERS) {
    test(`the laptop is told, once, and she can be brought back whole (${order})`, async () => {
      await both();
      await on(phone);
      await removeContact([`k:${ann}`]);
      await sync(phone);
      expect(awayContacts()).toEqual([]);
      later(DAY);
      await on(laptop);
      await sync(laptop, order);
      expect(names()).toEqual([]);
      expect(awayContacts().map((c) => c.name)).toEqual(['Ann']);
      // Still so when the app starts again.
      await on(laptop);
      await sync(laptop, order);
      expect(awayContacts().map((c) => c.name)).toEqual(['Ann']);
      answerAway(true);
      expect(awayContacts()).toEqual([]);
      await sync(laptop);
      expect(card(ann)).toMatchObject({ name: 'Ann', notes: 'met in May' });
      expect(rowsOf().has(ann)).toBe(true);
      await on(phone);
      await sync(phone, order);
      expect(names()).toEqual(['Ann']);
      expect(card(ann)!.notes).toBe('met in May');
      expect(awayContacts()).toEqual([]);
    });

    test(`"OK": she stays removed everywhere, and nobody asks again (${order})`, async () => {
      await both();
      await on(phone);
      await removeContact([`k:${ann}`]);
      await sync(phone);
      await on(laptop);
      await sync(laptop, order);
      answerAway(false);
      for (const d of [laptop, phone, laptop]) {
        await on(d);
        await sync(d, order);
        expect(names()).toEqual([]);
        expect(awayContacts()).toEqual([]);
      }
      expect(rowsOf().has(ann)).toBe(false);
    });

    test(`the backup has the removal, the friends server not: it is finished there, no empty card (${order})`, async () => {
      await both();
      // The laptop knew her from the backup only.
      for (const k of [...laptop.ls.keys()]) if (k.startsWith('bwallet.calls.friends')) laptop.ls.delete(k);
      const b = JSON.parse(laptop.ls.get(`bwallet.book.${pubOf(main)}`)!);
      laptop.ls.set(`bwallet.book.${pubOf(main)}`, JSON.stringify({ ...b, lists: {} }));
      await on(phone);
      await friends();
      friendsDown = true;
      await removeContact([`k:${ann}`]);
      await sync(phone);
      expect(rowsOf().has(ann)).toBe(true);
      friendsDown = false;
      later(DAY);
      await on(laptop);
      await sync(laptop, order);
      expect(names()).toEqual([]);
      expect(rowsOf().has(ann)).toBe(false);
      await on(phone);
      await sync(phone);
      expect(names()).toEqual([]);
    });

    test(`added again since by an older wallet: she is back, as somebody new (${order})`, async () => {
      await both();
      await on(phone);
      await removeContact([`k:${ann}`]);
      await sync(phone);
      rowsOf().set(ann, { key: ann, name: 'Ann', avatar: null, at: `save ${++saves}` });
      for (const d of [laptop, phone]) {
        await on(d);
        await sync(d, order);
        expect(names()).toEqual(['Ann']);
        expect(card(ann)).toMatchObject({ identityKey: ann, notes: '' });
        expect(awayContacts()).toEqual([]);
      }
      expect(rowsOf().has(ann)).toBe(true);
    });
  }

  const kept = (d: Device) => JSON.stringify([...d.ls].filter(([k]) => k.startsWith('bwallet.book.')));
  const inBackup = async () => JSON.stringify([...(await saved()).values()]);

  test('removed is erased: here, in the backup, and on the laptop once it has answered or after 30 days', async () => {
    for (const answer of ['OK', 'none'] as const) {
      const secret = `secret ${answer}`;
      await both();
      await on(phone);
      edit(ann, { notes: secret, phone: '0123' });
      await sync(phone);
      await on(laptop);
      await sync(laptop);
      await on(phone);
      expect(await inBackup()).toContain(secret);
      await removeContact([`k:${ann}`]);
      await sync(phone);
      expect(kept(phone)).not.toMatch(/secret|0123/);
      expect(await inBackup()).not.toMatch(/secret|0123|"Ann"/);
      await on(laptop);
      await sync(laptop);
      expect(kept(laptop)).toContain(secret);
      expect(await inBackup()).not.toContain(secret);
      if (answer === 'OK') answerAway(false);
      else {
        later(29 * DAY);
        await on(laptop);
        await sync(laptop);
        expect(awayContacts()).toHaveLength(1);
        expect(kept(laptop)).toContain(secret);
        later(2 * DAY);
        await on(laptop);
        await sync(laptop);
        editContact([], { identityKey: bo, name: 'Bo' }, { notes: 'anything' });
      }
      expect(kept(laptop)).not.toMatch(/secret|0123/);
      expect(awayContacts()).toEqual([]);
      expect(names()).not.toContain('Ann');
    }
  });

  test('removed and added again: the old notes stay gone on both, and what is written after that is there', async () => {
    for (const answered of [false, true]) {
      await both();
      await on(phone);
      await removeContact([`k:${ann}`]);
      if (answered) {
        await sync(phone);
        await on(laptop);
        await sync(laptop);
        await on(phone);
      }
      await addContact({ key: ann, name: 'Ann' });
      expect(card(ann)!.notes).toBe('');
      edit(ann, { phone: '5' });
      for (const d of [phone, laptop, phone]) {
        await on(d);
        await sync(d);
        expect(card(ann)).toMatchObject({ name: 'Ann', notes: '', phone: '5' });
        expect(awayContacts()).toEqual([]);
      }
    }
  });

  test('removed on the phone, added by hand on the laptop before the notice is answered: new there too', async () => {
    await both();
    await on(phone);
    await removeContact([`k:${ann}`]);
    await backup(phone);
    await on(laptop);
    await backup(laptop); // the backup says it first
    expect(awayContacts()).toHaveLength(1);
    await addContact({ key: ann, name: 'Ann' });
    expect(card(ann)).toMatchObject({ identityKey: ann, name: 'Ann', notes: '' });
    expect(awayContacts()).toEqual([]);
    for (const d of [laptop, phone, laptop]) {
      await on(d);
      await sync(d);
      expect(card(ann)).toMatchObject({ name: 'Ann', notes: '' });
    }
  });

  test('removed on one, edited later on the other before it knew: there on both, whole', async () => {
    await both();
    await on(phone);
    await removeContact([`k:${ann}`]);
    later(DAY);
    await on(laptop);
    edit(ann, { phone: '7' });
    await on(phone);
    await sync(phone);
    for (const d of [laptop, phone, laptop]) {
      await on(d);
      await sync(d);
      expect(card(ann)).toMatchObject({ name: 'Ann', notes: 'met in May', phone: '7' });
      expect(names()).toEqual(['Ann']);
    }
  });

  test('a third device kept a note of its own: it is back in the backup with her', async () => {
    await both();
    const tablet = new Device('tablet', world as never);
    await tablet.use();
    await tablet.importKeys(main, 'Main');
    await markNoticed(deps(tablet));
    await on(tablet);
    await sync(tablet);
    edit(ann, { nick: 'Annie' }); // not sent yet
    later(DAY);
    await on(phone);
    await removeContact([`k:${ann}`]);
    await sync(phone);
    later(DAY);
    await on(laptop);
    edit(ann, { phone: '7' }); // before it knew
    await on(tablet);
    await sync(tablet);
    expect(names()).toEqual([]);
    for (const d of [laptop, tablet, phone, laptop]) {
      await on(d);
      await sync(d);
    }
    for (const d of [phone, laptop, tablet]) {
      await on(d);
      expect(card(ann)).toMatchObject({ notes: 'met in May', phone: '7', nick: 'Annie' });
    }
  });

  test('blocked here and removed on the other: brought back whole, and still blocked', async () => {
    await both();
    setSender(pubOf(main), ann, { blocked: true });
    await on(phone);
    later(1000);
    await removeContact([`k:${ann}`]);
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    expect(names()).toEqual([]);
    expect(card(ann)!.blocked).toEqual(['*']);
    answerAway(true);
    await sync(laptop);
    expect(names()).toEqual(['Ann']);
    expect(card(ann)).toMatchObject({ notes: 'met in May', blocked: ['*'] });
  });

  for (const where of ['here', 'on another device'])
    test(`removed before the update and added again ${where}: her key is there, and a block holds`, async () => {
      await on(phone);
      await addContact({ key: ann, name: 'Ann' });
      await friends();
      // As the wallet before this one kept a removal: nothing in it.
      await on(phone);
      const k = `bwallet.book.${pubOf(main)}`;
      const b = JSON.parse(phone.ls.get(k)!);
      const old = { id: `k:${ann}`, v: null, at: world.clock.t, dev: b.recs[`k:${ann}`].dev };
      rowsOf().clear();
      for (const x of [...phone.ls.keys()]) if (x.startsWith('bwallet.calls.friends')) phone.ls.delete(x);
      phone.ls.set(k, JSON.stringify({ ...b, recs: { [old.id]: old }, lists: {} }));
      await on(phone);
      expect(names()).toEqual([]);
      later(DAY);
      if (where === 'here') await addContact({ key: ann, name: 'Ann' });
      else rowsOf().set(ann, { key: ann, name: 'Ann', avatar: null, at: `save ${++saves}` });
      await friends();
      expect(names()).toEqual(['Ann']);
      expect(card(ann)!.identityKey).toBe(ann);
      setSender(pubOf(main), ann, { blocked: true });
      expect(card(ann)!.blocked).toEqual(['*']);
      expect(Object.values(_book()!.recs).filter((r) => r.v)).toHaveLength(1);
      expect(
        [...Object.entries(phone.local)].filter(([x]) => x.includes('blocked-mirror')).flatMap(([, v]) => v),
      ).toContain(ann);
    });

  test('nothing says whether she was added again: the person is asked, and either answer holds', async () => {
    for (const back of [false, true]) {
      await both();
      await on(phone);
      await removeContact([`k:${ann}`]);
      await backup(phone);
      await friends();
      // A server that doesn't say when it saved, on a device that never had this list.
      rowsOf().set(ann, { key: ann, name: 'Ann', avatar: null, at: '' });
      const tablet = new Device('tablet', world as never);
      await tablet.use();
      await tablet.importKeys(main, 'Main');
      await markNoticed(deps(tablet));
      await on(tablet);
      await sync(tablet, 'backup first');
      expect(names()).toEqual([]);
      expect(awayContacts().map((c) => c.name)).toEqual(['Ann']);
      answerAway(back);
      await sync(tablet);
      expect(names()).toEqual(back ? ['Ann'] : []);
      expect(rowsOf().has(ann)).toBe(back);
      // It never had her, and removed is erased: she comes back by name.
      if (back) expect(card(ann)).toMatchObject({ identityKey: ann, name: 'Ann', notes: '' });
    }
  });
});

test('two cards of one person joined on one device while the other edits: one card, both notes, nobody "removed"', async () => {
  await on(phone);
  await addContact({ key: ann, name: 'Ann' });
  edit(ann, { notes: 'by key' });
  later(1000);
  editContact([], { handle: 'ann', name: '$ann' }, { notes: 'by name' });
  await sync(phone);
  await on(laptop);
  await sync(laptop);
  joinPeople([[`k:${ann}`, 'h:ann']]);
  await sync(laptop);
  await on(phone);
  later(1000);
  editContact(['h:ann'], { handle: 'ann', name: '$ann' }, { phone: '1' });
  for (const d of [phone, laptop, phone]) {
    await on(d);
    await sync(d);
    joinPeople([[`k:${ann}`, 'h:ann']]);
    await sync(d);
    expect(names()).toEqual(['Ann']);
    expect(card(ann)).toMatchObject({ handle: 'ann', phone: '1' });
    for (const note of ['by key', 'by name']) expect(card(ann)!.notes.split(note)).toHaveLength(2);
    expect(awayContacts()).toEqual([]);
  }
});

test('older lists on both devices, from before the address book: both notes, and a block on either', async () => {
  const older = (d: Device, notes: string) =>
    d.ls.set(
      `bwallet.friends.local.${main.identityAddress}`,
      JSON.stringify({ nicknames: {}, notes: { [`k:${ann}`]: notes } }),
    );
  older(phone, 'phone');
  older(laptop, 'laptop');
  for (const d of [phone, laptop, phone, laptop]) {
    await on(d);
    await sync(d);
  }
  expect(card(ann)!.notes.split('\n').sort()).toEqual(['laptop', 'phone']);
  edit(ann, { notes: 'tidied' });
  await sync(laptop);
  await on(phone);
  await sync(phone);
  expect(card(ann)!.notes).toBe('tidied');
});

test('an older copy brought back: both notes, nobody unblocked, and nobody blocked again', async () => {
  await on(phone);
  await addContact({ key: ann, name: 'Ann' });
  edit(ann, { notes: 'old note', phone: '1' });
  await addContact({ key: bo, name: 'Bo' });
  setSender(pubOf(main), bo, { blocked: true });
  await sync(phone);
  const { n } = (await olderCopies(deps(phone)))[0];
  later(DAY);
  await on(laptop);
  await sync(laptop);
  edit(ann, { notes: 'new note', phone: '2' });
  setSender(pubOf(main), ann, { blocked: true });
  setSender(pubOf(main), bo, { blocked: false });
  await sync(laptop);
  later(DAY);
  await on(phone);
  await bringBack(deps(phone), n);
  for (const d of [phone, laptop]) {
    await on(d);
    await sync(d);
    expect(card(ann)).toMatchObject({ phone: '2', notes: 'new note\n1\nold note', blocked: ['*'] });
    expect(card(bo)!.blocked).toEqual([]);
  }
});

test('contacts of an account that is left out stay out, until it is included', async () => {
  await phone.use();
  const other = await new Device('elsewhere', world as never).use().then(async () => {
    const d = new Device('friend', world as never);
    await d.use();
    return d.create('Other');
  });
  await phone.use();
  await phone.importKeys(other, 'Other');
  accounts = [main, other];
  await on(phone, other);
  await addContact({ key: bo, name: 'Bo' });
  edit(bo, { notes: 'secret note' });
  await friends();
  await on(phone);
  await addContact({ key: ann, name: 'Ann' });
  await sync(phone);
  const text = async () => JSON.stringify([...(await saved()).values()]);
  expect(await text()).toContain('Ann');
  expect(await text()).not.toContain('secret note');
  expect(await text()).not.toContain(bo);
  expect(await text()).not.toContain(pubOf(other));
  expect(names()).toEqual(['Ann', 'Bo']);
  // Nor is that news every time.
  world.net.ops.length = 0;
  await backup(phone);
  expect(world.net.ops).toEqual(['head']);
  await includeInBackup(deps(phone), other.identityAddress);
  expect(await text()).toContain('secret note');
});
