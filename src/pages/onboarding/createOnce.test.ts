/**
 * One run of Create wallet makes one account. Real storage service, real keys; two windows are two services over one
 * storage, each with its own copy.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Device, makeWorld } from '../../mobile/accountSync/testDevices';
import { ChromeStorageService } from '../../services/ChromeStorage.service';
import { KeysService } from '../../services/Keys.service';
import { decrypt } from '../../utils/crypto';
import { getKeys } from '../../utils/keys';
import { makePasskey, type NewPasskey } from '../../mobile/passkey/makePasskey';
import {
  b64url,
  keystorePasswordFromPrf,
  loadPasskeyUnlock,
  PENDING_KEY,
  savePasskeyUnlock,
  settleWhatOpensIt,
  UNLOCK_KEY,
} from '../../mobile/passkey/seedBackup';
import { setPasskeySession, takePasskeySession } from '../../mobile/passkey/session';
import { hasRoom, justMade, noteWalletOpened, openNext, type JustMade } from './discardJustMade';
import { storeNewWallet } from './storeNewWallet';
import { wordsSoFar } from './wordsSoFar';

setDefaultTimeout(60_000); // the real password step takes about a second each
type Chrome = { storage: { local: { clear?: (done: () => void) => void } } };
const here = globalThis as unknown as { chrome: Chrome };
const before = { chrome: here.chrome, localStorage: globalThis.localStorage };
afterAll(() => void Object.assign(globalThis, before));

let device: Device;
beforeEach(async () => {
  device = await new Device('one', makeWorld()).use();
  here.chrome.storage.local.clear = (done) => {
    device.local = {};
    done();
  };
});

/** A window on the Create wallet page: what CreateAccount.tsx does when Generate Seed is pressed. */
const page = async () => {
  const cs = new ChromeStorageService();
  await cs.getAndSetStorage().catch(() => undefined);
  const w = {
    cs,
    made: null as JustMade | null,
    words: '',
    async generate(password: string, kept = false, passkey: NewPasskey | null = null) {
      const r = await storeNewWallet({
        cs,
        keys: new KeysService(cs),
        password,
        made: w.made,
        kept,
        passkey,
        onRoom: () => {
          w.made = null;
          w.words = '';
        },
      });
      if (r === 'here') return 'here';
      w.words = r.keys.mnemonic!;
      w.made = await justMade(cs, r.keys.identityAddress);
      return r.replaced ? 'replaced' : 'empty';
    },
    /** "Create my passkey" pressed. `prompt`: what the device's own passkey window does. */
    async passkey(n: number, prompt?: () => Promise<void>, kept = false) {
      const create = async () => {
        prompts++;
        await prompt?.();
        return { credentialId: credential(n), prf: new Uint8Array(32).fill(n) };
      };
      const r = await makePasskey({ room: () => hasRoom(cs, w.made, kept), rpId: 'test', create });
      return r === 'here' ? 'here' : w.generate(r.password, kept, r.passkey);
    },
  };
  return w;
};
let prompts = 0;
const credential = (n: number) => b64url(new Uint8Array([n, n]));
const ids = () => Object.keys(device.local.accounts ?? {});
/** The words on the screen are those of the one account stored, which opens next, with the password in use now. */
const shownIsStored = async (words: string) => {
  const id = getKeys(words).identityAddress;
  expect(ids()).toEqual([id]);
  expect(device.local.selectedAccount).toBe(id);
  const kept = JSON.parse(await decrypt(device.local.accounts[id].encryptedKeys, device.session.passKey));
  expect(kept.mnemonic === words).toBe(true);
};

describe('Generate Seed pressed twice', () => {
  test('another password: the first account is replaced, and only the second one’s words open anything', async () => {
    const w = await page();
    expect(await w.generate('first password')).toBe('empty');
    const first = w.words;
    await shownIsStored(first);
    expect(await w.generate('second password')).toBe('replaced');
    expect(w.words === first).toBe(false);
    await shownIsStored(w.words);
  });
  test('the first one was opened in another window: it stays as it was, and no new words are made', async () => {
    const w = await page();
    await w.generate('first password');
    const first = w.words;
    noteWalletOpened(ids()[0], '/bsv-wallet');
    const was = JSON.stringify(device.local.accounts);
    expect(await w.generate('second password')).toBe('here');
    expect(JSON.stringify(device.local.accounts)).toBe(was);
    await shownIsStored(first);
  });
  test('a backup file or a passkey of it was saved: it stays', async () => {
    const w = await page();
    await w.generate('first password');
    const first = w.words;
    expect(await w.generate('second password', true)).toBe('here');
    await shownIsStored(first);
  });
});

describe('two windows on Create wallet', () => {
  test('one after the other: the second makes nothing, and the first one’s words still count', async () => {
    const [a, b] = [await page(), await page()];
    expect(await a.generate('first password')).toBe('empty');
    expect(await b.generate('second password')).toBe('here');
    expect(b.words).toBe('');
    await shownIsStored(a.words);
    // And the first window can still start over.
    expect(await a.generate('third password')).toBe('replaced');
    await shownIsStored(a.words);
  });
  test('at the same moment: one account, and only its window shows words', async () => {
    const [a, b] = [await page(), await page()];
    const r = await Promise.all([a.generate('first password'), b.generate('second password')]);
    expect(r.sort()).toEqual(['empty', 'here']);
    expect([a.words, b.words].filter(Boolean)).toHaveLength(1);
    await shownIsStored(a.words || b.words);
  });
});

