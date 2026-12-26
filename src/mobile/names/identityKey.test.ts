/**
 * Everywhere that acts on a name's wallet key (a call, a friend, a wage, a Space door, bMail, an offer, handing a name
 * over) refuses what Send refuses, in one place (names.ts identityKeyOf).
 */
import { describe, expect, test } from 'bun:test';
import { friendKey } from '../friends/model';
import { handoverKey } from '../settings/handoverKey';
import { peerOf } from '../calls/peer';
import { destinationFor, type Resolved } from './names';

const KEY = '02' + 'a'.repeat(64);
const name = (more: Partial<Resolved> = {}): Resolved =>
  ({
    input: '$cafe',
    via: 'p2p-paymail',
    target: 'cafe@bwalletx.com',
    targetKind: 'paymail',
    pubkey: KEY,
    ...more,
  }) as Resolved;
const USERS: [string, (r: Resolved) => string][] = [
  ['a call, wage, door, bMail or offer', (r) => peerOf(r).key],
  ['a friend', friendKey],
  ['a name handover', handoverKey],
];
const REFUSED: [string, Partial<Resolved>][] = [
  ['a bad binding', { nameBinding: 'bad' }],
  ["another name's binding", { nameBinding: 'mismatch' }],
  ['a changed key', { nameBinding: 'changed' }],
  ['a missing provider proof', { nameProof: { status: 'missing', provider: 'google' } as Resolved['nameProof'] }],
  [
    'a different provider account',
    { nameProof: { status: 'sub-changed', provider: 'google' } as Resolved['nameProof'] },
  ],
];

for (const [who, keyFor] of USERS)
  describe(who, () => {
    for (const [what, more] of REFUSED)
      test(`refuses ${what}, as Send does`, () => {
        expect(destinationFor(name(more), 'bsv').ok).toBe(false);
        expect(() => keyFor(name(more))).toThrow(/^This name/);
      });
    test('takes a name Send pays', () => {
      for (const more of [{}, { nameBinding: 'ok' }, { nameBinding: 'unsigned' }] as Partial<Resolved>[]) {
        expect(destinationFor(name(more), 'bsv').ok).toBe(true);
        expect(keyFor(name(more))).toBe(KEY);
      }
    });
  });
