/**
 * Nothing removes a wallet, an account, a name or its records without the warning about the 12 words being answered.
 * The removals themselves refuse; the screens are driven as a person would; and a new caller fails the last test until
 * somebody has looked at it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PrivateKey } from '@bsv/sdk';
import { acceptedForTest } from '../../testing/removalAccepted';
import { miniDom } from '../../testing/miniDom';
import { deleteAccount } from '../account/deleteAccount';
import { removeAccountHere } from '../accountSync/engine';
import { accept, ANSWER_MS, mustBeAccepted, NotAcceptedError, stillAnswered, type Accepted } from './removalConsent';
import { wipeLocalWallet } from './wipe';
import { wordsWarning, type Warning } from './wordsWarning';
import { WordsWarningView, type WordsWarningProps } from './WordsWarningView';

/** Fails the test if anything at all is asked of it. */
const untouched = (name: string, log: string[]): never =>
  new Proxy(() => undefined, {
    get: (_t, k) => {
      if (typeof k === 'symbol' || k === 'then') return undefined;
      log.push(`${name}.${k}`);
      return untouched(`${name}.${k}`, log);
    },
    apply: () => {
      log.push(`${name}()`);
      return undefined;
    },
  }) as never;

describe('the removals refuse without an answer, before touching anything', () => {
  const forged = { account: 'wallet', at: 1 } as Accepted;
  const copied = { ...acceptedForTest() } as Accepted;
  for (const [what, accepted] of [
    ['nothing', null],
    ['one made up', forged],
    ['a copy of a real one', copied],
  ] as const) {
    test(`wiping the wallet, with ${what}`, async () => {
      const log: string[] = [];
      const x = (n: string) => untouched(n, log);
      await expect(
        wipeLocalWallet({
          accepted,
          chrome: x('chrome'),
          native: x('native'),
          idb: x('idb'),
          session: x('session'),
          local: x('local'),
          closePairings: x('pairings'),
          closeWallet: x('close'),
          endCalls: x('calls'),
          stopPots: x('pots'),
        }),
      ).rejects.toThrow(NotAcceptedError);
      expect(log).toEqual([]);
    });
    test(`taking an account off the device, with ${what}`, async () => {
      const log: string[] = [];
      await expect(removeAccountHere(untouched('store', log), 'acct', accepted)).rejects.toThrow(NotAcceptedError);
      expect(log).toEqual([]);
    });
    test(`deleting the name, its payment records and the chat account, with ${what}`, async () => {
      const key = new PrivateKey(7).toPublicKey().toString();
      const asked: string[] = [];
      const wallet = { getPublicKey: async () => ({ publicKey: key }), createSignature: untouched('sign', asked) };
      const f = (async (u: unknown) => (asked.push(String(u)), new Response('{}'))) as never;
      await expect(deleteAccount({ wallet } as never, { accepted, f })).rejects.toThrow(NotAcceptedError);
      expect(asked).toEqual([]);
    });
  }
  test('an answer about one account is not one about another', () => {
    expect(() => mustBeAccepted(acceptedForTest('a'), 'b')).toThrow(NotAcceptedError);
    expect(() => mustBeAccepted(acceptedForTest('a'), 'a')).not.toThrow();
    expect(() => mustBeAccepted(acceptedForTest('wallet'), 'b')).not.toThrow();
  });
  test('an answer runs out after two minutes, for a button or a password that is still waiting', () => {
    const w = wordsWarning({ kind: 'locked' }, { about: 'wallet' });
    const a = accept(w, 'REMOVE', 'wallet', 1_000)!;
    expect(stillAnswered(a, 1_000 + ANSWER_MS)).toBe(true);
    expect(stillAnswered(a, 1_001 + ANSWER_MS)).toBe(false);
    expect(stillAnswered(a, 999)).toBe(false);
    expect(stillAnswered(null, 1_000)).toBe(false);
    expect(stillAnswered({ account: 'wallet', at: 1_000 }, 1_000)).toBe(false); // not made by the warning
  });
  test('a yes to the warning about one account is no yes about another', () => {
    const about = (x?: string) => wordsWarning({ kind: 'closed', name: 'B' }, { about: x });
    expect(accept(about('b'), 'REMOVE', 'b')).not.toBeNull();
    expect(accept(about('b'), 'REMOVE', 'a')).toBeNull();
    expect(accept(about('b'), 'REMOVE', 'wallet')).toBeNull();
    expect(accept(about('wallet'), 'REMOVE', 'a')).toBeNull();
    expect(accept(about(), 'REMOVE', 'a')).toBeNull(); // it doesn't say
  });
  test('the wrong words give no answer', () => {
    const w = wordsWarning({ kind: 'locked' }, { about: 'wallet' });
    for (const t of ['', 'remov', 'DELETE']) expect(accept(w, t, 'wallet')).toBeNull();
    expect(accept(w, ' Remove ', 'wallet')).not.toBeNull();
  });
});