test('what opens after the page is the account whose words it showed', async () => {
  const w = await page();
  await w.generate('first password');
  const id = ids()[0];
  expect(await openNext(w.cs, id)).toBe('this');
  device.local.selectedAccount = 'another';
  expect(await openNext(w.cs, id)).toBe('other');
  delete device.local.accounts[id];
  expect(await openNext(w.cs, id)).toBe('gone');
  expect(await openNext(w.cs, '')).toBe('gone');
});

describe('Create my passkey', () => {
  /** The passkey this browser asks for opens the one wallet stored here. */
  const opens = async (n: number) => {
    expect(loadPasskeyUnlock()).toEqual({ rpId: 'test', credentialId: credential(n) });
    expect(ids()).toHaveLength(1);
    const pw = await keystorePasswordFromPrf(new Uint8Array(32).fill(n));
    const kept = await new KeysService(await opened()).retrieveKeys(pw);
    expect(kept.identityAddress).toBe(ids()[0]);
  };
  const opened = async () => {
    const cs = new ChromeStorageService();
    await cs.getAndSetStorage();
    return cs;
  };
  beforeEach(() => {
    prompts = 0;
    setPasskeySession(null);
  });

  test('once', async () => {
    const w = await page();
    expect(await w.passkey(1)).toBe('empty');
    await opens(1);
    await shownIsStored(w.words);
  });

  test('pressed twice: no second passkey is asked for, and the first one still opens the wallet', async () => {
    const w = await page();
    await w.passkey(1);
    const words = w.words;
    expect(await w.passkey(2, undefined, true)).toBe('here');
    expect(prompts).toBe(1);
    await opens(1);
    await shownIsStored(words);
  });

  test('pressed twice, and the words could not be sealed the first time: the second one is the wallet', async () => {
    const w = await page();
    await w.passkey(1);
    expect(await w.passkey(2)).toBe('replaced');
    await opens(2);
    await shownIsStored(w.words);
  });

  test('cancelled, or failing half-way: what was there stays, words and passkey', async () => {
    const w = await page();
    await w.passkey(1);
    const words = w.words;
    const cancelled = async () => {
      throw new Error('cancelled');
    };
    await expect(w.passkey(2, cancelled)).rejects.toThrow('cancelled');
    await opens(1);
    await shownIsStored(words);
    // and on an empty page nothing is left behind
    device.local = {};
    localStorage.removeItem(UNLOCK_KEY);
    takePasskeySession();
    const e = await page();
    await expect(e.passkey(3, cancelled)).rejects.toThrow('cancelled');
    expect(loadPasskeyUnlock()).toBeNull();
    expect(takePasskeySession()).toBeNull();
    expect(ids()).toEqual([]);
  });

  test('a wallet appears in another window while the passkey is made: it keeps its own passkey', async () => {
    const [a, b] = [await page(), await page()];
    const r = await a.passkey(1, async () => void expect(await b.passkey(2)).toBe('empty'));
    expect(r).toBe('here');
    await opens(2);
    await shownIsStored(b.words);
  });

  test('two windows at the same moment: one wallet, and its own passkey', async () => {
    const [a, b] = [await page(), await page()];
    const r = await Promise.all([a.passkey(1), b.passkey(2)]);
    expect(r.sort()).toEqual(['empty', 'here']);
    await opens(a.words ? 1 : 2);
    await shownIsStored(a.words || b.words);
  });

  test('a passkey that made no wallet seals nobody else’s words', async () => {
    const [a, b] = [await page(), await page()];
    await a.passkey(1, async () => void (await b.passkey(2)));
    expect(takePasskeySession()).toBeNull();
  });

  describe('the page stops half-way', () => {
    /** Create wallet with passkey `n`, stopped for ever at `when`; nothing after it runs. */
    const stopped = async (n: number | null, when: 'just before storing' | 'just after storing') => {
      const cs = new ChromeStorageService();
      await cs.getAndSetStorage().catch(() => undefined);
      const real = new KeysService(cs);
      const never = new Promise<never>(() => undefined);
      const pw = n ? await keystorePasswordFromPrf(new Uint8Array(32).fill(n)) : 'a typed password';
      let reached!: () => void;
      const there = new Promise<void>((r) => (reached = r));
      if (when === 'just before storing')
        cs.updateNested = async () => (reached(), Promise.reject(new Error('stopped'))); // lets go of the lock, as a closed page does
      const generateSeedAndStoreEncrypted = (async (...a: Parameters<typeof real.generateSeedAndStoreEncrypted>) => {
        await real.generateSeedAndStoreEncrypted(...a);
        reached();
        return never;
      }) as never;
      const passkey = n ? { rpId: 'test', credentialId: credential(n), name: 'x' } : null;
      storeNewWallet({
        cs,
        keys: { generateSeedAndStoreEncrypted },
        password: pw,
        made: null,
        kept: false,
        passkey,
      }).catch(() => undefined);
      await there;
    };
    const start = async (now?: number) =>
      settleWhatOpensIt(await (await opened()).getAndSetStorage(), localStorage, now);
    const later = () => Date.now() + 120_000;

    test('just after storing: the earlier record is untouched, and the next start gives the wallet its passkey', async () => {
      savePasskeyUnlock({ rpId: 'test', credentialId: 'old' });
      await stopped(1, 'just after storing');
      expect(loadPasskeyUnlock()?.credentialId).toBe('old');
      await start();
      await opens(1);
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
      await start(later());
      await opens(1);
    });
    test('the same with a typed password: an earlier passkey is no longer offered', async () => {
      savePasskeyUnlock({ rpId: 'test', credentialId: 'old' });
      await stopped(null, 'just after storing');
      await start();
      expect(loadPasskeyUnlock()).toBeNull();
    });
    test('just before storing: nothing was made, the note goes, and the earlier record stays', async () => {
      savePasskeyUnlock({ rpId: 'test', credentialId: 'old' });
      await stopped(1, 'just before storing');
      expect(ids()).toEqual([]);
      await start(); // it may be another window storing its wallet right now
      expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();
      await start(later());
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
      expect(loadPasskeyUnlock()?.credentialId).toBe('old');
    });
    test('another wallet is here by then: it is not given this passkey', async () => {
      const w = await page();
      await w.passkey(2);
      localStorage.setItem(
        PENDING_KEY,
        JSON.stringify({ pk: { rpId: 'test', credentialId: 'x' }, account: 'gone', salt: 's', at: 1 }),
      );
      await start();
      await opens(2);
    });
    test('the same wallet stored again with another password by then: the note is not about that one', async () => {
      await stopped(1, 'just after storing');
      const [id] = ids();
      const other = { ...device.local.accounts[id], encryptedKeys: 'sealed anew' };
      device.local.accounts[id] = other;
      await start(later());
      expect(loadPasskeyUnlock()).toBeNull();
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    });
    test('a passkey saved since is newer than the note', async () => {
      await stopped(1, 'just after storing');
      savePasskeyUnlock({ rpId: 'test', credentialId: 'newer' });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
      await start();
      expect(loadPasskeyUnlock()?.credentialId).toBe('newer');
    });
    test('it can’t be written down: no wallet is made that nobody could open', async () => {
      const real = localStorage.setItem.bind(localStorage);
      const w = await page();
      real(PENDING_KEY, '{"of":"an earlier one"}');
      localStorage.setItem = (k: string, v: string) => {
        if (k === PENDING_KEY) throw new Error('full');
        real(k, v);
      };
      try {
        await expect(w.passkey(1)).rejects.toThrow('full');
      } finally {
        localStorage.setItem = real;
      }
      expect(ids()).toEqual([]);
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    });
  });

  test('a wallet with a typed password is not offered an earlier passkey', async () => {
    savePasskeyUnlock({ rpId: 'test', credentialId: 'old' });
    const w = await page();
    await w.generate('a typed password');
    expect(loadPasskeyUnlock()).toBeNull();
  });
});

