/* eslint-disable @typescript-eslint/no-explicit-any */
/** Two devices, one server: the real storage, key, sync and server code (testDevices.ts). */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { keepGlobals } from '../../testing/stubGlobals';
import { getKeys, type Keys } from '../../utils/keys';
import {
  checkAgentSpend,
  getAgentAccount,
  markAgentAccount,
  markCapAwaitsPrice,
  setAgentDailyCap,
  setAgentLabels,
  setAgentStopped,
  unmarkAgentAccount,
} from '../agents/agentAccounts';
import { getPot, listSubs, makePot, saveSub } from '../pots/pots';
import { addSyncedAccount } from './accounts';
import { emptyBundle, packKeys, type Bundle } from './bundle';
import {
  accountsInCopy,
  AUTO_EVERY_MS,
  autoSync,
  bringBack,
  deleteSavedCopyIfAny,
  includeAccount,
  isIncluded,
  syncNow,
  takeOut,
  turnOff,
  turnOn,
} from './engine';
import { SyncError } from './protocol';
import { openBundle, sealBundle } from './seal';
import { noteAccountMade } from './state';
import { allStay, beforeOn, errorText, notOutText, OLDER_DEVICE_NOTE, problemText, takeOutText } from './status';
import { Device, makeWorld, type World } from './testDevices';

setDefaultTimeout(60_000);
// The unlock key is cached for the whole test process: don't leave a test one behind. (Before the globals go back.)
afterAll(() => phone.store.clearPassKey());
keepGlobals('chrome', 'localStorage');

let world: World;
let phone: Device;
let laptop: Device;
let main: Keys;

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof SyncError ? e.code : `not a SyncError: ${String(e)}`;
  }
  return 'no error';
};
const mainKey = () => PrivateKey.fromWif(main.identityWif);
const pub = () => mainKey().toPublicKey().toString();
const saved = async (): Promise<Bundle> => {
  const row = world.table.rows.get(pub())!;
  return openBundle(row.bundle!, mainKey(), row.version);
};
/** Replace the saved copy as another (possibly faulty) device holding the main key would. */
const plant = async (bundle: Bundle) => {
  const n = (world.table.rows.get(pub())?.version ?? 0) + 1;
  world.table.rows.set(pub(), { version: n, bundle: await sealBundle(bundle, mainKey(), n) });
};
const entryOf = (k: Keys, name: string, over: Partial<Bundle['accounts'][string]['meta']> = {}) => ({
  ...packKeys(k.identityAddress, k)!,
  order: 1,
  meta: { name, icon: '', agent: null, pot: null, ...over },
});

/** Phone and laptop, both with the same main account and nothing else. */
beforeEach(async () => {
  world = makeWorld();
  phone = await new Device('phone', world).use();
  main = await phone.create('Main');
  laptop = await new Device('laptop', world).use();
  await laptop.importKeys(main, 'Main');
  await phone.use();
});

const addMade = async (d: Device, name: string) => {
  const k = await d.create(name);
  await noteAccountMade(d.store, k.identityAddress);
  return k;
};

describe('accounts appear on the other device', () => {
  test("an agent account made on the phone arrives on the laptop, under the laptop's own unlock key", async () => {
    const agent = await phone.create('Account 2');
    markAgentAccount(agent.identityAddress, ['trading']);
    setAgentDailyCap(agent.identityAddress, 7);
    await turnOn(phone.deps, main.identityAddress);

    await laptop.use();
    const before = { selected: laptop.local.selectedAccount, salt: laptop.local.salt, key: laptop.session.passKey };
    const mainBlob = laptop.local.accounts[main.identityAddress].encryptedKeys;
    const r = await turnOn(laptop.deps, main.identityAddress);

    expect(r).toEqual({ on: true, added: 1 });
    expect(laptop.nameOf(agent.identityAddress)).toBe('Account 2');
    expect(await laptop.stored(agent.identityAddress)).toEqual(agent);
    expect(laptop.local.accounts[agent.identityAddress].encryptedKeys).not.toBe(
      phone.local.accounts[agent.identityAddress].encryptedKeys,
    );
    // Nothing else moved: selected account, salt, unlock key, the main account's keys.
    expect({ selected: laptop.local.selectedAccount, salt: laptop.local.salt, key: laptop.session.passKey }).toEqual(
      before,
    );
    expect(laptop.local.accounts[main.identityAddress].encryptedKeys).toBe(mainBlob);
    // The password still opens everything.
    expect(await laptop.store.verifyPassword(laptop.password)).toBe(true);
    expect(getAgentAccount(agent.identityAddress)).toMatchObject({ labels: ['trading'], dailyCapUsd: 7 });
  });

  test('both ways: each device gets what the other made, names included', async () => {
    const a = await addMade(phone, 'From phone');
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    const b = await addMade(laptop, 'From laptop');
    await turnOn(laptop.deps, main.identityAddress);
    await phone.use();
    await syncNow(phone.deps);
    const all = [main.identityAddress, a.identityAddress, b.identityAddress].sort();
    expect(phone.ids.sort()).toEqual(all);
    expect(laptop.ids.sort()).toEqual(all);
    // A rename on one device reaches the other, and only that.
    await phone.rename(b.identityAddress, 'Renamed');
    await syncNow(phone.deps);
    await laptop.use();
    await laptop.rename(a.identityAddress, 'Also renamed');
    await syncNow(laptop.deps);
    expect(laptop.nameOf(b.identityAddress)).toBe('Renamed');
    await phone.use();
    await syncNow(phone.deps);
    expect(phone.nameOf(a.identityAddress)).toBe('Also renamed');
  });

  test('two accounts with one name are told apart', async () => {
    await addMade(phone, 'Account 2');
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await addMade(laptop, 'Account 2');
    await turnOn(laptop.deps, main.identityAddress);
    expect(
      Object.values(laptop.local.accounts)
        .map((a: any) => a.name)
        .sort(),
    ).toEqual(['Account 2', 'Account 2 (2)', 'Main']);
  });

  test('two devices saving at once: the loser reads again, merges and nothing is lost', async () => {
    await turnOn(phone.deps, main.identityAddress);
    const mine = await addMade(phone, 'Mine');
    const theirs = getKeys();
    let raced = false;
    world.net.before = async (op) => {
      if (op !== 'put' || raced) return;
      raced = true;
      await plant({ v: 1, accounts: { [theirs.identityAddress]: entryOf(theirs, 'Theirs') } });
    };
    await syncNow(phone.deps);
    expect(Object.keys((await saved()).accounts).sort()).toEqual([mine.identityAddress, theirs.identityAddress].sort());
    expect(phone.ids).toContain(theirs.identityAddress);
  });
});

