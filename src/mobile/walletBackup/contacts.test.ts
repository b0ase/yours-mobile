/**
 * Contacts on two pretend devices with both pretend servers: the backup's, and the friends list older wallets share.
 * Which of the two answers first is up to the network, so what matters is tried in both orders.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { rememberPublicKeys } from '../../testing/rememberPublicKeys';
import { keepGlobals } from '../../testing/stubGlobals';
import type { Keys } from '../../utils/keys';
import { Device } from '../accountSync/testDevices';
import { findCard, type Card } from '../book/cards';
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
import { stateOf } from './state';
import { keptWarning, statusLine } from './status';
import { makeWorld, ORIGIN, type World } from './testServer';

keepGlobals('chrome', 'localStorage');
rememberPublicKeys();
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

describe('a text on this device that whoever removed them elsewhere had never seen', () => {
  for (const order of ORDERS)
    for (const answer of [true, false])
      test(`removed and added again there: told here, and what was written is kept until the answer (${order}, ${answer ? 'put back' : 'OK'})`, async () => {
        await on(phone);
        await addContact({ key: ann, name: 'Ann' });
        edit(ann, { phone: '1' });
        await sync(phone);
        await on(laptop);
        await sync(laptop, order);
        edit(ann, { notes: 'the red door' });
        await sync(laptop, order); // backed up; the phone never read it
        await on(phone);
        await removeContact([`k:${ann}`]);
        await backup(phone);
        await addContact({ key: ann, name: 'Ann' });
        edit(ann, { nick: 'Annie' });
        await sync(phone, order);
        expect(awayContacts()).toEqual([]);
        for (let i = 0; i < 2; i++) {
          await on(laptop);
          await sync(laptop, order);
          expect(card(ann)).toMatchObject({ nick: 'Annie', notes: '' });
          expect(awayContacts()).toEqual([{ key: ann, name: 'Ann', back: true }]);
        }
        await addContact({ key: ann, name: 'Anna' }); // a new name is no answer
        expect(awayContacts()).toHaveLength(1);
        answerAway(false); // about others
        expect(awayContacts()).toHaveLength(1);
        answerAway(answer, true);
        expect(rowsOf().has(ann)).toBe(true);
        for (const d of [laptop, phone, laptop]) {
          await on(d);
          await sync(d, order);
          expect(names()).toEqual(['Anna']);
          expect(card(ann)).toMatchObject({
            nick: 'Annie',
            notes: answer ? expect.stringContaining('the red door') : '',
          });
          expect(awayContacts()).toEqual([]);
        }
      });

  /** The laptop wrote 'the red door', which the phone didn't know when it removed her. */
  const kept = async () => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    edit(ann, { notes: 'the red door' });
    await on(phone);
    later(DAY);
    await removeContact([`k:${ann}`]);
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    expect(awayContacts()).toHaveLength(1);
  };
  const phoneDoes = async (what: () => Promise<unknown>) => {
    await on(phone);
    await sync(phone);
    await what();
    await sync(phone);
    await on(laptop);
    await sync(laptop);
  };
  const again = (nick: string) => async () => {
    await addContact({ key: ann, name: 'Ann' });
    edit(ann, { nick });
  };
  const putBack = async (back: boolean) => {
    expect(awayContacts()).toEqual([{ key: ann, name: 'Ann', ...(back && { back: true as const }) }]);
    answerAway(true, back);
    expect(card(ann)!.notes).toContain('the red door');
    expect(awayContacts()).toEqual([]);
    for (const d of [laptop, phone]) {
      await on(d);
      await sync(d);
      expect(card(ann)!.notes).toContain('the red door');
      expect(awayContacts()).toEqual([]);
    }
  };

  test('added again there and removed again, before the answer: still kept', async () => {
    await kept();
    await phoneDoes(again('Annie'));
    await phoneDoes(() => removeContact([`k:${ann}`]));
    expect(card(ann)).toBeNull();
    await putBack(false);
  });

  test('…and added once more after that: still kept', async () => {
    await kept();
    await phoneDoes(again('Annie'));
    await phoneDoes(() => removeContact([`k:${ann}`]));
    await phoneDoes(again('Nan'));
    expect(card(ann)).toMatchObject({ nick: 'Nan', notes: '' });
    await putBack(true);
  });

  test('added again there, then gone from the friends list by an older wallet: still kept', async () => {
    await kept();
    await addContact({ key: bo, name: 'Bo' }); // a list that is empty takes nobody away
    await phoneDoes(again('Annie'));
    rowsOf().delete(ann);
    await friends();
    expect(card(ann)).toBeNull();
    answerAway(true);
    expect(card(ann)).toMatchObject({ nick: 'Annie', notes: 'the red door' });
  });

  test('added by hand here before the answer: the person is still asked', async () => {
    await kept();
    await addContact({ key: ann, name: 'Ann' });
    expect(card(ann)!.notes).toBe('');
    await putBack(true);
  });

  test('blocked too: editing the card before the answer keeps the notice and what was kept', async () => {
    for (const answer of [true, false]) {
      await on(phone);
      await addContact({ key: ann, name: 'Ann' });
      edit(ann, { notes: 'met in May' });
      await sync(phone);
      await on(laptop);
      await sync(laptop);
      setSender(pubOf(main), ann, { blocked: true });
      await on(phone);
      later(1000);
      await removeContact([`k:${ann}`]);
      await sync(phone);
      await on(laptop);
      await sync(laptop);
      expect(awayContacts()).toHaveLength(1);
      edit(ann, { notes: 'rang twice' });
      for (let i = 0; i < 2; i++) {
        expect(awayContacts()).toHaveLength(1);
        await on(laptop);
        await sync(laptop);
      }
      answerAway(answer);
      await sync(laptop);
      expect(awayContacts()).toEqual([]);
      const { notes } = card(ann)!;
      expect(notes).toContain('rang twice');
      expect(notes.includes('met in May')).toBe(answer);
      expect(card(ann)!.blocked).toEqual(['*']);
      await removeContact([`k:${ann}`]);
      setSender(pubOf(main), ann, { blocked: false });
      await sync(laptop);
    }
  });
});

