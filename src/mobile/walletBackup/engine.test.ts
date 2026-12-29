/* eslint-disable @typescript-eslint/no-explicit-any */
/** Two devices, one pretend server: the real storage, keys, stores and backup code. Every key is made in the run. */
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { keepGlobals } from '../../testing/stubGlobals';
import type { Keys } from '../../utils/keys';
import { Device } from '../accountSync/testDevices';
import { updateState as updateSync } from '../accountSync/state';
import { getAgentAccount } from '../agents/agentAccounts';
import { loadMail, updateMail, type Received, type Sent } from '../bmail/store';
import { getPot, getSub, makePot, saveSub, type Subscription } from '../pots/pots';
import { setAddressBook, type AddressBook } from './addressBook';
import { backUpNow, bringBack, currentMark, deleteBackupOf, olderCopies, turnOff, turnOn } from './engine';
import { BackupError } from './protocol';
import { DELETE_KEEP_MS, isNewer, type BackupRecord, type Records } from './records';
import { openRecords, sealRecords } from './seal';
import { stateOf, updateState } from './state';
import { makeWorld, ORIGIN, type World } from './testServer';

setDefaultTimeout(60_000);
afterAll(() => phone.store.clearPassKey());
keepGlobals('chrome', 'localStorage');

let world: World;
let phone: Device;
let laptop: Device;
let main: Keys;

const deps = (d: Device) => ({
  store: d.store,
  fetch: world.fetch,
  now: () => world.clock.t,
  enabled: true,
  origin: ORIGIN,
});
const later = (ms = 60_000) => void (world.clock.t += ms);
/** One backup on a device, a minute after whatever came before. */
const backUp = async (d: Device) => {
  later();
  await d.use();
  return backUpNow(deps(d));
};
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof BackupError ? e.code : `not a BackupError: ${String(e)}`;
  }
  return 'no error';
};
const key = () => PrivateKey.fromWif(main.identityWif);
const pub = () => key().toPublicKey().toString();
const newest = () => world.server.of(pub())[0];
const inside = async (): Promise<Records> => openRecords(newest().bundle, key(), newest().n);
const stateOn = (d: Device) => stateOf(d.local.walletBackup);
const plant = async (records: Records) => {
  const n = (world.server.heads.get(pub()) ?? 0) + 1;
  const bundle = await sealRecords(records, key(), n);
  world.server.copies.set(pub(), [
    { n, at: world.clock.t, size: bundle.length, shrunk: false, bundle },
    ...world.server.of(pub()),
  ]);
  world.server.heads.set(pub(), n);
};
const MARKS = 'bwallet.feed.bookmarks';
const post = (txid: string) => ({ txid, text: `post ${txid}` });
const bookmarks = (d: Device): string[] => JSON.parse(d.ls.get(MARKS) ?? '[]').map((p: any) => p.txid);
const setBookmarks = (d: Device, ...ids: string[]) => d.ls.set(MARKS, JSON.stringify(ids.map(post)));

beforeEach(async () => {
  world = makeWorld();
  phone = new Device('phone', world as any);
  laptop = new Device('laptop', world as any);
  await phone.use();
  main = await phone.create('Main');
  await laptop.use();
  await laptop.importKeys(main, 'Main');
});
afterEach(() => setAddressBook(null));

/** A small stand-in for the address book. */
const standIn = () => {
  const cards = new Map<string, BackupRecord>();
  const book: AddressBook = {
    read: async () => [...cards.values()],
    merge: async (_owner, news) => {
      for (const c of news) if (isNewer(c, cards.get(c.id))) cards.set(c.id, c);
    },
    onChange: () => () => undefined,
  };
  return { cards, book, put: (id: string, v: unknown, at = world.clock.t) => cards.set(id, { id, v, at, dev: 'aa' }) };
};

