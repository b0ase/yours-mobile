/* eslint-disable @typescript-eslint/no-explicit-any */
/** Who pays, end to end on two pretend devices: the person's answer, and what they are told and how often. */
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { keepGlobals, stubGlobals } from '../../testing/stubGlobals';
import type { Keys } from '../../utils/keys';
import { updateState as updateSync } from '../accountSync/state';
import { Device } from '../accountSync/testDevices';
import { getAgentAccount, setAgentStopped } from '../agents/agentAccounts';
import { _hearNotices } from '../pots/notifyPots';
import { payDue } from '../pots/payDue';
import { getSub, makePot, pauseSub, resumeSub, saveSub } from '../pots/pots';
import { choosePayer, startPot, startPots, stopPots } from '../pots/potsEngine';
import { backUpNow, markNoticed, readState, runHere, takenElsewhere, type Payment } from './engine';
import { makeWorld, ORIGIN, type World } from './testServer';

setDefaultTimeout(60_000);
afterAll(() => phone.store.clearPassKey()); // before the globals go back
keepGlobals('chrome', 'localStorage');
stubGlobals({
  window: new EventTarget(),
  document: { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined },
});

let world: World;
let phone: Device;
let laptop: Device;
let id = '';
let said: string[] = [];

const deps = (d: Device) => ({
  store: d.store,
  fetch: world.fetch,
  now: () => world.clock.t,
  enabled: true,
  origin: ORIGIN,
  device: d === phone ? 'the phone' : 'the laptop',
});
const backUp = async (d: Device) => {
  world.clock.t += 60_000;
  await d.use();
  return backUpNow(deps(d));
};
const taken = async (d: Device, subId = 'rent') => {
  await d.use();
  return takenElsewhere(deps(d), { potId: id, subId });
};
const everything = (): Payment[] => [{ potId: id }, { potId: id, subId: 'rent' }, { potId: id, subId: 'music' }];
const statuses = () => ['rent', 'music'].map((s) => getSub(s)?.status);
/** Pay what is due, asking the backup first. Nothing gets as far as the network. */
const pay = async (
  d: Device,
  takenOver = (potId: string, subId: string) => takenElsewhere(deps(d), { potId, subId }),
) => {
  const paid: string[] = [];
  await payDue(
    {
      bsvUsd: 20,
      spendingPaused: async () => false,
      takenOver,
      resolve: async () => '1abc',
      sign: async () => (paid.push('signed'), { rawTx: '00', txid: 'aa' }),
      broadcast: async () => undefined,
      confirm: async () => false,
      notify: (title) => said.push(title),
    },
    world.clock.t,
  );
  return paid;
};

beforeEach(async () => {
  world = makeWorld();
  phone = new Device('phone', world as any);
  laptop = new Device('laptop', world as any);
  await phone.use();
  const main: Keys = await phone.create('Main');
  const pot = await phone.create('Pot');
  id = pot.identityAddress;
  await laptop.use();
  await laptop.importKeys(main, 'Main');
  await laptop.importKeys(pot, 'Pot');
  // The same pot with the same two subscriptions on both.
  for (const d of [phone, laptop]) {
    await d.use();
    await markNoticed(deps(d));
    await updateSync(d.store, (s) => ({ ...s, made: { ...s.made, [id]: true } }));
    makePot(id, 'Bills');
    for (const [sub, name] of [
      ['rent', 'Rent Co'],
      ['music', 'Music Club'],
    ])
      saveSub({
        id: sub,
        potId: id,
        payee: { address: '1abc', name } as any,
        amount: { value: 5, currency: 'USD' } as any,
        period: 'month' as any,
        start: world.clock.t - 1000,
        maxCount: null,
        paidCount: 0,
        periodIndex: 0,
        nextDue: world.clock.t - 1000,
        status: 'active',
        mode: 'onOpen',
      });
  }
  said = [];
  _hearNotices((title) => said.push(title));
});
afterEach(() => {
  stopPots();
  _hearNotices(null);
});