describe('a private key in a note', () => {
  const stateHere = (d: Device) => stateOf(d.local.walletBackup);

  test('stays here, and the person is told which card was not saved', async () => {
    await on(phone);
    await addContact({ key: ann, name: 'Ann' });
    await addContact({ key: bo, name: 'Bo' });
    await sync(phone);
    edit(ann, { notes: `her key ${main.identityWif}` });
    for (let i = 0; i < 2; i++) {
      await sync(phone);
      expect(JSON.stringify([...(await saved()).values()])).not.toContain(main.identityWif);
      expect(statusLine(stateHere(phone), world.clock.t)).toContain('Not in the backup: Ann. It holds');
      expect(keptWarning(stateHere(phone))).toContain('Ann');
    }
    edit(ann, { notes: 'her key is on paper' });
    await sync(phone);
    expect((await saved()).get(`contact||k:${ann}`)?.v).toMatchObject({ notes: 'her key is on paper' });
    expect(statusLine(stateHere(phone), world.clock.t)).toBe('Last backed up just now.');
  });

  test('a public key with the look of one, as a contact and as the owner: everybody is saved', async () => {
    const like = '028e90df605bbe45d96e81836c55b5ca494a314c48f35e435a769c693514ea078c';
    const me = new PrivateKey(373);
    const pub = me.toPublicKey().toString();
    expect(pub.slice(2)).toMatch(/5[1-9a-f]{50}/);
    main = {
      ...main,
      mnemonic: undefined,
      identityWif: me.toWif(),
      identityAddress: me.toPublicKey().toAddress(),
      identityPubKey: pub,
    } as unknown as Keys;
    accounts = [main];
    phone = new Device('phone', world as never);
    await phone.use();
    await phone.importKeys(main, 'Main');
    await markNoticed(deps(phone));
    await on(phone);
    await addContact({ key: like, name: 'Like' });
    await addContact({ key: bo, name: 'Bo' });
    edit(like, { notes: 'tx 7e90df605bbe45d96e81836c55b5ca494a314c48f35e435a769c693514ea078c' });
    await sync(phone);
    const all = await saved();
    expect(all.get(`contact||k:${like}`)?.v).toMatchObject({ name: 'Like' });
    expect(all.get(`contact||k:${bo}`)?.v).toMatchObject({ name: 'Bo' });
    expect(stateHere(phone).kept).toBeUndefined();
  });
});