describe('two devices', () => {
  test('each gets what the other has, and then nothing more is written', async () => {
    setBookmarks(phone, 'a', 'b');
    phone.ls.set('bwx.displayCurrency', 'GBP');
    await backUp(phone);
    setBookmarks(laptop, 'c');
    expect((await backUp(laptop)).arrived).toBeGreaterThan(0);
    expect(bookmarks(laptop).sort()).toEqual(['a', 'b', 'c']);
    expect(laptop.ls.get('bwx.displayCurrency')).toBe('GBP');
    await backUp(phone);
    expect(bookmarks(phone).sort()).toEqual(['a', 'b', 'c']);
    const n = newest().n;
    for (let i = 0; i < 3; i++) {
      await backUp(laptop);
      await backUp(phone);
    }
    expect(newest().n).toBe(n);
  });

  test('the later change wins, whichever device backs up first', async () => {
    phone.ls.set('bwx.displayCurrency', 'GBP');
    await backUp(phone);
    await backUp(laptop);
    laptop.ls.set('bwx.displayCurrency', 'USD');
    await backUp(laptop);
    await backUp(phone);
    expect(phone.ls.get('bwx.displayCurrency')).toBe('USD');
    phone.ls.set('bwx.displayCurrency', 'GBP');
    await backUp(phone);
    await backUp(laptop);
    expect(laptop.ls.get('bwx.displayCurrency')).toBe('GBP');
  });

  test('a delete reaches the other device; a list that was lost is not a delete', async () => {
    setBookmarks(phone, 'a', 'b', 'c');
    await backUp(phone);
    await backUp(laptop);
    setBookmarks(phone, 'a', 'c');
    await backUp(phone);
    await backUp(laptop);
    expect(bookmarks(laptop)).toEqual(['a', 'c']);
    phone.ls.delete(MARKS); // the phone cleared it
    await backUp(phone);
    expect(bookmarks(phone)).toEqual(['a', 'c']);
    phone.ls.set(MARKS, '[{"txid":"a"'); // cut off while writing
    await backUp(phone);
    expect(bookmarks(phone)).toEqual(['a', 'c']);
    await backUp(laptop);
    expect(bookmarks(laptop)).toEqual(['a', 'c']);
  });

  test('all of the browser storage cleared: everything comes back and nothing is lost', async () => {
    setBookmarks(phone, 'a', 'b');
    phone.ls.set('bwallet.home.layout.' + main.identityAddress, '{"v":1}');
    await backUp(phone);
    const before = await inside();
    phone.ls.clear();
    await backUp(phone);
    expect(bookmarks(phone)).toEqual(['a', 'b']);
    expect(phone.ls.get('bwallet.home.layout.' + main.identityAddress)).toBe('{"v":1}');
    expect([...(await inside()).keys()].sort()).toEqual([...before.keys()].sort());
  });

  test('another device saves in between: read again, merge, both are kept', async () => {
    setBookmarks(phone, 'a');
    await backUp(phone);
    await backUp(laptop);
    setBookmarks(phone, 'a', 'p');
    const theirs = new Map(await inside());
    theirs.set(`${MARKS}||x`, { id: `${MARKS}||x`, v: post('x'), at: world.clock.t, dev: 'bb' });
    let once = true;
    world.net.before = async (op) => {
      if (op !== 'put' || !once) return;
      once = false;
      await plant(theirs);
    };
    await backUp(phone);
    expect(bookmarks(phone).sort()).toEqual(['a', 'p', 'x']);
    expect([...(await inside()).keys()]).toContain(`${MARKS}||p`);
    expect(world.net.ops.filter((o) => o === 'put').length).toBeGreaterThanOrEqual(2);
  });

  test('beaten to it every time: says so and stops trying', async () => {
    setBookmarks(phone, 'a');
    world.net.before = (op) => (op === 'put' ? plant(new Map()) : undefined);
    expect(await code(backUp(phone))).toBe('busy');
    expect(world.net.ops.filter((o) => o === 'put').length).toBe(4);
  });
});