describe('whose accounts are sent', () => {
  test('an imported account stays here until the user includes it', async () => {
    const friend = await phone.importKeys(getKeys(), "Someone's");
    await turnOn(phone.deps, main.identityAddress);
    expect((await saved()).accounts).toEqual({});
    expect(isIncluded(phone.state, friend)).toBe(false);
    await includeAccount(phone.deps, friend);
    expect(Object.keys((await saved()).accounts)).toEqual([friend]);
  });

  test('accounts made here, agents and pots can be left out, and stay out until they are included', async () => {
    const mine = await addMade(phone, 'Mine');
    const theirs = await addMade(phone, 'Theirs');
    const bot = await phone.create('Their bot');
    markAgentAccount(bot.identityAddress);
    const out = [theirs.identityAddress, bot.identityAddress];
    await turnOn(phone.deps, main.identityAddress, [], out);
    const inCopy = async () => Object.keys((await saved()).accounts).sort();
    expect(await inCopy()).toEqual([mine.identityAddress]);
    // Not by a later sync, by itself, or after turning it off and on again.
    await syncNow(phone.deps);
    await turnOff(phone.deps, { deleteSaved: false });
    await turnOn(phone.deps, main.identityAddress);
    expect(out.map((id) => isIncluded(phone.state, id))).toEqual([false, false]);
    expect(await inCopy()).toEqual([mine.identityAddress]);
    await includeAccount(phone.deps, theirs.identityAddress);
    expect(await inCopy()).toEqual([mine.identityAddress, theirs.identityAddress].sort());
  });

  test('one already in the copy can be taken out, and no device sends it back until it is included again', async () => {
    const mine = await addMade(phone, 'Mine');
    const theirs = await addMade(phone, 'Theirs');
    const id = theirs.identityAddress;
    const inCopy = async () => Object.keys((await saved()).accounts).sort();
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    expect(laptop.ids).toContain(id);

    await phone.use();
    const blob = phone.local.accounts[id].encryptedKeys;
    await takeOut(phone.deps, id);
    expect(await inCopy()).toEqual([mine.identityAddress]);
    expect(JSON.stringify(await saved())).not.toContain(theirs.mnemonic);
    // The account itself isn't touched, here or on the other device.
    expect(phone.local.accounts[id].encryptedKeys).toBe(blob);
    await laptop.use();
    await syncNow(laptop.deps);
    expect(laptop.ids).toContain(id);
    expect(await laptop.stored(id)).toEqual(theirs);
    expect(isIncluded(laptop.state, id)).toBe(false);
    await syncNow(laptop.deps);
    await phone.use();
    await syncNow(phone.deps);
    expect(await inCopy()).toEqual([mine.identityAddress]);
    // A new device doesn't get it.
    const tablet = await new Device('tablet', world).use();
    await tablet.importKeys(main, 'Main');
    await turnOn(tablet.deps, main.identityAddress);
    expect(tablet.ids).not.toContain(id);

    // Included again on the laptop: in the copy, and in step everywhere.
    await laptop.use();
    await includeAccount(laptop.deps, id);
    expect(await inCopy()).toEqual([mine.identityAddress, id].sort());
    expect((await saved()).out).toBeUndefined();
    await phone.use();
    await syncNow(phone.deps);
    expect(isIncluded(phone.state, id)).toBe(true);
    await phone.rename(id, 'New name');
    await syncNow(phone.deps);
    expect((await saved()).accounts[id].meta.name).toBe('New name');
  });

  test('taking one out while offline, or while another device saves: done by the next save that gets through', async () => {
    const id = (await addMade(phone, 'A')).identityAddress;
    await turnOn(phone.deps, main.identityAddress);
    world.net.before = () => Promise.reject(new Error('no network'));
    expect(await code(takeOut(phone.deps, id))).toBe('offline');
    expect(phone.state.takeOut).toEqual({ [id]: true });
    const other = getKeys();
    let raced = false;
    world.net.before = async (op) => {
      if (op !== 'put' || raced) return;
      raced = true;
      const now = await saved();
      await plant({ v: 1, accounts: { ...now.accounts, [other.identityAddress]: entryOf(other, 'Other') } });
    };
    await syncNow(phone.deps);
    expect(Object.keys((await saved()).accounts)).toEqual([other.identityAddress]);
    expect(phone.state.takeOut).toEqual({});
    expect(phone.ids).toContain(id);
  });

  test('turned on over a copy that is there already: what is in it is asked about, and the unticked really go', async () => {
    const mine = await addMade(phone, 'Mine');
    const theirs = await addMade(phone, 'Theirs');
    await turnOn(phone.deps, main.identityAddress);
    await turnOff(phone.deps, { deleteSaved: false });
    const calls = world.net.ops.length;
    const inIt = await accountsInCopy(phone.deps, main.identityAddress);
    expect(inIt).toEqual([
      { id: mine.identityAddress, name: 'Mine' },
      { id: theirs.identityAddress, name: 'Theirs' },
    ]);
    expect(world.net.ops.slice(calls)).toEqual(['get']);

    await turnOn(phone.deps, main.identityAddress, [], [theirs.identityAddress]);
    expect(Object.keys((await saved()).accounts)).toEqual([mine.identityAddress]);
    expect(phone.state.takeOut).toEqual({});
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    expect(laptop.ids.sort()).toEqual([main.identityAddress, mine.identityAddress].sort());

    // One only another device has: unticked on the laptop, it never comes here and leaves the copy.
    const other = await addMade(laptop, 'Other');
    await syncNow(laptop.deps);
    await phone.use();
    await turnOff(phone.deps, { deleteSaved: false });
    expect((await accountsInCopy(phone.deps, main.identityAddress)).map((a) => a.name)).toContain('Other');
    await turnOn(phone.deps, main.identityAddress, [], [other.identityAddress]);
    expect(phone.ids).not.toContain(other.identityAddress);
    expect(Object.keys((await saved()).accounts)).not.toContain(other.identityAddress);
  });

  test('one that couldn’t be taken out is not called left out: it says so until the save gets through', async () => {
    const id = (await addMade(phone, 'A')).identityAddress;
    await turnOn(phone.deps, main.identityAddress);
    await turnOff(phone.deps, { deleteSaved: false });
    world.net.before = (op) => (op === 'put' ? Promise.reject(new Error('no network')) : undefined);
    expect(await code(turnOn(phone.deps, main.identityAddress, [], [id]))).toBe('offline');
    expect(phone.state.takeOut).toEqual({ [id]: true });
    expect(notOutText(1)).toContain('still in your saved copy');
    world.net.before = null;
    await syncNow(phone.deps);
    expect(phone.state.takeOut).toEqual({});
    expect((await saved()).accounts).toEqual({});
    const src = await Bun.file(new URL('./AccountSync.tsx', import.meta.url)).text();
    expect(src).toContain('notOutText(notOutYet.length)');
    expect(src).toContain("if (state.takeOut?.[id]) return 'Still in the copy'");
    expect(src).toContain('void act(askOrStart)');
  });

  test('what the copy holds stays unless it is unticked there: two taps on the main button take nothing out', async () => {
    const inIt = [{ id: 'here-but-left-out' }, { id: 'elsewhere' }];
    expect(allStay(inIt)).toEqual(['here-but-left-out', 'elsewhere']);
    const src = await Bun.file(new URL('./AccountSync.tsx', import.meta.url)).text();
    expect(src).toContain('setFound({ accounts: inIt, keep: allStay(inIt) })');
    expect(src).toContain('{OLDER_DEVICE_NOTE}');
    expect(takeOutText('x')).toContain(OLDER_DEVICE_NOTE);
  });
  test('turning it on offline says it is not on and needs a connection', () => {
    const said = errorText(beforeOn(new SyncError('offline')));
    expect(said).toContain("isn't on yet. Turning it on needs a connection");
    expect(errorText(beforeOn(new SyncError('usb')))).toBe(problemText('usb'));
  });

  test('the main account is never taken out, and the screen asks first', async () => {
    await turnOn(phone.deps, main.identityAddress);
    await takeOut(phone.deps, main.identityAddress);
    expect(phone.state.leftOut).toEqual({});
    const src = await Bun.file(new URL('./AccountSync.tsx', import.meta.url)).text();
    expect(src.indexOf('takeOutText(r.name)')).toBeGreaterThan(0);
    expect(src.indexOf('takeOutText(r.name)')).toBeLessThan(src.indexOf('await takeOut('));
  });

  test('the screen lets every account be unticked', async () => {
    const src = await Bun.file(new URL('./AccountSync.tsx', import.meta.url)).text();
    const off = src.slice(src.indexOf('const offView'), src.indexOf('const synced'));
    expect(off).toContain('others.map((r) => (');
    expect(src).toContain('.filter((id) => !keep(id))');
    expect(off).not.toContain('undefined');
  });

  test("the main account's own keys and the device's secrets are never in the copy", async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    const text = JSON.stringify(await saved());
    expect(text).toContain(a.mnemonic);
    for (const secret of [
      main.mnemonic,
      main.identityWif,
      main.walletWif,
      phone.password,
      phone.session.passKey,
      phone.local.salt,
      phone.local.accounts[a.identityAddress].encryptedKeys,
    ])
      expect(text).not.toContain(secret);
    // And the server holds only the sealed text.
    const row = world.table.rows.get(pub())!.bundle!;
    for (const plain of [a.mnemonic, a.mnemonic.split(' ')[0] + ' ', a.identityWif, a.identityAddress, '"A"'])
      expect(row).not.toContain(plain);
  });

  test('an agent account can never be the main account', async () => {
    const agent = await phone.create('Agent');
    markAgentAccount(agent.identityAddress);
    expect(await code(turnOn(phone.deps, agent.identityAddress))).toBe('main-missing');
    expect(world.net.calls).toBe(0);
  });

  test('a different main account starts afresh: accounts picked for the last one are asked about again', async () => {
    const other = await phone.importKeys(getKeys(), 'Other');
    const picked = await phone.importKeys(getKeys(), 'Picked');
    await turnOn(phone.deps, main.identityAddress, [picked]);
    await turnOff(phone.deps, { deleteSaved: true });
    await turnOn(phone.deps, other);
    expect(isIncluded(phone.state, picked)).toBe(false);
  });
});

