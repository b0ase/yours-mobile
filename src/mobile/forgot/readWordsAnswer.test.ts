import { beforeEach, describe, expect, test } from 'bun:test';
import { stubGlobals } from '../../testing/stubGlobals';
import { pileOf } from '../../services/wordsCheck';
import type { WordsAnswerData } from '../../services/wordsAnswer';
import { YoursNative } from '../native';
import { KEPT_MS, warnAbout, warnAboutClosed, warnAboutOpen } from './readWordsAnswer';
import { accept } from './removalConsent';

const local = new Map<string, string>();
/** The background: which account it has open, and what its records are like. */
const bg = { open: 'keyA', stamp: 's1' as string | null, answers: true };
const pile = (o: object = {}) => ({ ...pileOf([]), ...o });
const answer = (): WordsAnswerData => ({
  at: Date.now(),
  identityKey: bg.open,
  stamp: 's1',
  tokens: {},
  unchecked: [],
  summary: {
    alone: { found: pile({ coins: 1, sats: 5_000 }), missing: pile() },
    withServers: { found: pile(), missing: pile() },
    backup: pile(),
    unsure: pile(),
    outside: undefined,
    indexes: [],
    needsRecoverChange: false,
    fromWords: true,
    unfinished: 0,
    safe: false,
  } as WordsAnswerData['summary'],
});
stubGlobals({
  localStorage: {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
    key: (n: number) => [...local.keys()][n] ?? null,
    get length() {
      return local.size;
    },
  },
  fetch: () => Promise.reject(new Error('offline')),
  chrome: {
    runtime: {
      sendMessage: (m: { action: string }, done: (r: unknown) => void) =>
        done(
          !bg.answers
            ? undefined
            : m.action === 'WORDS_CHECK'
              ? { success: true, data: answer() }
              : m.action === 'WORDS_STAMP'
                ? { success: true, data: bg.stamp }
                : undefined,
        ),
    },
  },
});
(YoursNative as { secureKeys: unknown }).secureKeys = async () => ({ keys: [] });

const acct = (x: string, more = {}) => ({
  name: `Acct ${x}`,
  addresses: { identityAddress: x },
  pubKeys: { identityPubKey: `key${x}` },
  ...more,
});
/** This page's copy: A is the open account. */
let accounts = [acct('A'), acct('B')];
const cs = {
  getAllAccounts: () => accounts,
  getCurrentAccountObject: () => ({ selectedAccount: 'A', account: accounts[0] }),
} as never;
const A = { id: 'A', name: 'Savings' };
beforeEach(() => {
  local.clear();
  Object.assign(bg, { open: 'keyA', stamp: 's1', answers: true });
  accounts = [acct('A'), acct('B')];
});

describe('whose answer it is', () => {
  test('this account’s: shown', async () => {
    expect((await warnAboutOpen(cs)).title).toContain('should find all the money');
  });
  test('another window has opened another account: its answer is not shown for this one, nor kept', async () => {
    bg.open = 'keyB';
    expect((await warnAboutOpen(cs)).title).toBe('We couldn’t check what your 12 words find');
    expect(local.size).toBe(0);
  });
});

describe('an answer kept for an account that isn’t open', () => {
  const kept = async () => {
    await warnAboutOpen(cs, { othersStay: true });
    expect(local.size).toBe(1);
  };
  const counts = async (now?: number) =>
    !(await warnAboutClosed(cs, A, now)).title.startsWith('We can’t see what is in');
  test('nothing changed: it counts, and is never the calm one', async () => {
    await kept();
    const w = await warnAboutClosed(cs, A);
    expect([w.tone, w.title]).toEqual(['risk', 'We couldn’t check everything']);
  });
  test('any coin, token or payment changed: it doesn’t', async () => {
    await kept();
    bg.stamp = 's2';
    expect(await counts()).toBe(false);
  });
  test('it can’t be told whether anything changed: it doesn’t', async () => {
    await kept();
    bg.stamp = null;
    expect(await counts()).toBe(false);
    bg.answers = false;
    expect(await counts()).toBe(false);
  });
  test('more than an hour old, or from the future: it doesn’t', async () => {
    await kept();
    expect(await counts(Date.now() + KEPT_MS - 5_000)).toBe(true);
    expect(await counts(Date.now() + KEPT_MS + 5_000)).toBe(false);
    expect(await counts(Date.now() - 60_000)).toBe(false);
  });
  test('kept for another key under this account’s name: it doesn’t', async () => {
    await kept();
    accounts = [{ ...acct('A'), pubKeys: { identityPubKey: 'other' } }, acct('B')];
    expect(await counts()).toBe(false);
  });
  test('an older one, without a stamp: it doesn’t', async () => {
    await kept();
    const [k, v] = [...local][0];
    local.set(k, JSON.stringify({ ...JSON.parse(v), stamp: undefined }));
    expect(await counts()).toBe(false);
  });
  test('MNEE that arrived since is named', async () => {
    await kept();
    accounts = [acct('A', { mneeBalance: { amount: 1, decimalAmount: 7 } }), acct('B')];
    const w = await warnAboutClosed(cs, A);
    expect(w.groups.flatMap((g) => g.lines)).toContain('7 MNEE');
  });
});

describe('another account is opened between two asks', () => {
  const page = (selected: string) =>
    ({
      getAllAccounts: () => accounts,
      getCurrentAccountObject: () => ({
        selectedAccount: selected,
        account: accounts.find((a) => a.addresses.identityAddress === selected),
      }),
    }) as never;
  const inStorage = (id: string) => async () => id;
  const B = { id: 'B', name: 'Travel' };

  test('still open: what its words find', async () => {
    const w = await warnAbout(page('A'), A, { othersStay: true }, inStorage('A'));
    expect(w.about).toBe('A');
    expect(w.title).not.toContain('We can’t see what is in');
  });
  test('in the same tab: the warning is still about the account that goes, and not what the open one has', async () => {
    bg.open = 'keyB';
    const w = await warnAbout(page('B'), A, {}, inStorage('B'));
    expect(w.about).toBe('A');
    expect(w.title).toBe('We can’t see what is in Savings');
    expect(accept(w, 'REMOVE', 'A')).not.toBeNull();
    expect(accept(w, 'REMOVE', 'B')).toBeNull();
  });
  test('in another tab, which this page does not know yet', async () => {
    bg.open = 'keyB';
    const w = await warnAbout(page('A'), A, {}, inStorage('B'));
    expect(w.about).toBe('A');
    expect(w.title).toBe('We can’t see what is in Savings');
  });
  test('a yes about the open account never counts for the one that was deleted', async () => {
    bg.open = 'keyB';
    const w = await warnAboutOpen(page('B'));
    expect(w.about).toBe('B');
    expect(accept(w, w.type?.exact ?? '', 'A')).toBeNull();
    expect(accept(await warnAbout(page('B'), B, {}, inStorage('B')), 'REMOVE', 'A')).toBeNull();
  });
});
