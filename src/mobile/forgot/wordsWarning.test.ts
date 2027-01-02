import { describe, expect, test } from 'bun:test';
import type { Unchecked } from '../../services/wordsAnswer';
import { pileOf, type WordsSummary } from '../../services/wordsCheck';
import { storeBannedWord } from '../storeBuild';
import { aboutMoney } from './readWordsAnswer';
import { bsvText, typedRight, wordsWarning, type Warning, type WarningContext } from './wordsWarning';

const pile = (o: Partial<ReturnType<typeof pileOf>> = {}) => ({ ...pileOf([]), ...o });
const summary = (o: Partial<WordsSummary> = {}): WordsSummary => ({
  alone: { found: pile(), missing: pile() },
  withServers: { found: pile(), missing: pile() },
  backup: pile(),
  unsure: pile(),
  outside: [],
  indexes: [],
  needsRecoverChange: false,
  fromWords: true,
  unfinished: 0,
  safe: false,
  ...o,
});
const ctx: WarningContext = { token: (id, amt) => (id === 'abc' ? `${amt} ABC` : undefined), now: 10 * 60_000 };
const of = (o: Partial<WordsSummary> = {}, c: WarningContext = {}, unchecked: Unchecked[] = []) =>
  wordsWarning({ kind: 'checked', summary: summary(o), unchecked }, { ...ctx, ...c });
const text = (w: Warning) =>
  [
    w.title,
    ...w.first.flatMap((f) => [f.title, f.text]),
    ...w.groups.flatMap((g) => [g.title, ...g.lines]),
    ...w.details,
    w.type?.label ?? '',
  ].join('\n');

const kinds = ['mnee', 'token-lock', 'inheritance', 'listing', 'listening', 'launch', 'invite'] as const;
const everything: Partial<WordsSummary> = {
  alone: {
    found: pile({ coins: 2, sats: 120_000_000 }),
    missing: pile({
      coins: 1,
      sats: 42_000_000,
      locks: 1,
      lockSats: 999,
      tokens: { abc: '1200', x: '5' },
      collectibles: 2,
      names: 1,
      other: 1,
    }),
  },
  backup: pile({ coins: 1, sats: 30_000_000 }),
  unsure: pile({ coins: 1, sats: 1_000_000 }),
  outside: kinds.map((kind, i) => ({ kind, count: i + 1 })),
  indexes: ['1Sat', 'WhatsOnChain'],
  needsRecoverChange: true,
  unfinished: 2,
};
const safe: Partial<WordsSummary> = {
  safe: true,
  alone: { found: pile({ coins: 1, sats: 5 }), missing: pile() },
  indexes: ['1Sat'],
};
const uncheckedAll: Unchecked[] = [
  { what: 'name-payments' },
  { what: 'name-payments', count: 2 },
  { what: 'deals', found: true },
  { what: 'deals', found: false },
  { what: 'backup' },
  { what: 'since', at: 0 },
];
const three: WarningContext['accounts'] = [
  { name: 'Main', kind: 'account', checked: true },
  { name: 'Rent', kind: 'pot', checked: false },
  { name: 'Helper', kind: 'agent', checked: false },
];
const all = [
  of(),
  of(safe),
  of({ safe: true }),
  of(everything, { accounts: three, money: () => '£8' }, uncheckedAll),
  wordsWarning({ kind: 'unreadable' }, { accounts: three }),
  wordsWarning({ kind: 'locked' }, { accounts: three }),
  wordsWarning({ kind: 'closed', name: 'Savings' }),
  of({ fromWords: false }),
  of({ outside: undefined }),
  ...uncheckedAll.map((u) => of(safe, {}, [u])),
];

