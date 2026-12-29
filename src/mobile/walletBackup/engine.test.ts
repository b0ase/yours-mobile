/* eslint-disable @typescript-eslint/no-explicit-any */
/** Two devices, one pretend server: the real storage, keys, stores and backup code. Every key is made in the run. */
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { keepGlobals } from '../../testing/stubGlobals';
import type { Keys } from '../../utils/keys';
import { Device } from '../accountSync/testDevices';
import { updateState as updateSync } from '../accountSync/state';
import { getAgentAccount, setAgentStopped } from '../agents/agentAccounts';
import { loadMail, updateMail, type Received, type Sent } from '../bmail/store';
import { getPot, getSub, makePot, saveSub, type Subscription } from '../pots/pots';
import { setAddressBook, type AddressBook } from './addressBook';
import {
  answerOnly,
  backUpNow,
  bringBack,
  deletableOlds,
  deleteBackupOf,
  deleteOldCopies,
  includeInBackup,
  look,
  markNoticed,
  olderCopies,
  runHere,
  runningElsewhere,
  startAgainHere,
  startFrom,
  takenElsewhere,
  toldKept,
  turnOff,
  turnOn,
} from './engine';
import { BackupError } from './protocol';
import { DELETE_KEEP_MS, isNewer, type BackupRecord, type Records } from './records';
import { openRecords, sealRecords } from './seal';
import { stateOf, updateState } from './state';
import { keptWarning, statusLine } from './status';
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
  device: d === phone ? 'the phone' : 'the laptop',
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
  await markNoticed(deps(phone));
  await laptop.use();
  await laptop.importKeys(main, 'Main');
  await markNoticed(deps(laptop));
});
afterEach(() => setAddressBook(null));

/**
 * A small stand-in for the address book, with the real one's shape: lists of account keys on a card, and a merge of its
 * own. Here the later card wins but an account blocked on either stays blocked, so a merge that isn't the book's shows.
 */
