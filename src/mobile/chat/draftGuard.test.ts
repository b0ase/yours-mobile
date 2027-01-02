import { describe, expect, test } from 'bun:test';
import * as bip39 from 'bip39';
import { PrivateKey } from '@bsv/sdk';
import { mayBeSecret } from './draftGuard';

/** Made-up phrases and keys, from fixed seeds. */
const phrase = (n: number, list = bip39.wordlists.english) =>
  bip39.entropyToMnemonic(
    Array.from({ length: 16 }, (_, i) => ((n * 7919 + i * 104729) >>> (i % 7)) % 256)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
    list,
  );
/** How many whole words are in the box before the guard steps in, typing one letter at a time. */
const wordsBefore = (text: string) => {
  for (let i = 1; i <= text.length; i++) if (mayBeSecret(text.slice(0, i))) return text.slice(0, i).split(/\s+/).length;
  return Infinity;
};

describe('recovery words are known long before the last one', () => {
  test('200 phrases: by the sixth word at the latest', () => {
    const at = Array.from({ length: 200 }, (_, n) => wordsBefore(phrase(n + 1)));
    expect(Math.max(...at)).toBeLessThanOrEqual(6);
    expect(at.filter((n) => n <= 4).length).toBeGreaterThan(140);
  });
  const words = 'abandon ability able absorb abstract absurd abuse access accident account accuse achieve'.split(' ');
  for (const [how, text] of Object.entries({
    numbered: words.map((w, i) => `${i + 1}. ${w}`).join(' '),
    'one to a line': words.join('\n'),
    'numbered lines': words.map((w, i) => `${i + 1}) ${w}`).join('\n'),
    'with commas': words.join(', '),
    'in capitals': words.join(' ').toUpperCase(),
    'said out loud': words.map((w, i) => `word ${i + 1} is ${w}`).join(', '),
    'first four letters': words.map((w) => w.slice(0, 4)).join(' '),
    'after a label': `my words: ${words.join(' ')}`,
  }))
    test(how, () => {
      const third = text.toLowerCase().indexOf(how === 'first four letters' ? 'abso' : 'absorb');
      expect(mayBeSecret(text.slice(0, third + 6))).toBe(true);
    });
  const ORDINALS = 'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth'.split(' ');
  for (const [how, say] of Object.entries({
    'the first word is X': (w: string, i: number) => `the ${ORDINALS[i]} word is ${w}`,
    'X is the first word': (w: string, i: number) => `${w} is the ${ORDINALS[i]} word`,
    'my first one was X': (w: string, i: number) => `my ${ORDINALS[i]} one was ${w}`,
    'number 1: X': (w: string, i: number) => `number ${i + 1}: ${w}`,
  }))
    test(`given one at a time, "${how}": 200 phrases, by the fifth word, all but a few`, () => {
      const at = Array.from({ length: 200 }, (_, n) => {
        const all = phrase(n + 1).split(' ');
        return (
          all.findIndex((_w, i) =>
            mayBeSecret(
              all
                .slice(0, i + 1)
                .map(say)
                .join(', '),
            ),
          ) + 1 || Infinity
        );
      });
      expect(at.filter((n) => n > 5).length).toBeLessThanOrEqual(6);
      expect(Math.max(...at)).toBeLessThanOrEqual(8);
    });
  test('run together', () => expect(mayBeSecret('abandonabilityable')).toBe(true));
  test('in other languages', () => {
    for (const lang of ['spanish', 'french', 'japanese', 'chinese_simplified', 'korean', 'italian'])
      expect([lang, mayBeSecret(phrase(3, bip39.wordlists[lang]).split(/\s+/).slice(0, 4).join(' '))]).toEqual([
        lang,
        true,
      ]);
  });
});

describe('keys are known by their sixteenth character', () => {
  const key = new PrivateKey(123456789);
  const xprv =
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
  for (const [what, text] of Object.entries({
    WIF: key.toWif(),
    'an extended key': xprv,
    hex: 'a'.repeat(3) + key.toHex().slice(3).replace(/^0+/, '9f3b2c7d'),
  }))
    test(what, () => {
      expect(mayBeSecret(text)).toBe(true);
      expect(mayBeSecret(`here: ${text.slice(0, 17)}`)).toBe(true);
    });
  test('hex in groups', () => {
    expect(mayBeSecret('9f3b 2c7d 11aa 04ce')).toBe(true);
    expect(mayBeSecret('9f:3b:2c:7d:11:aa:04:ce')).toBe(true);
  });
  for (const size of [2, 3, 4, 5, 6, 8])
    test(`a WIF in groups of ${size}: by its sixth group, 50 keys`, () => {
      for (let n = 1; n <= 50; n++) {
        const g = new PrivateKey(n * 7_654_321 + 99).toWif().match(new RegExp(`.{1,${size}}`, 'g'))!;
        const enough = Math.max(6, Math.ceil(24 / size));
        expect([n, mayBeSecret(g.slice(0, enough).join(' '))]).toEqual([n, true]);
      }
    });
  test('a key one character at a time', () =>
    expect(mayBeSecret([...new PrivateKey(5).toWif().slice(0, 24)].join(' '))).toBe(true));
  test('a password with its label', () => expect(mayBeSecret('my password is hunter2')).toBe(true));
});

test('ordinary messages are kept, every letter of the way', () => {
  for (const s of [
    'Can you come home early today? I will make dinner.',
    'Good morning! How did you sleep?',
    'I think we should wait until next week before we start',
    'Happy birthday!! Hope you have a great day with your family',
    'What time is the train tomorrow, and which platform do we need?',
    'The new build is up, please try it and tell me what you find',
    'Sorry I missed your call, my phone was off all afternoon',
    'We can talk about the price after lunch if that works for you',
    'Is there any more of that cake left or did the kids eat it all',
    'That was a misunderstanding, congratulations on the responsibilities!',
    'Meet me at 18:30 by the north door, it is 12 minutes from the station',
    'Look at https://web.bwalletx.com/chat/BUILDERS when you have a minute',
    'Send 0.5 BSV to $alice or alice@bwalletx.com please',
    'I love this song, play it once more',
    'Call me on 07700 900123 when you get there',
    'Yes. No. Maybe. Ok then, see you there at six',
    'Could you look at the third page of the contract? Something seems wrong with the dates.',
    "Don't worry about it, these things happen to everyone sooner or later",
    'The first one is good but the second is better, so buy the third',
    'My first car was red and my second was a van',
    'Lunch is the first thing on my list, the museum is the last',
    'My iPhone 15 and the MacBook M4 are on WiFi, the PS5 is not',
    'We are in Room 12B, Block C4, take the A40 then the M25',
  ])
    for (let i = 1; i <= s.length; i++)
      expect([s.slice(0, i), mayBeSecret(s.slice(0, i))]).toEqual([s.slice(0, i), false]);
});