describe('nothing acts on two devices at once', () => {
  test('an agent arrives stopped, and that does not stop the device it came from', async () => {
    const agent = await phone.create('Agent');
    const id = agent.identityAddress;
    markAgentAccount(id);
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    expect(getAgentAccount(id)?.stopped).toBe(true);
    expect(checkAgentSpend(id, 0.01).ok).toBe(false);
    await syncNow(laptop.deps);
    await phone.use();
    await syncNow(phone.deps);
    expect(getAgentAccount(id)?.stopped).toBe(false);
    expect(checkAgentSpend(id, 0.01).ok).toBe(true);
  });

  test('Stop spreads to every device; Resume only counts where it was tapped', async () => {
    const id = (await phone.create('Agent')).identityAddress;
    markAgentAccount(id);
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    setAgentStopped(id, false); // resumed by hand on the laptop
    await syncNow(laptop.deps);
    expect(getAgentAccount(id)?.stopped).toBe(false);

    await phone.use();
    setAgentStopped(id, true);
    await syncNow(phone.deps);
    await laptop.use();
    await syncNow(laptop.deps);
    expect(getAgentAccount(id)?.stopped).toBe(true);

    await phone.use();
    setAgentStopped(id, false);
    await syncNow(phone.deps);
    await laptop.use();
    await syncNow(laptop.deps);
    expect(getAgentAccount(id)?.stopped).toBe(true); // still: resume it here by hand
    await phone.use();
    await syncNow(phone.deps);
    expect(getAgentAccount(id)?.stopped).toBe(false); // and the laptop's stop didn't come back
  });

  test('a pot arrives stopped and without its subscriptions, so no payment can be made twice', async () => {
    const id = (await phone.create('Rent pot')).identityAddress;
    makePot(id, 'Rent', '🏠');
    saveSub({
      id: 'sub-1',
      potId: id,
      payee: { name: 'Landlord', address: main.walletAddress },
      amount: { value: 5, currency: 'USD' },
      period: 'month',
      start: 0,
      maxCount: null,
      paidCount: 0,
      periodIndex: 0,
      nextDue: 0,
      status: 'active',
      mode: 'onOpen',
    });
    await turnOn(phone.deps, main.identityAddress);
    expect(JSON.stringify(await saved())).not.toContain('Landlord');
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    expect(getPot(id)).toMatchObject({ name: 'Rent', emoji: '🏠', unit: 'BSV' });
    expect(getAgentAccount(id)).toMatchObject({ kind: 'pot', stopped: true });
    expect(listSubs()).toEqual([]);
    await phone.use();
    await syncNow(phone.deps);
    expect(listSubs(id)).toHaveLength(1);
    expect(getAgentAccount(id)?.stopped).toBe(false);
  });

  test('labels and cap follow; taking agent access away follows; lost agent records come back stopped', async () => {
    const id = (await phone.create('Agent')).identityAddress;
    markAgentAccount(id);
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    setAgentLabels(id, ['new']);
    setAgentDailyCap(id, 3);
    await syncNow(laptop.deps);
    await phone.use();
    await syncNow(phone.deps);
    expect(getAgentAccount(id)).toMatchObject({ labels: ['new'], dailyCapUsd: 3 });

    // The laptop's agent records vanish (a phone can clear them). The phone's must not.
    laptop.ls.clear();
    await laptop.use();
    await syncNow(laptop.deps);
    expect(getAgentAccount(id)).toMatchObject({ labels: ['new'], dailyCapUsd: 3, stopped: true });
    await phone.use();
    await syncNow(phone.deps);
    expect(getAgentAccount(id)?.stopped).toBe(false);

    unmarkAgentAccount(id);
    await syncNow(phone.deps);
    await laptop.use();
    await syncNow(laptop.deps);
    expect(getAgentAccount(id)).toBeNull();
    expect(laptop.ids).toContain(id);
  });
});