describe('what goes in', () => {
  test('nothing that is not on the list, and nothing readable on the way', async () => {
    phone.ls.set('bwallet.bchat.session', '{"token":"SESSIONTOKEN"}');
    phone.ls.set('bwallet.prefs', '{"sounds":false,"oneClick":true,"oneClickLimit":500,"confirmWithBiometrics":false}');
    phone.ls.set('bwallet.pair.sessions', '[{"key":"PAIRING"}]');
    setBookmarks(phone, 'readable-post');
    await backUp(phone);
    const text = JSON.stringify([...(await inside()).values()]);
    for (const no of ['SESSIONTOKEN', 'PAIRING', 'oneClick', 'Biometrics', main.identityWif, main.mnemonic as string])
      expect(text).not.toContain(no);
    expect(text).toContain('readable-post');
    for (const b of world.net.bodies) expect(b).not.toContain('readable-post');
  });

  test('a copy can not switch on one-tap pay or anything else that is not on the list', async () => {
    const id = 'bwallet.prefs||oneClick';
    await plant(
      new Map([
        [id, { id, v: true, at: 5, dev: 'x' }],
        ['bwallet.pair.sessions||', { id: 'bwallet.pair.sessions||', v: '[1]', at: 5, dev: 'x' }],
      ]),
    );
    phone.ls.set('bwallet.prefs', '{"sounds":false,"oneClick":false}');
    await backUp(phone);
    expect(JSON.parse(phone.ls.get('bwallet.prefs')!)).toEqual({ sounds: false, oneClick: false });
    expect(phone.ls.has('bwallet.pair.sessions')).toBe(false);
    // Not known here, so carried along as it was.
    expect((await inside()).get(id)?.v).toBe(true);
  });

  test('recovery words typed into something stay on the device, and are not taken for a delete', async () => {
    const words = main.mnemonic as string;
    phone.ls.set(MARKS, JSON.stringify([post('a'), { txid: 'w', text: words }]));
    await backUp(phone);
    const r = await inside();
    expect(r.has(`${MARKS}||a`)).toBe(true);
    expect(r.has(`${MARKS}||w`)).toBe(false);
    expect(bookmarks(phone)).toEqual(['a', 'w']);
    // One that was saved before the words were put in it: the old one stays saved, the new one stays here.
    phone.ls.set(MARKS, JSON.stringify([{ txid: 'a', text: words }]));
    await backUp(phone);
    expect((await inside()).get(`${MARKS}||a`)?.v).toEqual(post('a'));
    expect(JSON.parse(phone.ls.get(MARKS)!)[0].text).toBe(words);
  });

  test("another person's account on this device is left out", async () => {
    await phone.use();
    const other = await phone.importKeys(await laptop.use().then(() => laptop.create('Someone else')), 'Someone else');
    phone.ls.set(`bwallet.home.layout.${other}`, '{"theirs":1}');
    phone.ls.set(`bwallet.home.layout.${main.identityAddress}`, '{"mine":1}');
    await backUp(phone);
    const text = JSON.stringify([...(await inside()).values()]);
    expect(text).toContain('mine');
    expect(text).not.toContain('theirs');
  });

  test('mail: marks, sent letters and people, never what a sent letter carried or what arrived', async () => {
    const me = main.identityPubKey;
    const letter = (id: string, over = {}) =>
      ({ id, from: 'f', at: 1, subject: 's', body: 'ARRIVED', ...over }) as unknown as Received;
    const sent = {
      id: 'out',
      to: 't',
      toLabel: '$t',
      at: 5,
      subject: 'hi',
      body: 'mine',
      agreement: { x: 'AGREEMENT' },
    } as unknown as Sent;
    await phone.use();
    updateMail(me, (s) => ({
      ...s,
      received: [letter('1', { archived: true }), letter('2')],
      sent: [sent],
      contacts: ['k'],
      blocked: ['z'],
    }));
    await backUp(phone);
    const text = JSON.stringify([...(await inside()).values()]);
    expect(text).not.toContain('ARRIVED');
    expect(text).not.toContain('AGREEMENT');
    await laptop.use();
    updateMail(me, (s) => ({ ...s, received: [letter('2')] }));
    await backUp(laptop);
    let there = loadMail(me);
    expect(there.sent.map((s) => s.body)).toEqual(['mine']);
    expect(there.contacts).toEqual(['k']);
    expect(there.blocked).toEqual(['z']);
    // The letter's mark waits until the letter is here.
    updateMail(me, (s) => ({ ...s, received: [letter('1'), ...s.received] }));
    await backUp(laptop);
    there = loadMail(me);
    expect(there.received.find((r) => r.id === '1')?.archived).toBe(true);
    // Moved back out of the archive on one, and out on the other.
    updateMail(me, (s) => ({ ...s, received: s.received.map((r) => ({ ...r, archived: false })) }));
    await backUp(laptop);
    await backUp(phone);
    expect(loadMail(me).received.find((r) => r.id === '1')?.archived).toBeFalsy();
    expect((loadMail(me).sent[0] as any).agreement).toEqual({ x: 'AGREEMENT' });
  });
});