const mergeRecs: AddressBook['mergeRecs'] = (a, b) => {
  const out = new Map<string, BackupRecord>();
  for (const c of [...a, ...b]) {
    const was = out.get(c.id);
    const [top, low] = !was || isNewer(c, was) ? [c, was] : [was, c];
    const blocked = [...new Set([top, low].flatMap((r) => (r?.v as { blocked?: string[] } | null)?.blocked ?? []))];
    out.set(c.id, top.v && blocked.length ? { ...top, v: { ...top.v, blocked: blocked.sort() } } : top);
  }
  return [...out.values()];
};
const standIn = () => {
  const cards = new Map<string, BackupRecord>();
  const book: AddressBook = {
    read: async () => [...cards.values()],
    mergeRecs,
    restore: (now, old, how) =>
      mergeRecs(now ? [now] : [], [{ ...old, at: Math.max(how.now, (now?.at ?? 0) + 1), dev: how.dev }])[0],
    without: (c) => c,
    device: () => 'aa',
    write: async (_owner, news) => {
      for (const c of mergeRecs([...cards.values()], news)) cards.set(c.id, c);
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
    // Said each time, and never sent later as if it had been.
    expect(stateOn(phone).kept).toEqual({ [`${MARKS}||a`]: 'a saved post' });
    for (let i = 0; i < 3; i++) {
      if (i === 2) setBookmarks(laptop, 'b');
      await backUp(i === 2 ? laptop : phone);
      await backUp(phone);
      expect(JSON.stringify([...(await inside()).values()])).not.toContain(words);
      expect(stateOn(phone).kept).toEqual({ [`${MARKS}||a`]: 'a saved post' });
      expect(statusLine(stateOn(phone), world.clock.t)).toContain('Not in the backup: a saved post.');
    }
    expect(keptWarning(stateOn(phone))).toContain('a saved post');
    await phone.use();
    await toldKept(phone.store);
    await backUp(phone);
    expect(keptWarning(stateOn(phone))).toBeNull();
    // Taken out: backed up, and nothing more is said.
    setBookmarks(phone, 'a', 'c');
    await backUp(phone);
    expect((await inside()).get(`${MARKS}||c`)?.v).toEqual(post('c'));
    expect(stateOn(phone).kept).toBeUndefined();
    expect(statusLine(stateOn(phone), world.clock.t)).toBe('Last backed up just now.');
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
    updateMail(me, (s) => ({ ...s, received: [letter('2')], blocked: ['y'] }));
    await backUp(laptop);
    let there = loadMail(me);
    expect(there.sent.map((s) => s.body)).toEqual(['mine']);
    expect(there.contacts).toEqual(['k']);
    // Blocked and trusted senders are on their cards, in the address book: the mailbox's own list is left alone.
    expect(there.blocked).toEqual(['y']);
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

describe('which device runs it', () => {
  test('Resume knows, taking it over stops it there, and nothing else does', async () => {
    await phone.use();
    const pot = await phone.create('Pot');
    const id = pot.identityAddress;
    const mine = (d: Device) => updateSync(d.store, (s) => ({ ...s, made: { ...s.made, [id]: true } }));
    await mine(phone);
    makePot(id, 'Rent');
    saveSub({
      id: 's',
      potId: id,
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
    const what = [{ potId: id }, { potId: id, subId: 's' }];
    await backUp(phone);
    await laptop.use();
    await laptop.importKeys(pot, 'Pot');
    await mine(laptop);
    await backUp(laptop);
    expect(await runningElsewhere(deps(laptop), what)).toEqual({ state: 'yes', device: 'the phone' });
    // Backing up from the other device changes nothing on the one that pays.
    await backUp(phone);
    expect(getSub('s')?.status).toBe('active');
    expect(getAgentAccount(id)?.stopped).toBeFalsy();
    expect(await runningElsewhere(deps(phone), what)).toEqual({ state: 'no' });
    const pay = { potId: id, subId: 's' };
    await phone.use();
    expect(await takenElsewhere(deps(phone), pay)).toBe('no');
    // Taken over. Not saved yet: the copy still names the phone, but this one's claim is the later one.
    later();
    await laptop.use();
    setAgentStopped(id, false);
    saveSub({ ...getSub('s')!, status: 'active' }, { resume: true });
    expect(await takenElsewhere(deps(laptop), pay)).toBe('no');
    await backUp(laptop);
    expect(await takenElsewhere(deps(laptop), pay)).toBe('no');
    // The phone hasn't backed up since: it finds out before it pays. Before it has heard of another device, no answer
    // means it pays as before; after, that it waits.
    await phone.use();
    world.net.before = () => {
      throw new TypeError('no network');
    };
    expect(await takenElsewhere(deps(phone), pay)).toBe('no');
    world.net.before = null;
    expect(getSub('s')?.status).toBe('active');
    expect(await takenElsewhere(deps(phone), pay)).toBe('yes');
    world.net.before = () => {
      throw new TypeError('no network');
    };
    expect(await takenElsewhere(deps(phone), pay)).toBe('unknown');
    world.net.before = () => new Promise(() => undefined); // no answer, and none later in the next test either
    expect(await takenElsewhere(deps(phone), pay, 20)).toBe('unknown');
    await laptop.use();
    expect(await takenElsewhere(deps(laptop), pay, 20)).toBe('unknown');
    world.net.before = null;
    await backUp(phone);
    expect(getSub('s')?.status).toBe('paused');
    expect(getAgentAccount(id)?.stopped).toBe(true);
    expect(await runningElsewhere(deps(phone), what)).toEqual({ state: 'yes', device: 'the laptop' });
    await backUp(laptop);
    expect(getSub('s')?.status).toBe('active');
    // Paused there: free again.
    saveSub({ ...getSub('s')!, status: 'paused' });
    setAgentStopped(id, true);
    await backUp(laptop);
    await phone.use();
    expect(await runningElsewhere(deps(phone), what)).toEqual({ state: 'no' });
    world.net.before = () => {
      throw new TypeError('no network');
    };
    expect(await runningElsewhere(deps(phone), what)).toEqual({ state: 'unknown' });
  });
});

describe('who pays, when it isn’t plain', () => {
  const pay = { potId: '', subId: 's' };
  const noNet = () => {
    throw new TypeError('no network');
  };
  const sub = (potId: string) =>
    saveSub({
      id: 's',
      potId,
      payee: { kind: 'address', address: '1abc', name: 'Rent Co' } as any,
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
  /** The same pot with the same order, running on these devices before either has a backup. */
  const runsOn = async (...devices: Device[]) => {
    await phone.use();
    const pot = await phone.create('Pot');
    pay.potId = pot.identityAddress;
    for (const d of [phone, laptop]) {
      await d.use();
      if (d === laptop) await d.importKeys(pot, 'Pot');
      await updateSync(d.store, (s) => ({ ...s, made: { ...s.made, [pay.potId]: true } }));
      if (!devices.includes(d)) continue;
      makePot(pay.potId, 'Rent');
      sub(pay.potId);
    }
  };
  const taken = async (d: Device) => {
    await d.use();
    return takenElsewhere(deps(d), pay, 500);
  };

  test('one device only: no answer changes nothing, however often', async () => {
    await runsOn(phone);
    await backUp(phone);
    await backUp(phone);
    world.net.before = noNet;
    expect(await taken(phone)).toBe('no');
  });

  test('anything at all from another device, and no answer means wait, also for a pot only this one ever ran', async () => {
    await runsOn(phone);
    await backUp(phone);
    setBookmarks(laptop, 'x');
    await backUp(laptop);
    await backUp(phone);
    world.net.before = noNet;
    expect(await taken(phone)).toBe('unknown');
    world.net.before = null;
    expect(await taken(phone)).toBe('no');
  });

  test('an old copy is no answer, and never lowers the highest number seen', async () => {
    await runsOn(phone);
    await backUp(phone);
    setBookmarks(laptop, 'x');
    await backUp(laptop);
    expect(await taken(phone)).toBe('no'); // it has seen the newest one now, without backing up
    const now = world.server.of(pub());
    world.server.copies.set(pub(), now.slice(1));
    world.server.heads.set(pub(), 1);
    expect(await taken(phone)).toBe('unknown');
    expect(await runningElsewhere(deps(phone), [pay])).toEqual({ state: 'unknown' });
    expect(await code(backUp(phone))).toBe('older');
    // Off and on again doesn't accept it either.
    await turnOff(deps(phone), { deleteSaved: false });
    expect(await code(turnOn(deps(phone)))).toBe('older');
  });

  describe('“Is this your only device?”', () => {
    /** The phone is wiped after a backup, and restored from its words. */
    const reinstalled = async () => {
      await runsOn(phone);
      setBookmarks(phone, 'x');
      await backUp(phone);
      const again = new Device('phone again', world as any);
      await again.use();
      await again.importKeys(main, 'Main');
      await markNoticed(deps(again));
      await backUp(again);
      return again;
    };

    test('asked after a reinstall and not again; no answer yet means wait; yes pays, until another device turns up', async () => {
      const again = await reinstalled();
      expect(stateOn(again).askOnly).toBe(true);
      world.net.before = noNet;
      expect(await taken(again)).toBe('unknown');
      // Without the newest copy there is no telling what comes later: nothing changes.
      expect(await code(answerOnly(deps(again), true))).toBe('offline');
      expect(stateOn(again).askOnly).toBe(true);
      world.net.before = null;
      await answerOnly(deps(again), true);
      expect(stateOn(again).askOnly).toBeUndefined();
      world.net.before = noNet;
      expect(await taken(again)).toBe('no');
      world.net.before = null;
      setBookmarks(again, 'x', 'y');
      await backUp(again);
      await backUp(again);
      world.net.before = noNet;
      expect(await taken(again)).toBe('no');
      world.net.before = null;
      // A device it has never heard of.
      setBookmarks(laptop, 'z');
      await backUp(laptop);
      await backUp(again);
      world.net.before = noNet;
      expect(await taken(again)).toBe('unknown');
      expect(stateOn(again).askOnly).toBeUndefined();
    });

    test('yes, and the old phone turns out to be alive: wait again, also when only a payment check heard it', async () => {
      const again = await reinstalled();
      await answerOnly(deps(again), true);
      later();
      setBookmarks(phone, 'x', 'from the old one');
      await backUp(phone);
      expect(await taken(again)).not.toBe('unknown');
      world.net.before = noNet;
      expect(await taken(again)).toBe('unknown');
    });

    test('no: waits as before, and is not asked again', async () => {
      const again = await reinstalled();
      await answerOnly(deps(again), false);
      await backUp(again);
      expect(stateOn(again).askOnly).toBeUndefined();
      world.net.before = noNet;
      expect(await taken(again)).toBe('unknown');
    });

    test('never asked on a device that was there first', async () => {
      await runsOn(phone);
      await backUp(phone);
      setBookmarks(laptop, 'x');
      await backUp(laptop);
      await backUp(phone);
      expect(stateOn(phone)).toMatchObject({ shared: true });
      expect(stateOn(phone).askOnly).toBeUndefined();
      expect(stateOn(laptop).askOnly).toBe(true);
    });
  });

  test('a check that answers late, after the backup moved to another main account, says nothing about that one', async () => {
    await runsOn(phone);
    setBookmarks(phone, 'x');
    await backUp(phone);
    setBookmarks(phone, 'x', 'y');
    await backUp(phone);
    await phone.use();
    let asked = false;
    let go = () => {};
    world.net.before = () => new Promise<void>((r) => ((go = r), (asked = true)));
    const late = takenElsewhere(deps(phone), pay, 60_000);
    while (!asked) await Bun.sleep(5);
    world.net.before = null;
    await updateState(phone.store, (s) => ({ ...s, owner: undefined, top: undefined, shared: undefined }));
    go();
    await late;
    expect(stateOn(phone).top).toBeUndefined();
  });

  test('two changes to what is remembered, at once: both are kept', async () => {
    await phone.use();
    await Promise.all([
      updateState(phone.store, (s) => ({ ...s, top: 5 })),
      updateState(phone.store, (s) => ({ ...s, shared: true })),
      updateState(phone.store, (s) => ({ ...s, lastSavedAt: 7 })),
    ]);
    expect(stateOn(phone)).toMatchObject({ top: 5, shared: true, lastSavedAt: 7 });
  });

  for (const here of [true, false])
    test(`both ran it before there was a backup: one pays, the other asks (${here ? 'this one' : 'the other'})`, async () => {
      await runsOn(phone, laptop);
      await backUp(phone);
      // Also before its first backup.
      expect(await taken(laptop)).toEqual({ ask: 'the phone' });
      await backUp(laptop);
      expect(await taken(laptop)).toEqual({ ask: 'the phone' });
      expect(await taken(phone)).toBe('no');
      await laptop.use();
      later();
      if (here) await runHere(deps(laptop), [{ potId: pay.potId }, pay]);
      else {
        saveSub({ ...getSub('s')!, status: 'paused' });
        setAgentStopped(pay.potId, true);
        await backUp(laptop);
      }
      expect(await taken(phone)).toBe(here ? 'yes' : 'no');
      await backUp(phone);
      expect(getSub('s')?.status).toBe(here ? 'paused' : 'active');
      expect(getAgentAccount(pay.potId)?.stopped).toBe(here);
      expect(getSub('s')?.movedTo).toEqual(here ? { name: 'the laptop' } : undefined);
      await backUp(laptop);
      if (here) expect(await taken(laptop)).toBe('no');
      expect(getSub('s')?.status).toBe(here ? 'active' : 'paused');
    });

  test('this device lost its own word while another has the pot: not paid, asked', async () => {
    await runsOn(phone, laptop);
    await backUp(phone);
    await laptop.use();
    await backUp(laptop);
    later();
    await runHere(deps(laptop), [{ potId: pay.potId }, pay]);
    expect(await taken(laptop)).toBe('no');
    laptop.ls.delete('bwallet.backup.seen');
    // Its own claim is still in the copy, so that is not another's.
    expect(await taken(laptop)).toBe('no');
    await phone.use();
    phone.ls.delete('bwallet.backup.seen');
    expect(await taken(phone)).toEqual({ ask: 'the laptop' });
    await backUp(phone);
    expect(await taken(phone)).toEqual({ ask: 'the laptop' });
  });

  test('deleted elsewhere: who runs it was never heard, so it is asked once', async () => {
    await runsOn(phone);
    await backUp(phone);
    setBookmarks(laptop, 'x');
    await backUp(laptop);
    await backUp(phone);
    await laptop.use();
    await turnOff(deps(laptop), { deleteSaved: true });
    await backUp(phone);
    expect(stateOn(phone)).toMatchObject({ on: false, deletedElsewhere: 'new' });
    expect(stateOn(laptop).deletedElsewhere).toBeFalsy();
    expect(await taken(phone)).toEqual({ ask: 'another device' });
    await runHere(deps(phone), [pay]);
    expect(await taken(phone)).toBe('no');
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

  test('the server lost its newest copies: "Start again from this device" goes on from there', async () => {
    setBookmarks(phone, 'a', 'gone');
    await backUp(phone);
    await backUp(laptop);
    setBookmarks(phone, 'a');
    await backUp(phone);
    await backUp(laptop);
    setBookmarks(laptop, 'a', 'c');
    await backUp(laptop);
    await backUp(phone);
    const all = world.server.of(pub());
    const lost = () => {
      world.server.copies.set(pub(), all.slice(-1));
      world.server.heads.set(pub(), all.at(-1)!.n);
    };
    expect(all.length).toBeGreaterThan(2);
    lost();
    expect(await code(backUp(phone))).toBe('older');
    expect(stateOn(phone).problem).toBe('older');
    expect(world.server.of(pub())).toHaveLength(1);
    later();
    expect(await startAgainHere(deps(phone))).toMatchObject({ on: true });
    // Nothing deleted, what was removed since stays removed, and the next one is an ordinary one.
    expect(world.server.of(pub()).map((c) => c.n)).toEqual([all.at(-1)!.n + 1, all.at(-1)!.n]);
    expect(bookmarks(phone).sort()).toEqual(['a', 'c']);
    expect(stateOn(phone)).toMatchObject({ problem: null, n: newest().n, top: newest().n });
    await backUp(phone);
    expect(await code(backUp(laptop))).toBe('older'); // its own word is needed too
    await laptop.use();
    await startAgainHere(deps(laptop));
    await backUp(phone);
    expect(bookmarks(laptop).sort()).toEqual(['a', 'c']);
    expect(bookmarks(phone).sort()).toEqual(['a', 'c']);
  });

  test('the server lost its newest copies and what it still has cannot be opened: an older one can be started from', async () => {
    setBookmarks(phone, 'a', 'b');
    await backUp(phone);
    const [good] = world.server.of(pub());
    world.server.copies.set(pub(), [{ ...good, n: good.n + 1, bundle: 'not json' }, good]);
    world.server.heads.set(pub(), good.n + 1);
    await updateState(phone.store, (s) => ({ ...s, top: 9, n: 9 }));
    setBookmarks(phone, 'b', 'c');
    expect(await code(backUp(phone))).toBe('older');
    await phone.use();
    expect(await code(startAgainHere(deps(phone)))).toBe('damaged');
    expect(await startFrom(deps(phone), good.n)).toMatchObject({ on: true });
    expect(newest().n).toBe(good.n + 2);
    expect(stateOn(phone)).toMatchObject({ problem: null, n: good.n + 2, top: good.n + 2 });
    setBookmarks(phone, 'b', 'c', 'd');
    await backUp(phone);
    expect(newest().n).toBe(good.n + 3);
    expect(world.server.of(pub())).toHaveLength(4);
  });

  test('"Start again" when nothing is left, when nothing is new, and never over a delete', async () => {
    setBookmarks(phone, 'a');
    await backUp(phone);
    setBookmarks(phone, 'a', 'b');
    await backUp(phone);
    const [two] = world.server.of(pub());
    // The same copy under what it has seen: accepted without writing.
    await updateState(phone.store, (s) => ({ ...s, top: 9 }));
    expect(await code(backUp(phone))).toBe('older');
    await startAgainHere(deps(phone));
    expect(newest().n).toBe(two.n);
    expect(await code(backUp(phone))).toBe('no error');
    // Everything lost.
    world.server.copies.delete(pub());
    world.server.heads.delete(pub());
    expect(await code(backUp(phone))).toBe('older');
    await startAgainHere(deps(phone));
    expect(newest().n).toBe(1);
    expect((await inside()).size).toBeGreaterThan(1);
    // Deleted on another device.
    await backUp(laptop);
    await turnOff(deps(laptop), { deleteSaved: true });
    await phone.use();
    expect(await startAgainHere(deps(phone))).toMatchObject({ on: false });
    expect(world.server.of(pub())).toEqual([]);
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

  test('…and turned on again for the account that is here: its first copy isn’t held against the old one’s number', async () => {
    for (const x of ['a', 'b', 'c']) {
      setBookmarks(phone, x);
      await backUp(phone);
    }
    const other = await phone.create('Second');
    await phone.lose(main.identityAddress);
    expect(await code(backUp(phone))).toBe('owner-missing');
    await turnOff(deps(phone), { deleteSaved: false });
    expect(await code(turnOn(deps(phone)))).toBe('no error');
    expect(world.server.of(PrivateKey.fromWif(other.identityWif).toPublicKey().toString())).toHaveLength(1);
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

describe('edits are dated when they are made', () => {
  const day = 86_400_000;
  const offline = () => {
    throw new TypeError('no network');
  };
  const both = async () => {
    phone.ls.set('bwx.displayCurrency', 'EUR');
    await backUp(phone);
    await backUp(laptop);
  };

  test('A edits offline on Monday, B on Tuesday, A comes back on Wednesday: B wins', async () => {
    await both();
    await phone.use();
    phone.ls.set('bwx.displayCurrency', 'GBP'); // Monday
    setBookmarks(phone, 'monday');
    expect((await look(deps(phone)))?.unsent).toBe(true);
    world.net.before = offline;
    expect(await code(backUp(phone))).toBe('offline');
    world.net.before = null;
    later(day);
    laptop.ls.set('bwx.displayCurrency', 'USD'); // Tuesday
    await backUp(laptop);
    later(day);
    await backUp(phone); // Wednesday
    expect(phone.ls.get('bwx.displayCurrency')).toBe('USD');
    // What only A had is not lost.
    await backUp(laptop);
    expect(bookmarks(laptop)).toEqual(['monday']);
    expect(laptop.ls.get('bwx.displayCurrency')).toBe('USD');
  });

  test('the other way round: the offline edit was the later one, and wins', async () => {
    await both();
    laptop.ls.set('bwx.displayCurrency', 'USD');
    await backUp(laptop);
    later(day);
    await phone.use();
    phone.ls.set('bwx.displayCurrency', 'GBP');
    await look(deps(phone));
    later(day);
    await backUp(phone);
    await backUp(laptop);
    expect(laptop.ls.get('bwx.displayCurrency')).toBe('GBP');
  });

  test('a delete made offline is dated too', async () => {
    setBookmarks(phone, 'a', 'b');
    await backUp(phone);
    await backUp(laptop);
    await phone.use();
    setBookmarks(phone, 'b');
    await look(deps(phone));
    later(day);
    laptop.ls.set(MARKS, JSON.stringify([{ txid: 'a', text: 'edited later' }, post('b')]));
    await backUp(laptop);
    await backUp(phone);
    expect(bookmarks(phone).sort()).toEqual(['a', 'b']);
  });

  test('a save that fails half-way is still sent the next time, and never called saved', async () => {
    await both();
    phone.ls.set('bwx.displayCurrency', 'GBP');
    world.net.before = (op) => (op === 'put' ? offline() : undefined);
    const at = stateOn(phone).lastSavedAt;
    expect(await code(backUp(phone))).toBe('offline');
    expect(stateOn(phone).lastSavedAt).toBe(at);
    world.net.before = null;
    await backUp(phone);
    expect((await inside()).get('bwx.displayCurrency||')?.v).toBe('GBP');
    expect((await look(deps(phone)))?.unsent).toBe(false);
  });
});

describe('nothing leaves before the person was told', () => {
  test('not one request, until the notice was shown', async () => {
    setBookmarks(phone, 'a');
    await phone.use();
    await updateState(phone.store, (s) => ({ ...s, noticedAt: undefined }));
    expect((await backUp(phone)).on).toBe(false);
    expect(world.net.ops).toEqual([]);
    await markNoticed(deps(phone));
    expect((await backUp(phone)).on).toBe(true);
  });

  test('a server that is not taking backups yet: nothing changes, and it tries again', async () => {
    setBookmarks(phone, 'a');
    await phone.use();
    const off = { ...deps(phone), fetch: async () => new Response('{"error":"not-available"}', { status: 503 }) };
    expect(await code(backUpNow(off))).toBe('later');
    expect(stateOn(phone)).toMatchObject({ on: true, n: null, problem: 'later' });
    await backUp(phone);
    expect((await inside()).has(`${MARKS}||a`)).toBe(true);
    expect(stateOn(phone).problem).toBeNull();
  });
});

describe('start from an older copy', () => {
  test('the newest is damaged: the one picked and this device become the newest, and every copy stays', async () => {
    setBookmarks(phone, 'a', 'b');
    await backUp(phone);
    const good = newest();
    setBookmarks(phone, 'a', 'b', 'c');
    await backUp(phone);
    const bad = { ...newest(), n: newest().n + 1, bundle: 'broken' };
    world.server.copies.set(pub(), [bad, ...world.server.of(pub())]);
    world.server.heads.set(pub(), bad.n);
    setBookmarks(phone, 'b', 'c', 'd'); // 'a' deleted, 'd' new, since the copy that is picked
    expect(await code(backUp(phone))).toBe('damaged');
    later();
    expect(await code(startFrom(deps(phone), bad.n))).toBe('unreadable');
    expect(stateOn(phone).problem).toBe('damaged');
    await startFrom(deps(phone), good.n);
    expect(world.server.of(pub()).map((c) => c.n)).toEqual([4, 3, 2, 1]);
    expect(bookmarks(phone).sort()).toEqual(['b', 'c', 'd']);
    expect(stateOn(phone).problem).toBeNull();
    // Every device goes on from there.
    await backUp(laptop);
    expect(bookmarks(laptop).sort()).toEqual(['b', 'c', 'd']);
  });

  test('a new phone with nothing on it gets what the older copy had', async () => {
    setBookmarks(phone, 'a', 'b');
    await backUp(phone);
    world.server.copies.set(pub(), [{ ...newest(), n: 2, bundle: 'broken' }, newest()]);
    world.server.heads.set(pub(), 2);
    expect(await code(backUp(laptop))).toBe('damaged');
    await startFrom(deps(laptop), 1);
    expect(bookmarks(laptop)).toEqual(['a', 'b']);
  });

  test('one from a newer version is not damaged: never written over', async () => {
    await backUp(phone);
    const good = newest();
    const bundle = JSON.stringify({ ...JSON.parse(good.bundle), n: 2, v: 2 });
    world.server.copies.set(pub(), [{ ...good, n: 2, bundle }, good]);
    world.server.heads.set(pub(), 2);
    expect(await code(startFrom(deps(phone), 1))).toBe('newer');
    expect(newest().n).toBe(2);
  });
});

describe('accounts', () => {
  test('"this one is mine too" puts an imported account in, name and all', async () => {
    await laptop.use();
    const second = await laptop.create('Mine too');
    await phone.use();
    const id = await phone.importKeys(second, 'Imported');
    phone.ls.set(`bwallet.home.layout.${id}`, '{"two":1}');
    await backUp(phone);
    expect(JSON.stringify([...(await inside()).values()])).not.toContain('two');
    later();
    await includeInBackup(deps(phone), id);
    const text = JSON.stringify([...(await inside()).values()]);
    expect(text).toContain('two');
    expect(text).toContain('Imported');
  });

  test('names and icons go across, and a name given here is not undone', async () => {
    const id = main.identityAddress;
    await phone.use();
    await phone.rename(id, 'Savings');
    await phone.store.updateNested('accounts', { [id]: { icon: 'https://x.test/a.png' } as any });
    await backUp(phone);
    await backUp(laptop);
    expect(laptop.nameOf(id)).toBe('Savings');
    expect(laptop.local.accounts[id].icon).toBe('https://x.test/a.png');
    await laptop.rename(id, 'Holiday');
    await backUp(laptop);
    await backUp(phone);
    expect(phone.nameOf(id)).toBe('Holiday');
    // A picture from the person's own photos stays on the device, and the backup's doesn't replace it.
    await phone.store.updateNested('accounts', { [id]: { icon: 'data:image/png;base64,AAAA' } as any });
    await backUp(phone);
    expect(phone.local.accounts[id].icon).toMatch(/^data:/);
    expect(JSON.stringify([...(await inside()).values()])).not.toContain('base64');
    const n = newest().n;
    await backUp(laptop);
    await backUp(phone);
    expect(newest().n).toBe(n);
  });

  test('chat pins and the signature go across; a device signed out of chat says nothing about them', async () => {
    const id = main.identityAddress;
    const prefs = 'bwallet:chat-list-prefs:ann';
    const session = JSON.stringify({ handle: '$Ann', token: 'CHATTOKEN' });
    const sig = JSON.stringify({ v: 1, svgPath: 'M1 1L2 2Z', createdAt: 5 });
    phone.ls.set(`bwallet.bchat.session:${id}`, session);
    phone.ls.set(
      prefs,
      JSON.stringify({ pinned: ['B', 'A'], muted: ['C'], archived: { D: 4 }, hidden: {}, marked: ['E'] }),
    );
    phone.ls.set(`bwallet.signature.${id}`, sig);
    await backUp(phone);
    expect(JSON.stringify([...(await inside()).values()])).not.toContain('CHATTOKEN');
    await backUp(laptop);
    expect(laptop.ls.has(prefs)).toBe(false);
    expect(laptop.ls.get(`bwallet.signature.${id}`)).toBe(sig);
    laptop.ls.set(`bwallet.bchat.session:${id}`, session);
    await backUp(laptop);
    await backUp(laptop);
    expect(JSON.parse(laptop.ls.get(prefs)!)).toEqual({
      pinned: ['B', 'A'],
      muted: ['C'],
      archived: { D: 4 },
      hidden: {},
      marked: [],
    });
    // Signed out, then in again: nothing in between was an edit.
    phone.ls.delete(`bwallet.bchat.session:${id}`);
    setBookmarks(phone, 'x');
    await backUp(phone);
    laptop.ls.set(prefs, JSON.stringify({ pinned: ['A'], muted: [], archived: {}, hidden: {}, marked: [] }));
    await backUp(laptop);
    phone.ls.set(`bwallet.bchat.session:${id}`, session);
    setBookmarks(phone, 'x', 'y');
    await backUp(phone);
    expect(JSON.parse(phone.ls.get(prefs)!)).toMatchObject({ pinned: ['A'], muted: [], marked: ['E'] });
  });

  test('old main account: its copies can go only once the new one was saved and read back', async () => {
    await backUp(phone);
    const second = await phone.create('Second');
    const pub2 = PrivateKey.fromWif(second.identityWif).toPublicKey().toString();
    await updateSync(phone.store, (s) => ({ ...s, on: true, main: { address: second.identityAddress, key: pub2 } }));
    const offered = () => deletableOlds({ accounts: phone.local.accounts }, stateOn(phone)).map((x) => x.address);
    // Saved, but it can't be read back.
    let gets = 0;
    world.net.before = (op) => {
      if (op === 'get' && ++gets === 2) throw new TypeError('no network');
    };
    await backUp(phone);
    world.net.before = null;
    expect(world.server.of(pub2).length).toBe(1);
    expect(offered()).toEqual([]);
    await deleteOldCopies(deps(phone), main.identityAddress);
    expect(world.server.of(pub()).length).toBe(1);
    await backUp(phone);
    expect(offered()).toEqual([main.identityAddress]);
    // Never by itself.
    await backUp(phone);
    expect(world.server.of(pub()).length).toBe(1);
    await deleteOldCopies(deps(phone), main.identityAddress);
    expect(world.server.of(pub())).toEqual([]);
    expect(world.server.of(pub2).length).toBe(1);
    expect(offered()).toEqual([]);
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

  test('merged by the book, lists stay lists, and a field nobody knows stays', async () => {
    const a = standIn();
    const b = standIn();
    const card = { name: 'Ann', trusted: ['*'], writesFree: ['k1', 'k2'], birthday: '02-29', later: { x: [1] } };
    a.put('ann', { ...card, blocked: ['k1'] });
    setAddressBook(a.book);
    await backUp(phone);
    later();
    b.put('ann', { ...card, name: 'Ann B', blocked: ['k2'] });
    setAddressBook(b.book);
    await backUp(laptop);
    const both = { ...card, name: 'Ann B', blocked: ['k1', 'k2'] };
    expect((await inside()).get('contact||ann')?.v).toEqual(both);
    expect(b.cards.get('ann')?.v).toEqual(both);
    setAddressBook(a.book);
    await backUp(phone);
    expect(a.cards.get('ann')?.v).toEqual(both);
    // Settled on both: nobody keeps saving.
    const n = newest().n;
    world.net.ops.length = 0;
    await backUp(phone);
    setAddressBook(b.book);
    await backUp(laptop);
    expect(world.net.ops).toEqual(['head', 'head']);
    expect(newest().n).toBe(n);
  });

  test('bringing an older copy back goes through the book too', async () => {
    const a = standIn();
    a.put('ann', { name: 'Ann', blocked: ['k1'] });
    setAddressBook(a.book);
    await backUp(phone);
    const n = newest().n;
    later();
    a.put('ann', { name: 'Ann B', blocked: ['k2'], birthday: '02-29' });
    await backUp(phone);
    later();
    await bringBack(deps(phone), n);
    expect(a.cards.get('ann')?.v).toEqual({ name: 'Ann', blocked: ['k1', 'k2'] });
    expect((await inside()).get('contact||ann')?.v).toEqual(a.cards.get('ann')?.v);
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
  const at = async () => (await look(deps(phone)))?.mark;
  const a = await at();
  phone.ls.set('bwallet.resume', 'x');
  expect(await at()).toBe(a);
  setBookmarks(phone, 'a');
  expect(await at()).not.toBe(a);
});