describe('accounts already here, and bad entries', () => {
  test('an account the device already has is never overwritten, whatever the copy says', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    const blob = phone.local.accounts[a.identityAddress].encryptedKeys;
    // The same account with other keys behind it.
    const e = entryOf(a, 'A');
    const other = getKeys();
    await plant({
      v: 1,
      accounts: {
        [a.identityAddress]: {
          ...e,
          keys: { walletWif: other.walletWif, ordWif: other.ordWif, identityWif: a.identityWif },
          addresses: { ...e.addresses, wallet: other.walletAddress, ord: other.ordAddress },
        },
      },
    });
    await syncNow(phone.deps);
    expect(phone.local.accounts[a.identityAddress].encryptedKeys).toBe(blob);
    expect(await phone.stored(a.identityAddress)).toEqual(a);
  });

  test("keys that don't give the account they claim are refused; the rest still arrive", async () => {
    const good = getKeys();
    const bad = getKeys();
    const claimed = getKeys();
    await plant({
      v: 1,
      accounts: {
        [claimed.identityAddress]: {
          ...entryOf(bad, 'Bad'),
          addresses: {
            identity: claimed.identityAddress,
            wallet: claimed.walletAddress,
            ord: claimed.ordAddress,
          },
        },
        [good.identityAddress]: entryOf(good, 'Good'),
      },
    });
    await turnOn(phone.deps, main.identityAddress);
    expect(phone.ids).toContain(good.identityAddress);
    expect(phone.ids).not.toContain(claimed.identityAddress);
    expect(phone.ids).not.toContain(bad.identityAddress);
    expect(phone.state.skipped).toEqual([claimed.identityAddress]);
    // Still in the copy: this device doesn't delete what it can't read.
    expect(Object.keys((await saved()).accounts)).toContain(claimed.identityAddress);
  });

  test("the main account's auto-lock choice carries to an arrival; a WIF account arrives as one", async () => {
    await phone.store.updateNested('accounts', {
      [main.identityAddress]: { settings: { lockTimeout: 5, lockTimeoutChosen: true } } as any,
    });
    const k = getKeys();
    await plant({
      v: 1,
      accounts: {
        [k.identityAddress]: {
          ...entryOf(k, 'Wif'),
          keys: { walletWif: k.walletWif, ordWif: k.ordWif, identityWif: k.identityWif },
        },
      },
    });
    await turnOn(phone.deps, main.identityAddress);
    expect(phone.local.accounts[k.identityAddress].settings).toMatchObject({ lockTimeout: 5, lockTimeoutChosen: true });
    const stored = await phone.stored(k.identityAddress);
    expect(stored.identityWif).toBe(k.identityWif);
    expect(stored.mnemonic).toBeUndefined();
  });
});