test('after Back: once a copy is saved, pressing again is not said to make new words', () => {
  for (const viaPasskey of [true, false]) {
    expect(wordsSoFar('none', viaPasskey)).toMatch(/get new ones, and the earlier words no longer count/);
    for (const copy of ['saving', 'saved'] as const) {
      expect(wordsSoFar(copy, viaPasskey)).toMatch(/still count.*makes no new ones/);
      expect(wordsSoFar(copy, viaPasskey)).not.toMatch(/no longer count/);
    }
  }
  expect(wordsSoFar('saved', true)).toContain('Create my passkey');
});

/**
 * What is told just before an account is stored: the passkey's note needs its account, salt and sealed keys, and the
 * search after a restore its identity key. Each is the very one stored a moment later, and nothing is stored yet.
 */
describe('the step before storing is told all four', () => {
  for (const [name, words] of [
    ['a new wallet', undefined],
    ['one brought back from its 12 words', getKeys().mnemonic],
  ] as const)
    test(name, async () => {
      const cs = new ChromeStorageService();
      await cs.getAndSetStorage().catch(() => undefined);
      let told: unknown;
      let already: string[] = [];
      await new KeysService(cs).generateSeedAndStoreEncrypted(
        'a password',
        true,
        words,
        null,
        null,
        null,
        undefined,
        (next) => {
          told = { ...next };
          already = ids();
        },
      );
      expect(already).toEqual([]);
      const [id] = ids();
      const stored = device.local.accounts[id];
      expect(told).toEqual({
        account: id,
        identityKey: stored.pubKeys.identityPubKey,
        salt: device.local.salt,
        encryptedKeys: stored.encryptedKeys,
      });
      for (const v of Object.values(told as object)) expect(String(v).length).toBeGreaterThan(8);
    });
});