describe('pots and subscriptions come back stopped', () => {
  const sub = (potId: string): Subscription => ({
    id: 'sub1',
    potId,
    payee: { kind: 'address', address: '1abc' } as any,
    amount: { value: 5, currency: 'USD' } as any,
    period: 'month' as any,
    start: 1_800_000_000_000,
    maxCount: null,
    paidCount: 7,
    periodIndex: 7,
    nextDue: 1_890_000_000_000,
    status: 'active',
    mode: 'onOpen',
  });

  test('on a new device: a stopped pot, a paused subscription, no progress', async () => {
    await phone.use();
    const pot = await phone.create('Rent pot');
    await updateSync(phone.store, (s) => ({ ...s, made: { ...s.made, [pot.identityAddress]: true } }));
    makePot(pot.identityAddress, 'Rent');
    saveSub(sub(pot.identityAddress));
    await backUp(phone);
    // Not until its account is there.
    await backUp(laptop);
    expect(getPot(pot.identityAddress)).toBeNull();
    expect(getSub('sub1')).toBeNull();
    await laptop.importKeys(pot, 'Rent pot');
    await updateSync(laptop.store, (s) => ({ ...s, made: { ...s.made, [pot.identityAddress]: true } }));
    // It is stopped from the first moment its record exists.
    await backUp(laptop);
    expect(getPot(pot.identityAddress)?.name).toBe('Rent');
    expect(getAgentAccount(pot.identityAddress)?.stopped).toBe(true);
    expect(getSub('sub1')).toMatchObject({ status: 'paused', paidCount: 0, periodIndex: 0 });
    // And none of it stops or changes the one that pays.
    await backUp(phone);
    expect(getSub('sub1')).toMatchObject({ status: 'active', paidCount: 7 });
    expect(getAgentAccount(pot.identityAddress)?.stopped).toBeFalsy();
    // Cancelled on one is cancelled on the other.
    await laptop.use();
    saveSub({ ...getSub('sub1')!, status: 'cancelled', cancelledAt: world.clock.t });
    await backUp(laptop);
    await backUp(phone);
    expect(getSub('sub1')?.status).toBe('cancelled');
  });
});