describe('removing accounts', () => {
  test('removed here: stays removed here, stays in the copy and on the other device, and can be brought back', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    await laptop.remove(a.identityAddress);
    await syncNow(laptop.deps);
    await syncNow(laptop.deps);
    expect(laptop.ids).not.toContain(a.identityAddress);
    expect(laptop.state.removed[a.identityAddress]?.name).toBe('A');
    expect(Object.keys((await saved()).accounts)).toEqual([a.identityAddress]);
    await phone.use();
    await syncNow(phone.deps);
    expect(phone.ids).toContain(a.identityAddress);

    await laptop.use();
    expect((await bringBack(laptop.deps, a.identityAddress)).added).toBe(1);
    expect(laptop.ids).toContain(a.identityAddress);
    expect(laptop.state.removed).toEqual({});
  });

  test('removed before the reply to its first save came back: still not put back', async () => {
    await turnOn(phone.deps, main.identityAddress);
    const a = await addMade(phone, 'A');
    const real = world.fetch;
    const lossy = async (url: string, init: RequestInit) => {
      const r = await real(url, init);
      if (JSON.parse(String(init.body)).op === 'put') throw new Error('connection lost');
      return r;
    };
    expect(await code(syncNow({ ...phone.deps, fetch: lossy }))).toBe('offline');
    await phone.remove(a.identityAddress);
    await syncNow(phone.deps);
    expect(phone.ids).toEqual([main.identityAddress]);
  });
});

describe('accounts a device lost', () => {
  test('one that goes missing without Delete account comes back by itself, agent accounts stopped', async () => {
    const a = await addMade(phone, 'A');
    const g = await addMade(phone, 'G');
    markAgentAccount(g.identityAddress);
    await turnOn(phone.deps, main.identityAddress);
    const words = (await phone.stored(a.identityAddress)).mnemonic;
    await phone.lose(a.identityAddress);
    await phone.lose(g.identityAddress);
    expect((await syncNow(phone.deps)).added).toBe(2);
    expect(phone.ids).toEqual(expect.arrayContaining([a.identityAddress, g.identityAddress]));
    expect((await phone.stored(a.identityAddress)).mnemonic).toBe(words);
    expect(phone.state.removed).toEqual({});
    expect(Object.keys((await saved()).accounts).length).toBe(2);
  });

  test('a lost agent account that left a running record behind comes back stopped, with the lower cap', async () => {
    const g = await addMade(phone, 'G');
    const id = g.identityAddress;
    markAgentAccount(id);
    setAgentDailyCap(id, 50);
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    setAgentDailyCap(id, 5);
    await syncNow(laptop.deps);
    await phone.use();
    expect(getAgentAccount(id)).toMatchObject({ stopped: false, dailyCapUsd: 50 });
    await phone.lose(id);
    await syncNow(phone.deps);
    expect(phone.ids).toContain(id);
    expect(getAgentAccount(id)).toMatchObject({ stopped: true, dailyCapUsd: 5 });
  });

  test('removed while a sync is under way: the sync can’t undo it', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    let removing: Promise<void> | undefined;
    const slow = async (url: string, init: RequestInit) => {
      removing ??= phone.remove(a.identityAddress);
      return world.fetch(url, init);
    };
    await syncNow({ ...phone.deps, fetch: slow }).catch(() => undefined); // cut short
    await removing;
    await syncNow(phone.deps);
    await syncNow(phone.deps);
    expect(phone.ids).toEqual([main.identityAddress]);
    expect(phone.state.removed[a.identityAddress]?.name).toBe('A');
  });

  test('a server that never answers doesn’t hold a removal up', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    const never = () => (asked(), new Promise<Response>(() => {}));
    const sync = syncNow({ ...phone.deps, fetch: never }).catch(() => undefined);
    await waiting;
    await phone.remove(a.identityAddress);
    await sync;
    expect(phone.ids).toEqual([main.identityAddress]);
    await syncNow(phone.deps);
    expect(phone.ids).toEqual([main.identityAddress]);
    expect(phone.state.removed[a.identityAddress]?.name).toBe('A');
  });

  test('a lost pot still waiting for a price to size its cap comes back still waiting', async () => {
    const g = await addMade(phone, 'G');
    const id = g.identityAddress;
    markAgentAccount(id);
    setAgentDailyCap(id, null);
    markCapAwaitsPrice(id);
    await turnOn(phone.deps, main.identityAddress);
    await phone.lose(id);
    await syncNow(phone.deps);
    expect(phone.ids).toContain(id);
    expect(getAgentAccount(id)).toMatchObject({ stopped: true, dailyCapUsd: null, capAwaitsPrice: true });
  });

  test('another main account: agents from the first one’s copy are not sent, and the first copy can still be deleted', async () => {
    const g = await addMade(phone, 'G');
    markAgentAccount(g.identityAddress);
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    expect(isIncluded(laptop.state, g.identityAddress)).toBe(true);
    const other = await laptop.create('Other person');
    await turnOff(laptop.deps, { deleteSaved: false });
    await turnOn(laptop.deps, other.identityAddress);
    expect(laptop.state.known[g.identityAddress]).toBeUndefined();
    expect(isIncluded(laptop.state, g.identityAddress)).toBe(false);
    expect(laptop.state.left).toEqual([main.identityAddress]);
    const copies = [...world.table.rows.values()].filter((r) => r.bundle).length;
    expect(copies).toBe(2);
    expect(await deleteSavedCopyIfAny(laptop.deps, main.identityAddress)).toBe(true);
    expect([...world.table.rows.values()].filter((r) => r.bundle).length).toBe(1);
    expect(laptop.state).toMatchObject({ on: true, left: [] }); // the other main account's copy is untouched
    // Back to the first main account: its agents are its own again.
    await turnOn(laptop.deps, main.identityAddress);
    expect(isIncluded(laptop.state, g.identityAddress)).toBe(true);
    expect(laptop.state.left).toEqual([other.identityAddress]);
    // Turning off deletes this main account's copy only; the USB key step deletes them all.
    await turnOff(laptop.deps, { deleteSaved: true });
    expect([...world.table.rows.values()].filter((r) => r.bundle).length).toBe(1);
    expect(await deleteSavedCopyIfAny(laptop.deps)).toBe(true);
    expect(laptop.state.left).toEqual([]);
    expect([...world.table.rows.values()].filter((r) => r.bundle).length).toBe(0);
  });

  test('an imported account the first copy marked as an agent is asked about again under another main account', async () => {
    const x = await phone.create('X');
    await turnOn(phone.deps, main.identityAddress, [x.identityAddress]);
    markAgentAccount(x.identityAddress);
    await syncNow(phone.deps);
    await laptop.use();
    await laptop.importKeys(x, 'X');
    unmarkAgentAccount(x.identityAddress); // agent records are per device; the test's two devices keep their own
    await turnOn(laptop.deps, main.identityAddress);
    expect(getAgentAccount(x.identityAddress)).toBeTruthy();
    const other = await laptop.create('Other person');
    await turnOn(laptop.deps, other.identityAddress);
    expect(isIncluded(laptop.state, x.identityAddress)).toBe(false);
  });

  test('a copy whose main account is gone from this device stops the USB key step before anything is deleted', async () => {
    await turnOn(phone.deps, main.identityAddress);
    const other = await addMade(phone, 'Other');
    await turnOn(phone.deps, other.identityAddress);
    await phone.lose(main.identityAddress);
    expect(await code(deleteSavedCopyIfAny(phone.deps))).toBe('old-copy');
    expect(phone.state).toMatchObject({ on: true, left: [main.identityAddress] });
    expect([...world.table.rows.values()].filter((r) => r.bundle).length).toBe(2);
    await phone.importKeys(main, 'Main');
    expect(await deleteSavedCopyIfAny(phone.deps)).toBe(true);
    expect([...world.table.rows.values()].filter((r) => r.bundle).length).toBe(0);
  });

  test('every deliberate removal in the app goes through removeAccountHere', () => {
    const { stdout } = Bun.spawnSync(['grep', '-rlE', 'removeNested\\(', 'src', '--include=*.ts', '--include=*.tsx']);
    const files = stdout.toString().trim().split('\n').sort();
    expect(files).toEqual(['src/mobile/accountSync/engine.ts', 'src/mobile/accountSync/testDevices.ts']);
  });

  test('removed on purpose while syncing is off: still away when it is turned on again', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    await turnOff(phone.deps, { deleteSaved: false });
    await phone.remove(a.identityAddress);
    await turnOn(phone.deps, main.identityAddress);
    expect(phone.ids).toEqual([main.identityAddress]);
    expect(phone.state.removed[a.identityAddress]?.name).toBe('A');
  });
});