describe('two devices both pay a pot: the person’s answer', () => {
  /** The phone saved its word first, so the laptop has to ask. */
  const askedOnLaptop = async () => {
    await backUp(phone);
    await backUp(laptop);
    expect(await pay(laptop)).toEqual([]);
    expect(['rent', 'music'].map((s) => getSub(s)?.which)).toEqual(['the phone', 'the phone']);
    startPots(deps(laptop));
    world.clock.t += 60_000;
  };

  test('this device: it pays all of the pot, the question is gone, and the other one stops', async () => {
    await askedOnLaptop();
    await choosePayer(id, true);
    expect(statuses()).toEqual(['active', 'active']);
    expect(['rent', 'music'].map((s) => getSub(s)?.which)).toEqual([undefined, undefined]);
    expect(await taken(laptop)).toBe('no');
    expect(await taken(laptop, 'music')).toBe('no');
    expect(await taken(phone)).toBe('yes');
    await backUp(phone);
    expect(statuses()).toEqual(['paused', 'paused']);
    expect(getAgentAccount(id)?.stopped).toBe(true);
  });

  test('the other one: all of the pot stops here, the question is gone, and the other one goes on', async () => {
    await askedOnLaptop();
    expect((await readState(laptop.store)).askOnly).toBe(true);
    await choosePayer(id, false);
    // They just said there is another one.
    expect((await readState(laptop.store)).askOnly).toBeUndefined();
    expect(statuses()).toEqual(['paused', 'paused']);
    expect(getAgentAccount(id)?.stopped).toBe(true);
    expect(['rent', 'music'].map((s) => getSub(s)?.which)).toEqual([undefined, undefined]);
    await backUp(laptop);
    await backUp(phone);
    expect(statuses()).toEqual(['active', 'active']);
    expect(await taken(phone)).toBe('no');
  });

  test('locked: the answer isn’t lost without a word, and the question stays', async () => {
    await askedOnLaptop();
    stopPots();
    expect(
      await choosePayer(id, true).then(
        () => 'fine',
        () => 'said',
      ),
    ).toBe('said');
    expect(getSub('rent')?.which).toBe('the phone');
  });
});

describe('taken over by another device', () => {
  const takeOver = async () => {
    await backUp(phone);
    await backUp(laptop);
    world.clock.t += 60_000;
    await runHere(deps(laptop), everything());
    said = [];
  };

  test('one notice for the whole pot, once, however often it looks after that', async () => {
    await takeOver();
    for (let i = 0; i < 3; i++) {
      await backUp(phone);
      await pay(phone);
      await backUp(laptop);
    }
    expect(said).toEqual(['Payments to 2 payees moved']);
  });

  test('heard of while a payment is being checked: told it moved, not also asked who pays', async () => {
    await takeOver();
    await phone.use();
    const paid = await pay(phone, async (potId, subId) => {
      await backUp(phone);
      return takenElsewhere(deps(phone), { potId, subId });
    });
    expect(paid).toEqual([]);
    expect(said).toEqual(['Payments to 2 payees moved']);
    expect(getSub('rent')).toMatchObject({ status: 'paused', movedTo: { name: 'the laptop' } });
    expect(getSub('rent')?.which).toBeUndefined();
  });

  test('taken back: the subscriptions and the pot’s own switch, and it can be taken over and told again', async () => {
    await takeOver();
    await backUp(phone);
    resumeSub('rent');
    resumeSub('music');
    // Its pot is still stopped: nothing is paid yet, which the card says (SubscriptionCard.tsx).
    expect(getAgentAccount(id)?.stopped).toBe(true);
    let asked: Payment[] = [];
    startPot(id, async (payments, go) => {
      asked = payments;
      go();
    });
    expect(asked).toEqual(everything());
    expect(getAgentAccount(id)?.stopped).toBe(false);
    await backUp(phone);
    expect(await taken(phone)).toBe('no');
    await backUp(laptop);
    expect(statuses()).toEqual(['paused', 'paused']);
    expect(said).toEqual(['Payments to 2 payees moved', 'Payments to 2 payees moved']);
  });

  test('already stopped here by the person: nothing moved, nothing said', async () => {
    await backUp(phone);
    await backUp(laptop);
    await phone.use();
    pauseSub('rent');
    pauseSub('music');
    setAgentStopped(id, true);
    await backUp(phone);
    said = [];
    await laptop.use();
    world.clock.t += 60_000;
    await runHere(deps(laptop), everything());
    await backUp(phone);
    expect(said).toEqual([]);
  });
});