describe('stops when it must', () => {
  test('deleted on one device: the other stops too, and starts only when the person turns it on', async () => {
    setBookmarks(phone, 'a');
    await backUp(phone);
    await backUp(laptop);
    await phone.use();
    await turnOff(deps(phone), { deleteSaved: true });
    expect(world.server.of(pub())).toEqual([]);
    setBookmarks(laptop, 'a', 'b');
    expect((await backUp(laptop)).on).toBe(false);
    expect(stateOn(laptop)).toMatchObject({ on: false, offBecause: 'deleted' });
    expect(world.server.of(pub())).toEqual([]);
    expect((await backUp(laptop)).on).toBe(false);
    expect((await turnOn(deps(laptop))).on).toBe(true);
    expect((await inside()).has(`${MARKS}||b`)).toBe(true);
    expect(stateOn(laptop).startAgain).toBe(false);
    expect((await backUp(phone)).on).toBe(false);
  });

  test('a new device that finds a deleted backup stops as well', async () => {
    await backUp(phone);
    await turnOff(deps(phone), { deleteSaved: true });
    expect((await backUp(laptop)).on).toBe(false);
    expect(world.server.of(pub())).toEqual([]);
  });

  test('the newest copy can not be opened: nothing is written over it, or changed here', async () => {
    setBookmarks(phone, 'a');
    await backUp(phone);
    const good = newest();
    const n = good.n + 1;
    const broken = (bundle: string) => {
      world.server.copies.set(pub(), [{ ...good, n, bundle }, good]);
      world.server.heads.set(pub(), n);
    };
    setBookmarks(phone, 'a', 'b');
    world.net.ops.length = 0;
    broken(good.bundle); // an old copy under a new number
    expect(await code(backUp(phone))).toBe('damaged');
    broken(JSON.stringify({ ...JSON.parse(good.bundle), n, v: 2 }));
    expect(await code(backUp(phone))).toBe('newer');
    broken('not json');
    expect(await code(backUp(phone))).toBe('damaged');
    expect(world.net.ops).not.toContain('put');
    expect(bookmarks(phone)).toEqual(['a', 'b']);
    expect(stateOn(phone).problem).toBe('damaged');
  });

  test('a server that goes back in time is not believed', async () => {
    await backUp(phone);
    setBookmarks(phone, 'a');
    await backUp(phone);
    world.server.copies.set(pub(), world.server.of(pub()).slice(1));
    world.server.heads.set(pub(), 1);
    setBookmarks(phone, 'a', 'b');
    expect(await code(backUp(phone))).toBe('older');
  });

  test('locked, offline, wrong clock, address book unreadable: nothing saved, the reason kept', async () => {
    await backUp(phone);
    const n = newest().n;
    setBookmarks(phone, 'a');
    world.net.before = () => {
      throw new TypeError('no network');
    };
    expect(await code(backUp(phone))).toBe('offline');
    world.net.before = null;
    expect(await code(backUpNow({ ...deps(phone), now: () => world.clock.t + 3_600_000 }))).toBe('clock');
    setAddressBook({ ...standIn().book, read: () => Promise.reject(new Error('busy')) });
    expect(await code(backUp(phone))).toBe('storage');
    setAddressBook(null);
    await phone.lock();
    expect(await code(backUpNow(deps(phone)))).toBe('locked');
    expect(newest().n).toBe(n);
  });

  test('turned off while the copy is on its way: not sent', async () => {
    setBookmarks(phone, 'a');
    world.net.before = async (op) => {
      if (op === 'get') await updateState(phone.store, (s) => ({ ...s, on: false }));
    };
    expect((await backUp(phone)).on).toBe(false);
    expect(world.server.of(pub())).toEqual([]);
  });

  test('the owner account gone from the device: stops, never moves to another', async () => {
    await backUp(phone);
    const other = await phone.create('Second');
    await phone.lose(main.identityAddress);
    expect(await code(backUp(phone))).toBe('owner-missing');
    expect(world.server.of(PrivateKey.fromWif(other.identityWif).toPublicKey().toString())).toEqual([]);
  });

  test('a main account picked in account syncing takes over: its own backup, and the old copies stay', async () => {
    setBookmarks(phone, 'a');
    await backUp(phone);
    const second = await phone.create('Second');
    const pub2 = PrivateKey.fromWif(second.identityWif).toPublicKey().toString();
    await updateSync(phone.store, (s) => ({ ...s, on: true, main: { address: second.identityAddress, key: pub2 } }));
    await backUp(phone);
    expect(world.server.of(pub2).length).toBe(1);
    expect(world.server.of(pub()).length).toBe(1);
    expect(stateOn(phone)).toMatchObject({ n: 1, owner: { key: pub2 } });
    expect(bookmarks(phone)).toEqual(['a']);
  });

  test('off in the build: no request, no change', async () => {
    const off = { ...deps(phone), enabled: false };
    setBookmarks(phone, 'a');
    await phone.use();
    const before = JSON.stringify(phone.local);
    expect(await backUpNow(off)).toEqual({ on: false, arrived: 0 });
    await turnOn(off);
    await turnOff(off, { deleteSaved: true });
    await bringBack(off, 1);
    await deleteBackupOf(off, main.identityAddress);
    expect(await olderCopies(off)).toEqual([]);
    expect(world.net.ops).toEqual([]);
    expect(JSON.stringify(phone.local)).toBe(before);
    expect(phone.ls.has('bwallet.backup.seen')).toBe(false);
  });

  test('deleting the owner account deletes its backup, and only the owner’s', async () => {
    await backUp(phone);
    await deleteBackupOf(deps(phone), 'someone');
    expect(world.server.of(pub()).length).toBe(1);
    await deleteBackupOf(deps(phone), main.identityAddress);
    expect(world.server.of(pub())).toEqual([]);
  });
});