describe('an account taken off the device takes its permissions with it', () => {
  const PAIRS = 'bwallet.pair.sessions';
  const running = async () => {
    const k = await phone.create('G');
    const id = k.identityAddress;
    makePot(id, 'Rent');
    saveSub(newSub(id));
    localStorage.setItem(`bwallet.strategy.${id}`, '{"mode":"live"}');
    localStorage.setItem(
      PAIRS,
      JSON.stringify([
        { c: 'A'.repeat(22), origin: 'https://a.example', account: id },
        { c: 'B'.repeat(22), origin: 'https://b.example', account: main.identityAddress },
      ]),
    );
    expect(checkAgentSpend(id, 1).ok).toBe(true);
    // The app switches to another account before it removes one.
    await phone.store.update({ selectedAccount: main.identityAddress });
    return k;
  };
  const newSub = (potId: string) =>
    ({
      id: 'sub-1',
      potId,
      payee: { name: 'Shop', address: '1Shop' },
      amount: { value: 5, currency: 'USD' },
      period: 'month',
      start: 1,
      maxCount: null,
      paidCount: 0,
      periodIndex: 0,
      nextDue: 1,
      status: 'active',
      mode: 'onOpen',
    }) as never;

  test('removed, then added again from its keys: an ordinary account', async () => {
    const k = await running();
    const id = k.identityAddress;
    await phone.remove(id);
    const left = [...phone.ls.keys()].filter((key) => key.includes(id));
    expect(left).toEqual([]);
    expect(JSON.parse(localStorage.getItem(PAIRS)!).map((s: any) => s.origin)).toEqual(['https://b.example']);
    expect(JSON.parse(localStorage.getItem('bwallet.pair.revokeQueue')!)).toHaveLength(1);
    await phone.importKeys(k, 'G');
    expect(getAgentAccount(id)).toBeNull();
    expect(getPot(id)).toBeNull();
    expect(listSubs(id)).toEqual([]);
    expect(checkAgentSpend(id, 1).ok).toBe(false);
  });

  test('records left by an older version: dropped when the user had removed it, stopped when it was lost', async () => {
    const k = await running();
    const id = k.identityAddress;
    const kept = [...phone.ls];
    await phone.remove(id);
    for (const [key, v] of kept) phone.ls.set(key, v);
    await phone.importKeys(k, 'G');
    expect(getAgentAccount(id)).toBeNull();
    expect(listSubs(id)).toEqual([]);

    const k2 = await running();
    await phone.lose(k2.identityAddress);
    await phone.importKeys(k2, 'G');
    expect(getAgentAccount(k2.identityAddress)?.stopped).toBe(true);
    expect(checkAgentSpend(k2.identityAddress, 1).ok).toBe(false);
  });
});