describe('the screen', () => {
  let dom: ReturnType<typeof miniDom>;
  beforeAll(() => {
    dom = miniDom();
  });
  afterEach(() => dom.clear());
  afterAll(() => dom.restore());
  const risk = wordsWarning({ kind: 'closed', name: 'Savings' }, { about: 'acct' });
  const shown = async (w: Warning | Promise<Warning>, o: Partial<WordsWarningProps> = {}) => {
    const did: string[] = [];
    await dom.render(
      h(WordsWarningView, {
        account: 'acct',
        load: () => (did.push('check'), Promise.resolve(w)),
        removeLabel: 'Remove it',
        onCancel: () => did.push('cancel'),
        onRemove: (a) => did.push(`remove ${a.account}`),
        ...o,
      }),
    );
    await dom.settle(5);
    return did;
  };

  test('removing needs the exact words; anything else does nothing', async () => {
    const did = await shown(risk);
    for (const t of ['', 'rem', 'yes']) {
      await dom.type('Type it here', t);
      await dom.click('Remove it').catch(() => undefined); // it can't be pressed
    }
    expect(did).toEqual(['check']);
    await dom.type('Type it here', 'REMOVE');
    await dom.click('Remove it');
    expect(did).toEqual(['check', 'remove acct']);
  });
  test('Cancel works at once, also while it is still checking, and a late answer changes nothing', async () => {
    let answer: (w: Warning) => void = () => undefined;
    const did = await shown(new Promise<Warning>((r) => (answer = r)));
    expect(dom.text()).toContain('Nothing has been removed');
    expect(dom.has('Remove it')).toBe(false);
    await dom.click('Cancel');
    await dom.run(() => answer(risk));
    await dom.settle(5);
    expect(dom.has('Remove it')).toBe(false);
    expect(did).toEqual(['check', 'cancel']);
  });
  test('what to do comes before the amounts; the details are behind a question', async () => {
    await shown(wordsWarning({ kind: 'locked' }, { accounts: [], about: 'acct' }), { stay: 'Try the password again' });
    const t = dom.text();
    expect(t.indexOf('First')).toBeLessThan(t.indexOf('Not known'));
    expect(t).not.toContain('often need this wallet’s own records');
    await dom.click(/What does this mean/);
    expect(dom.text()).toContain('often need this wallet’s own records');
  });
  test('the big button is the safe thing this screen can do', async () => {
    const did = await shown(risk, { onOpenAccount: () => did.push('open') });
    await dom.click('Open this account');
    expect(did).toEqual(['check', 'open']);
  });
  test('a wallet with a passkey: the big button opens it, and removing still needs the word', async () => {
    const w = wordsWarning({ kind: 'locked' }, { passkey: true, sealed: 1, about: 'acct' });
    const did = await shown(w, {
      stay: 'Try the password again',
      onPasskey: () => did.push('passkey'),
      onSaveSealed: async () => (did.push('save'), ''),
    });
    expect(dom.has('Try the password again')).toBe(false);
    await dom.click('Remove it').catch(() => undefined);
    await dom.click('Save the sealed copy');
    await dom.click('Open with my passkey');
    expect(did).toEqual(['check', 'save', 'passkey']);
  });
  test('only a sealed copy of the words: it can be saved, and the screen says what happened', async () => {
    const w = wordsWarning({ kind: 'locked' }, { sealed: 1, about: 'acct' });
    await shown(w, { onSaveSealed: async () => 'Saved as a file.' });
    await dom.click('Save the sealed copy');
    await dom.settle(5);
    expect(dom.text()).toContain('Saved as a file.');
  });
  test('a warning about another account is not shown for this one', async () => {
    const other = wordsWarning({ kind: 'closed', name: 'Travel' }, { about: 'other' });
    const did = await shown(other);
    expect(dom.text()).not.toContain('Travel');
    expect(dom.text()).toContain('We couldn’t check what your 12 words find');
    await dom.type('Type it here', 'REMOVE');
    await dom.click('Remove it');
    expect(did).toEqual(['check', 'remove acct']);
  });
  test('an answer more than two minutes old is asked again before anything is removed', async () => {
    const real = Date.now;
    try {
      const old = { ...risk, ages: true };
      const did = await shown(old);
      await dom.type('Type it here', 'REMOVE');
      Date.now = () => real() + ANSWER_MS + 1_000;
      await dom.click('Remove it');
      expect(did).toEqual(['check', 'check']);
      expect(dom.text()).toContain('we checked again. Nothing has been removed');
      // The new answer has to be answered too.
      expect(dom.valueOf('Type it here')).toBe('');
      await dom.type('Type it here', 'REMOVE');
      await dom.click('Remove it');
      expect(did).toEqual(['check', 'check', 'remove acct']);
    } finally {
      Date.now = real;
    }
  });
  test('Check again asks again, and what was typed is gone', async () => {
    const did = await shown(wordsWarning({ kind: 'unreadable' }, { about: 'acct' }));
    await dom.type('Type it here', 'REMOVE');
    await dom.click('Check again');
    await dom.settle(5);
    expect(did).toEqual(['check', 'check']);
    expect(dom.valueOf('Type it here')).toBe('');
  });
  test('the open account can’t be removed from Settings: it says so, with no way to press it', async () => {
    await shown(risk, { cannot: 'Open another account first.' });
    expect(dom.text()).toContain('Open another account first.');
    expect(dom.has('Remove it')).toBe(false);
  });
});