describe('what the screens say before a wallet is removed', () => {
  test('the amount is in the person’s own money first; what is typed stays the exact BSV', () => {
    const w = of(everything, { money: (s) => aboutMoney(s, 25, { currency: 'GBP', usdPerUnit: 1.25 }) });
    expect(w.title).toBe('You could lose about £9 (0.43000999 BSV) and more');
    expect(w.groups[0].lines[0]).toBe('About £8 (0.42 BSV)');
    expect(w.type?.exact).toBe('0.43000999 BSV');
    expect(typedRight(w, ' 0.43000999bsv')).toBe(true);
    for (const wrong of ['', '0.43', '0.42 BSV', '£9', 'REMOVE', 'yes']) expect(typedRight(w, wrong)).toBe(false);
  });
  test('no price: BSV only', () => {
    expect(of(everything).title).toBe('You could lose 0.43000999 BSV and more');
    expect(aboutMoney(100, 0)).toBeUndefined();
    expect(aboutMoney(1, 20)).toBeUndefined(); // under a cent
    expect(aboutMoney(43_000_000, 20, { currency: 'USD', usdPerUnit: 1 })).toBe('$9');
    expect(aboutMoney(4_300_000, 20, { currency: 'USD', usdPerUnit: 1 })).toBe('$0.86');
  });
  test('every kind is listed, and what to do comes with it', () => {
    const w = of(everything);
    expect(w.groups.map((g) => g.title)).toEqual([
      'Your 12 words may not find',
      'We’re not sure these are still there',
      'Also here, not in the amounts above',
      'Your 12 words should find',
    ]);
    expect(w.groups[0].lines).toEqual([
      '0.42 BSV',
      '1 time lock holding 0.00000999 BSV',
      '1200 ABC',
      '1 other token',
      '2 collectibles',
      '1 name',
      '1 item kept for an app',
    ]);
    expect(w.first.map((f) => f.go ?? f.title)).toEqual([
      'Wait',
      'backup-file',
      'On the new device, run Recover change',
      'Finish what is open',
      'check-again',
    ]);
    expect(w.details.join()).toMatch(/1Sat’s online backup.*WhatsOnChain/s);
  });
  test('the calm answer: one account, all of it found, every question answered', () => {
    const w = of(safe);
    expect([w.tone, w.title, w.type]).toEqual([
      'ok',
      'Your 12 words should find all the money we can see in this account',
      null,
    ]);
  });
  test('a step people must take is under First, in the calm answer and in every other', () => {
    const step = (w: Warning) => w.first.some((f) => /Recover change/.test(f.title) && /Troubleshooting/.test(f.text));
    for (const o of [safe, everything, { fromWords: true }] as Partial<WordsSummary>[])
      for (const c of [{}, { othersStay: true }, { accounts: three }] as WarningContext[])
        for (const u of [[], uncheckedAll]) {
          expect(step(of({ ...o, needsRecoverChange: true }, c, u))).toBe(true);
          expect(step(of({ ...o, needsRecoverChange: false }, c, u))).toBe(false);
        }
    expect(of({ ...safe, needsRecoverChange: true }).tone).toBe('ok');
    // Nothing was read: it can't be known, so it is said as a maybe.
    for (const k of [{ kind: 'locked' }, { kind: 'unreadable' }, { kind: 'closed', name: 'Savings' }] as const)
      expect(wordsWarning(k).details.join()).toContain('Recover change');
  });
  test('what the check can’t see is named, also behind the calm answer', () => {
    for (const w of [of(safe), of(everything)])
      expect(w.details.join()).toMatch(/waiting in the message box.*only the other side has paid into/s);
  });
  test('never the calm answer with other accounts, or with anything unchecked', () => {
    const no = [
      of(safe, { othersStay: true }),
      of(safe, { accounts: three }),
      ...uncheckedAll.map((u) => of(safe, {}, [u])),
      of({ ...safe, outside: undefined }),
    ];
    for (const w of no) {
      expect(w.tone).toBe('risk');
      expect(w.title).not.toMatch(/should find all/);
      expect(w.type).not.toBeNull();
    }
    expect(of(safe, {}, [{ what: 'name-payments', count: 2 }]).groups[0]).toEqual({
      title: 'We couldn’t check',
      lines: ['2 payments to your name still on the way in'],
    });
    expect(of(safe, {}, [{ what: 'since', at: 0 }]).groups[0].lines).toEqual([
      'Anything since this account was checked, 10 minutes ago',
    ]);
  });
  test('the whole wallet: each account by name, whether it was checked, and that its words are its own', () => {
    for (const w of [
      of(safe, { accounts: three }),
      wordsWarning({ kind: 'locked' }, { accounts: three }),
      wordsWarning({ kind: 'unreadable' }, { accounts: three }),
    ]) {
      const g = w.groups.at(-1)!;
      expect(g.title).toBe('Every account here goes, and each has its own 12 words');
      expect(g.lines[1]).toBe('Rent, pot: not checked');
      expect(g.lines[2]).toBe('Helper, agent account: not checked');
    }
  });
  test('only a calm answer needs nothing typed', () => {
    for (const w of all) expect(w.tone === 'ok').toBe(w.type === null);
    expect(all.filter((w) => w.tone === 'ok')).toHaveLength(2);
  });
  test('tokens alone: no amount in BSV is made up', () => {
    const w = of({ alone: { found: pile(), missing: pile({ tokens: { abc: '7' } }) } });
    expect([w.title, w.groups[0].lines, w.type?.exact]).toEqual([
      'You could lose some of what is in this account',
      ['7 ABC'],
      'REMOVE',
    ]);
  });
  test('locked, with a passkey: it comes first, and the sealed copy that would go is named', () => {
    const w = wordsWarning({ kind: 'locked' }, { passkey: true, sealed: 1 });
    expect(w.title).toContain('passkey');
    expect(w.first.map((f) => f.go)).toEqual(['passkey', 'save-sealed', undefined]);
    expect(w.groups[0]).toEqual({
      title: 'Goes with the wallet',
      lines: ['The sealed copy of your 12 words on this device, which your passkey opens'],
    });
    expect(w.type?.label).toContain('the sealed copy goes too');
    // Nobody ever gave it a password.
    expect(JSON.stringify(w.first)).not.toContain('Check capitals');
    expect(wordsWarning({ kind: 'locked' }, { sealed: 2 }).groups[0].lines[0]).toContain('2 sealed copies');
  });
  test('locked: no amount is claimed, and the other ways in come first', () => {
    const w = wordsWarning({ kind: 'locked' });
    expect(text(w)).not.toMatch(/\d BSV/);
    expect(w.first[0].title).toBe('Try the password again');
  });
  test('every one offers something first; no support address is named; the store edition may say all of it', () => {
    for (const w of all) {
      expect(w.first.length).toBeGreaterThan(0);
      expect(text(w)).not.toMatch(/@|full backup|all you need|bring(?:s)? everything|guarantee/i);
      expect(storeBannedWord(text(w))).toBeNull();
      expect(text(w)).not.toContain('bWalletX ');
    }
  });
});

test('amounts are exact to the sat', () => {
  expect([1, 999, 100_000_000, 123_456_789_012, 50_000_000].map(bsvText)).toEqual([
    '0.00000001 BSV',
    '0.00000999 BSV',
    '1 BSV',
    '1,234.56789012 BSV',
    '0.5 BSV',
  ]);
});