describe('when it must not run', () => {
  /** Nothing the wallet needs may change: accounts, salt, selection, unlock key. */
  const snapshot = (d: Device) =>
    JSON.stringify([d.local.accounts, d.local.salt, d.local.selectedAccount, d.session.passKey]);

  test('flag off: no request, nothing written, from any entry point', async () => {
    const off = { ...phone.deps, enabled: false };
    const before = JSON.stringify(phone.local);
    await turnOn(off, main.identityAddress);
    await syncNow(off);
    await autoSync(off);
    await includeAccount(off, main.identityAddress);
    await bringBack(off, main.identityAddress);
    expect(await deleteSavedCopyIfAny(off)).toBe(false);
    expect(world.net.calls).toBe(0);
    expect(JSON.stringify(phone.local)).toBe(before);
    // And a build without the flag is off by default.
    const { fetch, store } = phone.deps;
    await turnOn({ fetch, store }, main.identityAddress);
    expect(world.net.calls).toBe(0);
  });

  test('locked: no request, nothing added', async () => {
    await turnOn(phone.deps, main.identityAddress);
    await phone.lock();
    const calls = world.net.calls;
    const before = snapshot(phone);
    expect(await code(syncNow(phone.deps))).toBe('locked');
    await autoSync(phone.deps);
    expect(world.net.calls).toBe(calls);
    expect(snapshot(phone)).toBe(before);
  });

  test('USB key security on: refused before any request; the saved copy is deleted when it goes on', async () => {
    phone.local.usbSecurity = { enabled: true, version: 1, kdfVersion: 1, masterCheck: '', sticks: [] };
    expect(await code(turnOn(phone.deps, main.identityAddress))).toBe('usb');
    expect(world.net.calls).toBe(0);
    delete phone.local.usbSecurity;
    await phone.use();

    await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    expect(await deleteSavedCopyIfAny(phone.deps)).toBe(true);
    expect(world.table.rows.get(pub())!.bundle).toBeNull();
    expect(phone.state.on).toBe(false);
    // Couldn't delete: it throws, so the USB key is not turned on, and syncing is still shown as on.
    await turnOn(phone.deps, main.identityAddress);
    const down = { ...phone.deps, fetch: async () => new Response('{}', { status: 500 }) };
    expect(await code(deleteSavedCopyIfAny(down))).toBe('server');
    expect(phone.state.on).toBe(true);
  });

  test('re-encryption or an unfinished password change: nothing read, sent or added', async () => {
    const k = getKeys();
    await plant({ v: 1, accounts: { [k.identityAddress]: entryOf(k, 'K') } });
    for (const marker of [
      { keyRekey: { fromEpoch: 0, toEpoch: 1, startedAt: 'now' } },
      { kdfPending: { prevSalt: 'a', salt: 'b' } },
    ]) {
      Object.assign(phone.local, marker);
      expect(await code(turnOn(phone.deps, main.identityAddress))).toBe('busy');
      expect(world.net.calls).toBe(0);
      for (const m of Object.keys(marker)) delete phone.local[m];
    }
  });

  test('a lock, a re-key or a changed salt that lands mid-sync stops the write', async () => {
    const k = getKeys();
    await plant({ v: 1, accounts: { [k.identityAddress]: entryOf(k, 'K') } });
    const during: [string, () => void][] = [
      ['busy', () => (phone.local.keyRekey = { fromEpoch: 0, toEpoch: 1, startedAt: 'now' })],
      ['locked', () => (phone.local.isLocked = true)],
      ['usb', () => (phone.local.usbSecurity = { enabled: true })],
    ];
    for (const [want, land] of during) {
      world.net.before = land;
      expect(await code(turnOn(phone.deps, main.identityAddress))).toBe(want as any);
      expect(phone.ids).toEqual([main.identityAddress]);
      world.net.before = null;
      delete phone.local.keyRekey;
      delete phone.local.usbSecurity;
      phone.local.isLocked = false;
    }
  });

  test('a password change, re-key or the same account landing after the first check stops the write', async () => {
    const k = getKeys();
    const id = k.identityAddress;
    const add = () => addSyncedAccount(phone.store, main.identityAddress, id, entryOf(k, 'K'), 'K', '');
    const mine = phone.local.accounts[main.identityAddress];
    // The first read is the check, the second the last look straight before the write.
    phone.onRead(2, () => (phone.local.salt = 'changed'));
    expect(await code(add())).toBe('busy');
    phone.onRead(2, () => (phone.local.accounts[main.identityAddress] = { ...mine, encryptedKeys: 'v2:other' }));
    expect(await code(add())).toBe('busy');
    phone.local.accounts[main.identityAddress] = mine;
    phone.onRead(2, () => (phone.local.kdfPending = { prevSalt: 'a', salt: 'b' }));
    expect(await code(add())).toBe('busy');
    delete phone.local.kdfPending;
    expect(phone.ids).toEqual([main.identityAddress]);
    phone.onRead(2, () => (phone.local.accounts[id] = { ...mine, name: 'Already here' }));
    expect(await add().catch((e) => e.name)).toBe('AccountExistsError');
    expect(phone.nameOf(id)).toBe('Already here');
    phone.beforeRead = null;
  });

  test("an unlock key that doesn't open the stored accounts is never used to write one", async () => {
    const k = getKeys();
    await plant({ v: 1, accounts: { [k.identityAddress]: entryOf(k, 'K') } });
    await turnOn(phone.deps, main.identityAddress);
    await phone.remove(k.identityAddress);
    await phone.store.setPassKey('ab'.repeat(32));
    const calls = world.net.calls;
    expect(await code(bringBack(phone.deps, k.identityAddress))).toBe('busy');
    expect(phone.ids).toEqual([main.identityAddress]);
    expect(world.net.calls).toBe(calls);
  });

  test('a wallet that has been re-keyed tags the new account with the current epoch', async () => {
    phone.local.keyEpoch = 4;
    const k = getKeys();
    await plant({ v: 1, accounts: { [k.identityAddress]: entryOf(k, 'K') } });
    await turnOn(phone.deps, main.identityAddress);
    expect(phone.local.accounts[k.identityAddress].keyEpoch).toBe(4);
  });
});

