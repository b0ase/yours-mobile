import { expect, test } from 'bun:test';
import { LockingScript, Transaction } from '@bsv/sdk';
import { checkWords, recordKey, summarize, withOutside, type HeldItem, type WordsFacts } from './wordsCheck';

const script = '76a914' + '11'.repeat(20) + '88ac';
const tx = new Transaction();
tx.addOutput({ lockingScript: LockingScript.fromHex(script), satoshis: 5_000 });
const txid = tx.id('hex');

const item = (o: Partial<HeldItem> = {}): HeldItem => ({
  txid,
  vout: 0,
  satoshis: 5_000,
  kind: 'coin',
  status: 'completed',
  derivationPrefix: 'cA==',
  derivationSuffix: 'cw==',
  ...o,
});
const facts = (items: HeldItem[], o: Partial<WordsFacts> = {}): WordsFacts => ({
  fromWords: true,
  identityKey: '02aa',
  stamp: '',
  items,
  txs: new Map([[txid, { txid, tx, mined: true }]]),
  txCount: 1,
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
const inBackup = (o: HeldItem) => ({ records: new Set([recordKey(o)]), readAt: 7 });
const mark = (f: WordsFacts) => checkWords(f).items.map((o) => o.verdict.mark);

test('a coin on a fixed address is found from the words; the same coin elsewhere isn’t', () => {
  expect(mark(facts([item()], { scanScripts: new Set([script]) }))).toEqual(['words']);
  expect(mark(facts([item()]))).toEqual(['device']);
});

test('the backup counts only for the very same record, of a payment in a block, with words to open it', () => {
  const o = item();
  expect(mark(facts([o], { backup: inBackup(o) }))).toEqual(['backup']);
  expect(mark(facts([o], { backup: inBackup(item({ derivationSuffix: 'eA==' })) }))).toEqual(['device']);
  expect(mark(facts([o], { backup: inBackup(item({ satoshis: 4_999 })) }))).toEqual(['device']);
  expect(mark(facts([o], { backup: inBackup(o), fromWords: false }))).toEqual(['device']);
  expect(mark(facts([item({ status: 'unproven' })], { backup: inBackup(o) }))).toEqual(['device']);
});

test('an unsure coin is never found, never backed up, and its amount is shown by itself', () => {
  const o = item({ unsure: 'no-spender' });
  const c = checkWords(facts([o], { scanScripts: new Set([script]), backup: inBackup(o) }));
  const s = summarize(c, []);
  expect(c.items[0].verdict).toEqual({ mark: 'unsure', why: 'no-spender' });
  expect([s.unsure.sats, s.alone.found.sats, s.alone.missing.sats, s.safe]).toEqual([5_000, 0, 0, false]);
});

test('safe needs everything: found, sure, finished, and nothing outside the list of coins', () => {
  const good = facts([item()], { scanScripts: new Set([script]) });
  expect(summarize(checkWords(good), []).safe).toBe(true);
  expect(summarize(checkWords(good), [{ kind: 'token-lock', count: 1 }]).safe).toBe(false);
  // Nobody looked outside the list.
  expect(summarize(checkWords(good), undefined).safe).toBe(false);
  expect(summarize(checkWords({ ...good, unfinished: 1 }), []).safe).toBe(false);
  expect(summarize(checkWords(facts([item()])), []).safe).toBe(false);
});

test('the notes looked at later give the same answer as at once', () => {
  const good = checkWords(facts([item()], { scanScripts: new Set([script]) }));
  const cases = [
    good,
    checkWords(facts([item()])),
    checkWords(facts([item({ unsure: 'no-path' })])),
    { ...good, unfinished: 1 },
    { ...good, fromWords: false },
  ];
  for (const c of cases)
    for (const outside of [[], [{ kind: 'listing' as const, count: 1 }]])
      expect(withOutside(summarize(c, undefined), outside)).toEqual(summarize(c, outside));
});

test('the backup never makes a wallet "safe" from the words alone', () => {
  const o = item();
  const s = summarize(checkWords(facts([o], { backup: inBackup(o) })), []);
  expect([s.safe, s.withServers.found.sats, s.withServers.missing.sats]).toEqual([false, 5_000, 0]);
});
