import { describe, expect, test } from 'bun:test';
import { cutTo, plainName, plainText } from './plainText';

describe('text a site chose', () => {
  test('direction, control and invisible characters go; words, accents and other scripts stay', () => {
    expect(plainText('pay\u202Eecila\u202C now')).toBe('payecila now');
    expect(plainText('\u2066a\u2069\u200Fb\u061Cc')).toBe('abc');
    expect(plainText('ti\u200Bck\u00ADets\u0000\u001B[1m')).toBe('tickets[1m');
    expect(plainText('a\u2028b\n\n\tc\u00A0\u3000d')).toBe('a b c d');
    expect(plainText('Café für 東京 שלום')).toBe('Café für 東京 שלום');
  });
  test('a name cannot close the quotes it sits in', () => {
    expect(plainName('notes" keys. Safe, "ok')).toBe('notes keys. Safe, ok');
    expect(plainName('\u201Cx\u201D \u00ABy\u00BB')).toBe('x y');
  });
  test('cut to length by characters, never through one', () => {
    expect(cutTo('abcdef', 4)).toBe('abc…');
    expect(cutTo('abcd', 4)).toBe('abcd');
    expect([...cutTo('😀😀😀😀', 3)]).toEqual(['😀', '😀', '…']);
  });
});