describe('failures change nothing', () => {
  test('offline: the accounts stay, and the status keeps when it last worked', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    const worked = phone.state.lastSyncedAt;
    const accounts = JSON.stringify(phone.local.accounts);
    world.net.before = () => Promise.reject(new Error('no network'));
    expect(await code(syncNow(phone.deps))).toBe('offline');
    expect(JSON.stringify(phone.local.accounts)).toBe(accounts);
    expect(phone.state).toMatchObject({ on: true, problem: 'offline', lastSyncedAt: worked });
    expect(phone.ids).toContain(a.identityAddress);
    world.net.before = null;
    await syncNow(phone.deps);
    expect(phone.state.problem).toBeNull();
  });

  test("a wrong clock is said to be one; a server that isn't on yet is a server problem", async () => {
    const skewed = { ...phone.deps, now: () => world.clock.t - 3_600_000 };
    expect(await code(turnOn(skewed, main.identityAddress))).toBe('clock');
    const notYet = { ...phone.deps, fetch: async () => new Response('{"error":"not-available"}', { status: 503 }) };
    expect(await code(syncNow(notYet))).toBe('server');
  });

  test('a corrupted, foreign, newer or relabelled copy is refused and never written over', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    const row = { ...world.table.rows.get(pub())! };
    const sealed = JSON.parse(row.bundle!);
    const accounts = JSON.stringify(phone.local.accounts);
    const foreign = await sealBundle(emptyBundle(), PrivateKey.fromRandom(), row.version);
    const variants: [string, string][] = [
      ['damaged', 'not json'],
      ['damaged', JSON.stringify({ ...sealed, ct: `${sealed.ct.slice(0, -4)}AAAA` })],
      ['damaged', foreign],
      ['damaged', JSON.stringify({ ...sealed, n: sealed.n + 1 })],
      ['newer', JSON.stringify({ ...sealed, v: 2 })],
    ];
    for (const [want, bundle] of variants) {
      world.table.rows.set(pub(), { version: row.version, bundle });
      expect(await code(syncNow(phone.deps))).toBe(want as any);
      expect(JSON.stringify(phone.local.accounts)).toBe(accounts);
      expect(world.table.rows.get(pub())!.bundle).toBe(bundle);
    }
    expect(phone.ids).toContain(a.identityAddress);
  });

  test('an old copy served again is refused, under its own number or a newer one', async () => {
    await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    const old = { ...world.table.rows.get(pub())! };
    await addMade(phone, 'B');
    await syncNow(phone.deps);
    const now = world.table.rows.get(pub())!.version;
    world.table.rows.set(pub(), old);
    expect(await code(syncNow(phone.deps))).toBe('older');
    world.table.rows.set(pub(), { ...old, version: now + 1 });
    expect(await code(syncNow(phone.deps))).toBe('damaged');
    world.table.rows.delete(pub());
    expect(await code(syncNow(phone.deps))).toBe('older');
  });
});

describe('turning it off', () => {
  test('deleting the copy turns the other device off too, and it does not put the copy back', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await turnOn(laptop.deps, main.identityAddress);
    await phone.use();
    await turnOff(phone.deps, { deleteSaved: true });
    expect(phone.state).toMatchObject({ on: false, copyKept: false });
    await laptop.use();
    expect(await syncNow(laptop.deps)).toEqual({ on: false, added: 0 });
    expect(laptop.state).toMatchObject({ on: false, offBecause: 'deleted' });
    expect(world.table.rows.get(pub())!.bundle).toBeNull();
    // Both keep the accounts, and it can be turned on again.
    expect(laptop.ids).toContain(a.identityAddress);
    expect(await turnOn(laptop.deps, main.identityAddress)).toEqual({ on: true, added: 0 });
    expect(Object.keys((await saved()).accounts)).toEqual([a.identityAddress]);
  });

  test('a device whose first sync never got through does not put a deleted copy back', async () => {
    await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    await laptop.use();
    await addMade(laptop, 'B');
    world.net.before = () => Promise.reject(new Error('no network'));
    expect(await code(turnOn(laptop.deps, main.identityAddress))).toBe('offline');
    world.net.before = null;
    await phone.use();
    await turnOff(phone.deps, { deleteSaved: true });
    await laptop.use();
    expect(await syncNow(laptop.deps)).toEqual({ on: false, added: 0 });
    expect(laptop.state).toMatchObject({ on: false, offBecause: 'deleted' });
    expect(world.table.rows.get(pub())!.bundle).toBeNull();
    // Asking for it again starts a new copy.
    expect((await turnOn(laptop.deps, main.identityAddress)).on).toBe(true);
    expect(world.table.rows.get(pub())!.bundle).not.toBeNull();
  });

  test("off here only: the copy stays, and can be deleted later; a failed delete doesn't say it worked", async () => {
    await turnOn(phone.deps, main.identityAddress);
    await turnOff(phone.deps, { deleteSaved: false });
    expect(phone.state).toMatchObject({ on: false, copyKept: true });
    const calls = world.net.calls;
    await syncNow(phone.deps);
    await autoSync(phone.deps);
    expect(world.net.calls).toBe(calls);
    world.net.before = () => Promise.reject(new Error('no network'));
    expect(await code(turnOff(phone.deps, { deleteSaved: true }))).toBe('offline');
    expect(phone.state.copyKept).toBe(true);
    world.net.before = null;
    await turnOff(phone.deps, { deleteSaved: true });
    expect(phone.state.copyKept).toBe(false);
  });

  test('deleting an account deletes the copy only when it is the main one', async () => {
    const a = await addMade(phone, 'A');
    await turnOn(phone.deps, main.identityAddress);
    expect(await deleteSavedCopyIfAny(phone.deps, a.identityAddress)).toBe(false);
    expect(world.table.rows.get(pub())!.bundle).not.toBeNull();
    expect(await deleteSavedCopyIfAny(phone.deps, main.identityAddress)).toBe(true);
  });
});

describe('by itself', () => {
  test('off until turned on; then at most every few minutes, except for a new account', async () => {
    await autoSync(phone.deps);
    expect(world.net.calls).toBe(0);
    await turnOn(phone.deps, main.identityAddress);
    let calls = world.net.calls;
    await autoSync(phone.deps);
    expect(world.net.calls).toBe(calls);
    const a = await addMade(phone, 'New');
    await autoSync(phone.deps);
    expect(Object.keys((await saved()).accounts)).toEqual([a.identityAddress]);
    calls = world.net.calls;
    await autoSync(phone.deps);
    expect(world.net.calls).toBe(calls);
    world.clock.t += AUTO_EVERY_MS;
    await autoSync(phone.deps);
    expect(world.net.calls).toBe(calls + 1); // a read, and nothing to save
  });

  test('two syncs at once run one after the other', async () => {
    await addMade(phone, 'A');
    await Promise.all([turnOn(phone.deps, main.identityAddress), syncNow(phone.deps), syncNow(phone.deps)]);
    expect(world.net.ops.filter((o) => o === 'put')).toHaveLength(1);
  });
});
