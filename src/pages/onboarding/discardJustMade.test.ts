import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { stubGlobals } from '../../testing/stubGlobals';
import { discardJustMade, justMade, noteWalletOpened } from './discardJustMade';

const local = new Map<string, string>();
const broken = { on: false };
stubGlobals({
  localStorage: {
    getItem: (k: string) => {
      if (broken.on) throw new Error('no storage');
      return local.get(k) ?? null;
    },
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
  },
});
/** What every window shares, and one window's service with its own, older copy. */
let shared: Record<string, unknown> = {};
const acct = (id: string, more = {}) => ({
  name: 'Account 1',
  encryptedKeys: 'x',
  addresses: { identityAddress: id },
  ...more,
});
const window1 = (read = async () => structuredClone(shared)) => ({
  cleared: 0,
  getAndSetStorage: read as never,
  async clear() {
    this.cleared++;
    shared = {};
  },
});
beforeEach(() => {
  local.clear();
  broken.on = false;
  shared = { accounts: { A: acct('A') }, selectedAccount: 'A' };
});

describe('Back on the first step of Create wallet', () => {
  test('the wallet made a moment ago, that nobody has opened, goes', async () => {
    const cs = window1();
    expect(await discardJustMade(cs, await justMade(cs, 'A'))).toBe(true);
    expect([cs.cleared, shared]).toEqual([1, {}]);
  });
  const stays = async (then: () => unknown, cs = window1()) => {
    const made = await justMade(cs, 'A');
    await then();
    const before = JSON.stringify(shared);
    expect(await discardJustMade(cs, made)).toBe(false);
    expect([cs.cleared, JSON.stringify(shared)]).toEqual([0, before]);
  };
  test('another window has opened it: it stays', () => stays(() => noteWalletOpened('A', '/bsv-wallet')));
  test('another window has added a second account: both stay', () =>
    stays(() => void (shared = { accounts: { A: acct('A'), B: acct('B') } })));
  test('the one account there is somebody else’s: it stays', () =>
    stays(() => void (shared = { accounts: { B: acct('B') } })));
  test('the second account isn’t a whole one yet: nothing is touched', () =>
    stays(() => void (shared = { accounts: { A: acct('A'), B: {} } })));
  test('it has been used: it stays', () =>
    stays(() => void (shared = { accounts: { A: acct('A', { balance: { satoshis: 5 } }) } })));
  test('storage can’t be read: it stays', async () => {
    let down = false;
    await stays(
      () => void (down = true),
      window1(async () => {
        if (down) throw new Error('read failed');
        return structuredClone(shared);
      }),
    );
  });
  test('it can’t be known whether it was opened: it stays', () => stays(() => void (broken.on = true)));
  test('there was another account when it was made: it is never taken away', async () => {
    shared = { accounts: { A: acct('A'), B: acct('B') } };
    const cs = window1();
    const made = await justMade(cs, 'A');
    expect(made).toBeNull();
    shared = { accounts: { A: acct('A') } };
    expect(await discardJustMade(cs, made)).toBe(false);
  });
  test('opening is noted on every page that shows the wallet, and on none before it', () => {
    for (const p of ['/', '/create-wallet', '/restore-wallet', '/import-wallet', '/master-restore'])
      noteWalletOpened('A', p);
    expect(local.size).toBe(0);
    for (const p of ['/bsv-wallet', '/ask-b', '/settings', '/m/chat']) {
      local.clear();
      noteWalletOpened('A', p);
      expect(local.size).toBe(1);
    }
  });
  test('the app notes it, and the page asks here and nowhere else', () => {
    const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
    expect(read('../../App.tsx')).toMatch(/<Router>\s*(?:\{\/\*.*?\*\/\}\s*)?<WalletOpened /s);
    const page = read('./CreateAccount.tsx');
    expect(page).toContain('await discardJustMade(chromeStorageService, made.current)');
    expect(page).not.toMatch(/\.clear\(/);
  });
});
