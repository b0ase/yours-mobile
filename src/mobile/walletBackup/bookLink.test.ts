/** The real address book through the backup's interface, on two pretend devices and a pretend server. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { keepGlobals } from '../../testing/stubGlobals';
import type { Keys } from '../../utils/keys';
import { Device } from '../accountSync/testDevices';
import { markAgentAccount } from '../agents/agentAccounts';
import { blankCard, type Card } from '../book/cards';
import { _book, _closeBook, editContact, listed, openBook, removeContact, setSender } from '../book/store';
import { _useClient } from '../calls/friends';
import { setAddressBook } from './addressBook';
import { bookLink } from './bookLink';
import { backUpNow, bringBack, markNoticed, olderCopies } from './engine';
import type { BackupRecord } from './records';
import { openRecords } from './seal';
import { makeWorld, ORIGIN, type World } from './testServer';
import { PrivateKey } from '@bsv/sdk';

keepGlobals('chrome', 'localStorage');
const K = (c: string) => `02${c.repeat(64)}`;
const [ann, bo, cy] = ['a', 'b', 'c'].map(K);
const DAY = 86_400_000;
const realNow = Date.now;

let world: World;
let phone: Device;
let laptop: Device;
let main: Keys;
const pubOf = (k: Keys) => PrivateKey.fromWif(k.identityWif).toPublicKey().toString();
const acct = (k: Keys) => ({ key: pubOf(k), address: k.identityAddress });
const deps = (d: Device) => ({
  store: d.store,
  fetch: world.fetch,
  now: () => world.clock.t,
  enabled: true,
  origin: ORIGIN,
  device: 'test',
});
const later = (ms = 60_000) => void (world.clock.t += ms);
/** Pick a device up, as when the app starts there. `agent`: an agent account or a pot is the open one. */
const on = async (d: Device, agent?: Keys) => {
  await d.use();
  _closeBook();
  openBook([acct(main)], null, agent && acct(agent));
};
const backUp = async (d: Device, agent?: Keys) => {
  later();
  await on(d, agent);
  return backUpNow(deps(d));
};
const edit = (key: string, name: string, change: Partial<Card>) => {
  later(1000);
  editContact([], { identityKey: key, name }, change);
};
const cards = () => Object.fromEntries((listed() ?? []).map((c) => [c.name, c]));
const seen = async (d: Device) => {
  await on(d);
  return cards();
};
const saved = async () => {
  const c = world.server.of(pubOf(main))[0];
  return openRecords(c.bundle, PrivateKey.fromWif(main.identityWif), c.n);
};

beforeEach(async () => {
  world = makeWorld();
  Date.now = () => world.clock.t;
  _useClient(() => null);
  setAddressBook(bookLink);
  phone = new Device('phone', world as never);
  laptop = new Device('laptop', world as never);
  await phone.use();
  main = await phone.create('Main');
  await markNoticed(deps(phone));
  await laptop.use();
  await laptop.importKeys(main, 'Main');
  await markNoticed(deps(laptop));
});
afterEach(() => {
  Date.now = realNow;
  setAddressBook(null);
  _closeBook();
});

describe('two devices', () => {
  test('add, edit and remove go across, whole', async () => {
    await on(phone);
    edit(ann, 'Ann', { notes: 'met in May', birthday: '02-29', phone: '123' });
    edit(bo, 'Bo', { nick: 'B' });
    setSender(pubOf(main), cy, { blocked: true });
    await backUp(phone);
    await backUp(laptop);
    expect(await seen(laptop)).toMatchObject({
      Ann: { notes: 'met in May', birthday: '02-29', phone: '123' },
      Bo: { nick: 'B' },
    });
    expect(_book()!.recs[`k:${cy}`].v!.blocked).toEqual(['*']);

    edit(ann, 'Ann', { notes: 'moved' });
    await removeContact([`k:${bo}`]);
    await backUp(laptop);
    await backUp(phone);
    expect(Object.keys(await seen(phone))).toEqual(['Ann']);
    expect(cards().Ann).toMatchObject({ notes: 'moved', birthday: '02-29' });

    // Settled: nobody keeps saving, also when the app starts again.
    const n = world.server.of(pubOf(main))[0].n;
    await backUp(laptop);
    await backUp(phone);
    world.net.ops.length = 0;
    await backUp(laptop);
    await backUp(phone);
    expect(world.net.ops).toEqual(['head', 'head']);
    expect(world.server.of(pubOf(main))[0].n).toBe(n);
  });

  test('one offline for days: both notes are kept, its other cards too, and a removal stays one', async () => {
    await on(phone);
    for (const [k, n] of [
      [ann, 'Ann'],
      [bo, 'Bo'],
    ])
      edit(k, n, { notes: 'first' });
    await backUp(phone);
    await backUp(laptop);
    await on(phone); // offline from here
    edit(ann, 'Ann', { notes: 'phone, Monday' });
    edit(bo, 'Bo', { notes: 'phone, Monday' });
    edit(cy, 'Cy', { notes: 'new on the phone' });
    later(DAY);
    await on(laptop);
    edit(ann, 'Ann', { notes: 'laptop, Tuesday' });
    await removeContact([`k:${bo}`]);
    await backUp(laptop);
    later(3 * DAY);
    await backUp(phone);
    await backUp(laptop);
    for (const d of [phone, laptop]) {
      const c = await seen(d);
      expect(Object.keys(c).sort()).toEqual(['Ann', 'Cy']);
      expect(c.Ann.notes).toBe('laptop, Tuesday\nphone, Monday');
    }
  });

  test('an older copy brings back who was removed, and whoever came since stays', async () => {
    await on(phone);
    edit(ann, 'Ann', { notes: 'kept' });
    edit(bo, 'Bo', { notes: 'kept' });
    await backUp(phone);
    const n = (await olderCopies(deps(phone)))[0].n;
    await removeContact([`k:${ann}`]);
    edit(cy, 'Cy', { notes: 'new' });
    await backUp(phone);
    later();
    await on(phone);
    await bringBack(deps(phone), n);
    await backUp(laptop);
    for (const d of [phone, laptop]) {
      const c = await seen(d);
      expect(Object.keys(c).sort()).toEqual(['Ann', 'Bo', 'Cy']);
      expect(c.Ann.notes).toBe('kept');
    }
  });

  test('written while the clock was a year ahead: it does not win for ever', async () => {
    await on(phone);
    later(365 * DAY);
    edit(ann, 'Ann', { notes: 'from the future' });
    later(-365 * DAY);
    await backUp(phone);
    await backUp(laptop);
    await on(laptop);
    edit(ann, 'Ann', { notes: 'later' });
    await backUp(laptop);
    await backUp(phone);
    expect((await seen(phone)).Ann.notes).toBe('later');
  });

  test('the book is not open yet: nothing is saved, and it is not taken for an empty one', async () => {
    await on(phone);
    edit(ann, 'Ann', {});
    await phone.use();
    phone.ls.delete('bwallet.book.owner');
    _closeBook();
    expect(
      await backUpNow(deps(phone)).then(
        () => 'saved',
        () => 'not',
      ),
    ).toBe('not');
    expect(world.server.of(pubOf(main))).toEqual([]);
  });
});