describe('cards of one person joined on one device while another goes on with them apart', () => {
  const WHO = [
    { identityKey: ann, name: 'Ann' },
    { paymail: 'ann@x.test', name: 'Ann P' },
    { handle: 'annx', name: 'Ann H' },
  ];
  const [K, P, H] = [`k:${ann}`, 'p:ann@x.test', 'h:annx'];
  const IDS = [K, P, H];
  const recs = () => _book()!.recs;
  const live = () => IDS.filter((id) => recs()[id]?.v);
  const write = (id: string, text: string, field: 'notes' | 'nick' | 'phone' = 'notes') => {
    later(1000);
    const who = WHO[IDS.indexOf(id)];
    const at = findCard(recs(), who);
    const was = field === 'notes' && at ? recs()[at].v!.notes : '';
    editContact(at ? [at] : [], who, { [field]: [was, text].filter(Boolean).join('\n') });
  };
  const join = (ids: string[]) => (later(1000), joinPeople([ids]));
  const shown = () => JSON.stringify(live().map((id) => recs()[id].v));
  const asked = () => JSON.stringify(_book()!.away.map((id) => _book()!.gone[id]?.card));
  const isBlocked = () => Object.values(recs()).some((r) => r.v?.identityKey === ann && r.v.blocked.length > 0);
  const three = async () => {
    const all = ['one', 'two', 'three'].map((n) => new Device(n, world as never));
    for (const d of all) {
      await d.use();
      await d.importKeys(main, 'Main');
      await markNoticed(deps(d));
    }
    return all;
  };
  /** Everybody hears of everything, and cards still apart are joined, as the wallet does when it shows them. */
  const settleAll = async (all: Device[]) => {
    for (let i = 0; i < 2; i++)
      for (const d of all) {
        await on(d);
        await friends();
        await backup(d);
        if (live().length > 1) {
          join(live());
          await backup(d);
        }
      }
    for (const d of all.slice(0, -1)) {
      await on(d);
      await backup(d);
    }
  };

  test('what was written on the card that went into another goes there too, on every device', async () => {
    const all = await three();
    const [a, b] = all;
    await on(a);
    write(K, 'one');
    write(P, 'two');
    await sync(a);
    await on(b);
    await sync(b);
    write(P, 'three');
    write(P, '0123', 'phone');
    await on(a);
    join([K, P]);
    await sync(a);
    await settleAll(all);
    for (const d of all) {
      await on(d);
      expect(live()).toEqual([K]);
      for (const x of ['one', 'two', 'three', '0123']) expect(shown()).toContain(x);
      expect(_book()!.away).toEqual([]);
    }
  });

  // That the copy itself remembers the join is shown in seal.test.ts: this passes without that.
  test('a device a year behind takes in a join, writes, and joins the same two again: every note is there', async () => {
    const [a, b] = await three();
    await on(a);
    write(K, 'one');
    write(P, 'two');
    join([K, P]);
    await sync(a);
    later(365 * DAY);
    write(K, 'later', 'nick');
    await sync(a);
    await on(b);
    await sync(b);
    editContact([K], WHO[0], { paymail: 'ann@new.test' });
    write(P, 'three');
    join([K, P]);
    for (const x of ['one', 'two', 'three']) expect(shown()).toContain(x);
  });

  test('a block goes along when its card, back by an edit made elsewhere, is joined a second time', async () => {
    const all = await three();
    const [a, b, c] = all;
    await on(b);
    write(H, 'one');
    editContact([H], WHO[0], { identityKey: ann });
    setSender(pubOf(main), ann, { blocked: true });
    write(P, 'two');
    await sync(b);
    await on(b);
    join([P, H]);
    await sync(b);
    await on(c);
    write(H, 'three'); // it doesn't know of any of that yet
    await sync(c);
    await on(b);
    await sync(b);
    expect(live().sort()).toEqual([H, P]);
    join([P, H]);
    await sync(b);
    await on(a);
    write(K, 'four');
    await settleAll(all);
    for (const d of all) {
      await on(d);
      expect(live()).toEqual([K]);
      expect(isBlocked()).toBe(true);
      for (const x of ['one', 'two', 'three', 'four']) expect(shown()).toContain(x);
    }
  });

  test('removed elsewhere after a card was joined into it: what they never saw is kept, and the person asked', async () => {
    const [a, b] = await three();
    await on(a);
    write(K, 'one');
    await sync(a);
    await on(b);
    await sync(b);
    write(H, 'only here');
    expect(live()).toEqual([K, H]);
    join([K, H]);
    await on(a);
    later(1000);
    await removeContact([K]);
    write(H, 'other', 'nick'); // a card of its own there
    await sync(a);
    await on(b);
    await sync(b);
    expect(live()).toEqual([H]);
    expect(shown()).not.toContain('only here');
    expect(asked()).toContain('only here');
  });

  test('never joined into what is left of somebody removed on one device and blocked on another', async () => {
    await on(phone);
    write(K, 'one');
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    setSender(pubOf(main), ann, { blocked: true });
    await on(phone);
    later(1000);
    await removeContact([K]);
    await sync(phone);
    await on(laptop);
    await sync(laptop);
    write(P, 'two');
    join([K, P]);
    expect(shown()).toContain('two');
    expect(isBlocked()).toBe(true);
  });

  for (const [what, seeds] of [
    ['joins and blocks', [1, 2, 3, 5, 8]],
    ['and removals', [9035, 11, 12, 13, 14]],
  ] as const)
    for (const seed of seeds)
      test(`any order of edits, ${what}: nothing written is lost without a word (${seed})`, async () => {
        let x = seed;
        const rnd = (n: number) => {
          x = (x + 0x6d2b79f5) | 0;
          let t = Math.imul(x ^ (x >>> 15), 1 | x);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) % n;
        };
        world = makeWorld();
        lists = {};
        const all = await three();
        const owed = new Set<string>();
        let block = false;
        for (let i = 0; i < 14; i++) {
          const d = all[rnd(3)];
          await on(d);
          const what2 = rnd(20);
          if (what2 < 8) {
            write(IDS[rnd(3)], `<${i}>`);
            owed.add(`<${i}>`);
          } else if (what2 < 10) {
            later(1000);
            if (findCard(recs(), { identityKey: ann })) {
              setSender(pubOf(main), ann, { blocked: true });
              block = true;
            }
          } else if (what2 < 13) {
            if (live().length > 1) join(live());
          } else if (what2 < 14 && what === 'and removals') {
            const id = live()[0];
            if (!id) continue;
            later(1000);
            for (const t of owed) if (JSON.stringify(recs()[id].v).includes(t)) owed.delete(t);
            await removeContact([id]);
          } else await sync(d);
        }
        await settleAll(all);
        const [cards, questions, blocked]: [string[], string[], boolean[]] = [[], [], []];
        for (const d of all) {
          await on(d);
          cards.push(shown());
          questions.push(asked());
          blocked.push(isBlocked());
        }
        const lost = [...owed].filter(
          (t) => !cards.every((c) => c.includes(t)) && !questions.some((q) => q.includes(t)),
        );
        expect({ seed, lost, blocked }).toEqual({ seed, lost: [], blocked: [block, block, block] });
        expect(new Set(cards).size).toBe(1);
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