describe('who may remove what', () => {
  const src = join(import.meta.dir, '../..');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
    );
  const code = files(src)
    .filter((f) => !/\.(test|fixture)\.tsx?$|\/testing\/|testDevices/.test(f))
    .map((f) => ({
      name: relative(src, f),
      // Without comments: they name these functions too.
      text: readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<![:'"`])\/\/.*$/gm, ''),
    }));
  const using = (what: RegExp) =>
    code
      .filter((f) => what.test(f.text))
      .map((f) => f.name)
      .sort();

  test('each way of removing something is used only where it was looked at', () => {
    expect({
      wipe: using(/\bwipeLocalWallet\(/),
      account: using(/\bremoveAccountHere\(/),
      accountRow: using(/removeNested\(\s*'accounts'/),
      name: using(/\bdeletePaymail\(/),
      nameAndChat: using(/await deleteAccount\(/),
      savedCopy: using(/\bdeleteSavedCopyIfAny\(/),
      everything: using(/storage\.local\.clear\(|chromeStorageService\.clear\(|chromeStorage(?:Service)?\.clear\(/),
      justMade: using(/\bdiscardJustMade\b.*=|await discardJustMade\(|\bcs\.clear\(/),
      signedOut: using(/action: YoursEventName\.SIGNED_OUT/),
    }).toEqual({
      wipe: ['mobile/account/DeleteAccountScreen.tsx', 'mobile/forgot/ForgotPassword.tsx'],
      account: ['mobile/account/DeleteAccountScreen.tsx', 'pages/Settings.tsx'],
      accountRow: ['mobile/accountSync/engine.ts'],
      name: ['mobile/account/deleteAccount.ts'],
      nameAndChat: ['mobile/account/DeleteAccountScreen.tsx'],
      // Turning the USB key on or account syncing off deletes the copy, and no account.
      savedCopy: ['mobile/account/DeleteAccountScreen.tsx', 'pages/Settings.tsx', 'pages/usb/EnrollFlow.tsx'],
      // The service: where clear() itself is. Create wallet takes back one it has just made (discardJustMade.test.ts).
      everything: ['mobile/forgot/wipe.ts', 'services/ChromeStorage.service.ts'],
      justMade: ['pages/onboarding/CreateAccount.tsx', 'pages/onboarding/discardJustMade.ts'],
      signedOut: ['mobile/forgot/wipe.ts'],
    });
  });
  test('only the warning’s own screen gives permission', () => {
    expect(using(/(?<![.\w])accept\(\s*(?:warning|w)\b/)).toEqual(['mobile/forgot/WordsWarningView.tsx']);
  });
  test('on both screens the answer comes before the saved copy, the name and the account', () => {
    const del = code.find((f) => f.name === 'mobile/account/DeleteAccountScreen.tsx')!.text;
    const at = (t: string) => {
      expect(del).toContain(t);
      return del.indexOf(t);
    };
    expect(at('mustBeAccepted(ok, deleted)')).toBeLessThan(at('await deleteSavedCopyIfAny('));
    expect(at('await deleteSavedCopyIfAny(')).toBeLessThan(at('await deleteAccount(apiContext'));
    // The last button, and the password question: an old answer is asked again there.
    expect(at("if (!stillAnswered(accepted.current)) return ask('remove', target.current.deleted")).toBeLessThan(
      at('await removeFromDevice('),
    );
    // Both screens ask about the account that goes, never about "the open one".
    expect(using(/\bwarnAbout(Open|Closed)\(/)).toEqual(['mobile/forgot/readWordsAnswer.ts']);
    expect(using(/\bwarnAbout\(/)).toEqual(['mobile/account/DeleteAccountScreen.tsx', 'pages/Settings.tsx']);
    const set = code.find((f) => f.name === 'pages/Settings.tsx')!.text;
    expect(set.indexOf('if (ok && !stillAnswered(ok)) return')).toBeGreaterThan(0);
    expect(set.indexOf('if (ok && !stillAnswered(ok)) return')).toBeLessThan(
      set.indexOf('mustBeAccepted(ok, selectedAccountIdentityAddress)'),
    );
    expect(set.indexOf('mustBeAccepted(ok, selectedAccountIdentityAddress)')).toBeGreaterThan(0);
    expect(set.indexOf('mustBeAccepted(ok, selectedAccountIdentityAddress)')).toBeLessThan(
      set.indexOf('await deleteSavedCopyIfAny('),
    );
  });
});
