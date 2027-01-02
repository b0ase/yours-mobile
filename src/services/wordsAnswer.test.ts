import { expect, test } from 'bun:test';
import type { WordsFacts } from './wordsCheck';
import { wordsAnswer, type AnswerDeps } from './wordsAnswer';

const facts = (o: Partial<WordsFacts> = {}): WordsFacts => ({
  fromWords: true,
  identityKey: '02aa',
  stamp: 's1',
  items: [],
  txs: new Map(),
  txCount: 0,
  scanScripts: new Set(),
  walkScripts: new Set(),
  ownChange: () => [],
  isOwnLock: () => false,
  unfinished: 0,
  sharedKeys: 0,
  backupSilent: false,
  tokens: {},
  ...o,
});
const deps = (o: Partial<AnswerDeps> = {}): AnswerDeps => ({
  facts: async () => facts(),
  waiting: async () => 0,
  dealAddresses: ['a', 'b'],
  history: async () => [],
  askMs: 20,
  now: () => 5,
  ...o,
});
const never = () => new Promise<never>(() => undefined);

test('every question answered: nothing unchecked, and the notes are still to be looked at', async () => {
  const a = await wordsAnswer(deps());
  expect(a.unchecked).toEqual([]);
  expect([a.at, a.summary.outside, a.summary.safe]).toEqual([5, undefined, false]);
  expect([a.identityKey, a.stamp]).toEqual(['02aa', 's1']);
});

test('whatever doesn’t answer, or has something, is named', async () => {
  const cases: [Partial<AnswerDeps>, unknown[]][] = [
    [{ waiting: async () => 2 }, [{ what: 'name-payments', count: 2 }]],
    [{ waiting: async () => Promise.reject(new Error('503')) }, [{ what: 'name-payments' }]],
    [{ waiting: never }, [{ what: 'name-payments' }]],
    [{ history: async (x) => (x === 'b' ? ['tx'] : []) }, [{ what: 'deals', found: true }]],
    [{ history: async () => undefined }, [{ what: 'deals', found: false }]],
    [{ history: never }, [{ what: 'deals', found: false }]],
    [{ facts: async () => facts({ sharedKeys: 1 }) }, [{ what: 'deals', found: true }]],
    [{ facts: async () => facts({ backupSilent: true }) }, [{ what: 'backup' }]],
  ];
  for (const [o, want] of cases) expect((await wordsAnswer(deps(o))).unchecked).toEqual(want as never);
});

test('the wallet’s own records can’t be read: no answer at all', async () => {
  await expect(wordsAnswer(deps({ facts: async () => Promise.reject(new Error('no')) }))).rejects.toThrow('no');
});