test('an agent’s contacts never reach the person’s backup, nor the person’s the agent’s book', async () => {
  await on(phone);
  edit(ann, 'Ann', { notes: 'the person’s' });
  await phone.use();
  const agent = await phone.create('Agent');
  markAgentAccount(agent.identityAddress, [], 1);
  await on(phone, agent);
  edit(bo, 'Bo', { notes: 'the agent’s' });
  expect(Object.keys(cards())).toEqual(['Bo']);
  // Backed up while the agent's account is the open one.
  await backUp(phone, agent);
  const text = JSON.stringify([...(await saved()).values()]);
  expect(text).toContain('the person’s');
  expect(text).not.toContain('the agent’s');
  // A card that comes while it is open goes to the person's book.
  await backUp(laptop);
  edit(cy, 'Cy', { notes: 'from the laptop' });
  await backUp(laptop);
  await backUp(phone, agent);
  expect(Object.keys(cards())).toEqual(['Bo']);
  expect(Object.keys(await seen(phone)).sort()).toEqual(['Ann', 'Cy']);
  expect(Object.keys(await seen(laptop)).sort()).toEqual(['Ann', 'Cy']);
});

describe('the book’s merge, through the interface', () => {
  const merge = (...sets: BackupRecord[][]) => sets.reduce((a, b) => bookLink.mergeRecs(a, b));
  const text = (r: BackupRecord[]) => JSON.stringify([...r].sort((a, b) => (a.id < b.id ? -1 : 1)));

  test('random sets: either way round, twice over, and without a removal in any order: one answer, nothing given changed', () => {
    let seed = 7;
    const dice = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let removals = false;
    const some = (): BackupRecord[] =>
      ['k:1', 'k:2', 'k:3', 'k:4'].flatMap((id) => {
        if (!dice(4)) return [];
        // Few times and devices, so that the same moment, also with other content, comes up often.
        const v =
          !removals || dice(4) ? { ...blankCard({}, `n${dice(3)}`), ...(dice(2) ? { later: dice(3) } : {}) } : null;
        return [{ id, v, at: dice(3), dev: 'ab'[dice(2)] }];
      });
    let whole = 0;
    for (let i = 0; i < 6000; i++) {
      removals = i % 2 > 0;
      const [a, b, c] = [some(), some(), some()];
      const before = JSON.stringify([a, b, c]);
      expect(text(merge(a, b))).toBe(text(merge(b, a)));
      expect(text(merge(a, a))).toBe(text(merge(a)));
      expect(text(merge(merge(a, b), merge(a, b)))).toBe(text(merge(a, b)));
      const all = text(merge(a, b, c));
      // A removal erases, so what only one device had is missing until that one adds it (book/edits.test.ts).
      if ([a, b, c].flat().every((r) => r.v)) {
        whole++;
        expect(text(merge(c, b, a))).toBe(all);
        expect(text(merge(a, merge(b, c)))).toBe(all);
        expect(text(merge(merge(a, b, c), b))).toBe(all);
      }
      // There or not is the same whatever the order.
      const there = (r: BackupRecord[]) => r.flatMap((x) => (x.v ? [x.id] : [])).sort();
      expect(there(merge(c, b, a))).toEqual(there(merge(a, merge(b, c))));
      expect(JSON.stringify([a, b, c])).toBe(before);
    }
    expect(whole).toBeGreaterThan(2999);
  }, 60_000);

  test('the same time and device, other content: both devices end with the same card, whoever goes first', async () => {
    for (const first of [phone, laptop]) {
      const second = first === phone ? laptop : phone;
      const base = { id: `k:${ann}`, at: world.clock.t, dev: 'same' };
      const card = { ...blankCard({ identityKey: ann }, 'Ann'), from: [{ src: 'note' as const, acct: '' }] };
      await on(phone);
      await bookLink.write(pubOf(main), [{ ...base, v: { ...card, pronouns: 'they' } }]);
      await on(laptop);
      await bookLink.write(pubOf(main), [{ ...base, v: card }]);
      await backUp(first);
      await backUp(second);
      await backUp(first);
      expect((await seen(phone)).Ann).toEqual((await seen(laptop)).Ann);
      expect((await seen(phone)).Ann).toHaveProperty('pronouns', 'they');
      later(DAY);
    }
  });
});