describe('contacts, through the one interface', () => {
  test('go in, come out, deletes too', async () => {
    const a = standIn();
    const b = standIn();
    a.put('ann', { name: 'Ann' });
    setAddressBook(a.book);
    await backUp(phone);
    setAddressBook(b.book);
    await backUp(laptop);
    expect(b.cards.get('ann')?.v).toEqual({ name: 'Ann' });
    expect(stateOn(laptop).counts?.contacts).toBe(1);
    b.put('ann', null);
    await backUp(laptop);
    setAddressBook(a.book);
    await backUp(phone);
    expect(a.cards.get('ann')?.v).toBeNull();
    // Settled: the next one only asks for the number.
    world.net.ops.length = 0;
    await backUp(phone);
    expect(world.net.ops).toEqual(['head']);
  });

  test('without an address book on this device they are carried along', async () => {
    const a = standIn();
    a.put('ann', { name: 'Ann' });
    setAddressBook(a.book);
    await backUp(phone);
    setAddressBook(null);
    setBookmarks(laptop, 'x');
    await backUp(laptop);
    expect((await inside()).get('contact||ann')?.v).toEqual({ name: 'Ann' });
  });

  test('under half left: saved as shrunk, the person is told, and one tap brings them back', async () => {
    const a = standIn();
    for (const n of ['a', 'b', 'c', 'd', 'e']) a.put(n, { name: n });
    setAddressBook(a.book);
    await backUp(phone);
    const good = newest().n;
    later();
    for (const n of ['a', 'b', 'c']) a.put(n, null);
    await backUp(phone);
    expect(newest().shrunk).toBe(true);
    expect(stateOn(phone).shrunk).toMatchObject({ good, before: { contacts: 5 }, after: { contacts: 2 } });
    later();
    await bringBack(deps(phone), good);
    expect([...a.cards.values()].filter((c) => c.v).length).toBe(5);
    expect(stateOn(phone).shrunk).toBeNull();
    expect(newest().shrunk).toBe(false);
  });
});

describe('older copies', () => {
  test('are listed newest first, and bringing one back keeps what is newer', async () => {
    setBookmarks(phone, 'a', 'b');
    phone.ls.set('bwx.displayCurrency', 'GBP');
    await backUp(phone);
    const n = newest().n;
    setBookmarks(phone, 'b', 'c');
    phone.ls.set('bwx.displayCurrency', 'USD');
    await backUp(phone);
    expect((await olderCopies(deps(phone))).map((c) => c.n)).toEqual([n + 1, n]);
    later();
    await bringBack(deps(phone), n);
    expect(bookmarks(phone).sort()).toEqual(['a', 'b', 'c']);
    expect(phone.ls.get('bwx.displayCurrency')).toBe('GBP');
    // It is an edit like any other: the other device gets it too.
    await backUp(laptop);
    expect(bookmarks(laptop).sort()).toEqual(['a', 'b', 'c']);
    expect(await code(bringBack(deps(laptop), 99))).toBe('gone');
  });

  test('a delete is forgotten after 180 days', async () => {
    setBookmarks(phone, 'a', 'b');
    await backUp(phone);
    setBookmarks(phone, 'a');
    await backUp(phone);
    expect((await inside()).get(`${MARKS}||b`)?.v).toBeNull();
    later(DELETE_KEEP_MS + 60_000);
    setBookmarks(phone, 'a', 'z');
    await backUp(phone);
    expect((await inside()).has(`${MARKS}||b`)).toBe(false);
    expect(bookmarks(phone)).toEqual(['a', 'z']);
  });
});

test('the runner’s mark changes with what is saved, and with nothing else', async () => {
  await backUp(phone);
  const at = () => currentMark(deps(phone));
  const a = await at();
  phone.ls.set('bwallet.resume', 'x');
  expect(await at()).toBe(a);
  setBookmarks(phone, 'a');
  expect(await at()).not.toBe(a);
});
