import { describe, expect, test } from 'bun:test';
import pm from '../lib/paymail.js';

// Every b*X service name is kept for the service itself (30 Dec 2026).
describe('service names are reserved', () => {
  const names =
    'bofficex bwriterx bsheetsx bdrivex bmailx bcalx bmoneyx bphonex bterminalx bmessagex bfriendsx bsignx bmarketx bjobsx bvaultx bgitx bwebx bnewsx bsocialx badvertisingx bdnsx bidentityx bvouchersx bgamesx bgoldx blotteryx benergyx bdatabasex bmodelx brecordx bmarketingx bdojox bslidesx bcontactsx btrustx bvoucherx bsearchx bradiox bphotosx bcomputex bcorpx b3dx bsvex bmoviesx'.split(
      ' ',
    );
  for (const name of names)
    test(`${name}@ is reserved, plain and social`, () => {
      for (const a of [name, `${name}.x`, `${name}.gmail`])
        expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
    });
  test('ordinary names still pass', () => {
    for (const a of ['friendsam', 'moneypenny', 'webber']) expect(pm.validAlias(a)).toBeFalsy();
  });
});
