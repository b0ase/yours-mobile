import { describe, expect, test } from 'bun:test';
import {
  cliHereWords,
  isWholeNumber,
  typeDigit,
  pairFrom,
  pairWords,
  plainName,
  shownHost,
  type PairFrom,
} from './pairWords';
import { needsNumber, NUMBER_SITES } from './numberSites';
import { storeBannedWord } from '../storeBuild';

const ret = { ret: 'https://a.example/', rid: 'r'.repeat(22) };
const all: PairFrom[] = ['camera', 'cameraOdd', 'link', 'returnLink', 'paste'];

describe('where a pairing code came from', () => {
  test('a link, with a return the wallet can use or without', () => {
    expect(pairFrom('link', ret, ret)).toBe('returnLink');
    expect(pairFrom('link', ret, null)).toBe('link'); // a return the wallet won't use
    expect(pairFrom('link', {}, null)).toBe('link');
    expect(pairFrom('link', { ...ret, nm: 1 }, ret)).toBe('link'); // a page shows a number only for another screen
    expect(pairFrom('paste', ret, ret)).toBe('paste');
  });
  test('a code the camera read is another computer, also when it says it is for this phone', () => {
    expect(pairFrom('camera', {}, null)).toBe('camera');
    expect(pairFrom('camera', ret, ret)).toBe('cameraOdd');
    expect(pairFrom('camera', { ret: ret.ret }, null)).toBe('cameraOdd');
    expect(pairFrom('camera', { rid: ret.rid }, null)).toBe('cameraOdd');
  });
});

describe('the words', () => {
  const o = { phone: true, signIn: false };
  test('scanned or pasted: another computer, when to stop, and a box to tick first', () => {
    for (const from of ['camera', 'cameraOdd', 'paste'] as const)
      expect(pairWords(from, o)).toMatchObject({
        strong: true,
        title: 'This signs in another computer as you.',
        body: 'Only go on if that computer is in front of you. If someone sent you this code, stop.',
        tick: 'That computer is in front of me',
        yes: 'Yes, sign it in',
        stop: 'Stop',
      });
    expect(pairWords('camera', o).extra).toBeUndefined();
    expect(pairWords('paste', o).extra).toContain('was pasted');
    expect(pairWords('cameraOdd', o).extra).toContain('read from somewhere else');
  });
  test('a link: words that hold whoever made it; never a promise that the page is on this phone', () => {
    for (const phone of [true, false])
      for (const signIn of [true, false]) {
        const here = phone ? 'on this phone' : 'on this device';
        const w = pairWords('returnLink', { phone, signIn });
        expect(w.body).toBe(`Only go on if you just pressed Connect ${here}. If someone sent you this link, stop.`);
        expect(w).toMatchObject({ strong: false, stop: 'Stop', yes: signIn ? 'Yes, sign in' : 'Yes, connect' });
        expect(w.title).toStartWith('This link asks to ');
        expect(`${w.title} ${w.yes}`).not.toMatch(/this phone|this device|computer/);
        const plain = pairWords('link', { phone, signIn });
        expect(plain).toMatchObject({ strong: true, tick: 'I just pressed Connect myself' });
        expect(plain.body).toContain('If someone sent you this link, stop.');
      }
  });
  test('a number to type takes the place of the tick', () => {
    for (const from of ['camera', 'cameraOdd', 'paste', 'link'] as const) {
      const w = pairWords(from, { ...o, number: true });
      expect(w).toMatchObject({ yes: 'Yes, sign it in', stop: "There's no number in front of me" });
      expect(w.tick).toBeUndefined();
      expect(w.strong).toBe(from !== 'camera');
      expect(!!w.extra).toBe(from !== 'camera');
    }
  });
  test('the sign-in sheet later, and the CLI card, only ask', () => {
    for (const from of all)
      for (const more of [{ later: true }, { later: true, number: true }, { cli: true }]) {
        const w = pairWords(from, { ...o, signIn: true, ...more });
        expect([w.stop, w.tick]).toEqual(['Stop', undefined]);
      }
  });
  test('the store word list passes, and nobody gets a "$"', () => {
    for (const from of all)
      for (const more of [{}, { number: true }, { later: true }, { cli: true }, { signIn: true }])
        for (const w of [pairWords(from, { ...o, ...more }), cliHereWords(from)])
          for (const t of [w.title, w.body, w.extra ?? '', w.tick ?? '', w.yes, w.stop]) {
            expect(storeBannedWord(t)).toBeNull();
            expect(t).not.toContain('$');
          }
    expect(plainName(' $sam ')).toBe('sam');
    expect(plainName('sam@bwalletx.com')).toBe('sam@bwalletx.com');
  });
  test('a long address keeps its end', () => {
    expect(shownHost('www.example.com')).toBe('www.example.com');
    const long = shownHost(`www.${'a'.repeat(200)}.example`);
    expect(long.length).toBe(48);
    expect(long).toStartWith('…');
    expect(long).toEndWith('.example');
  });
});

test('typing the number: two digits, put right before it is checked', () => {
  let t = '';
  for (const k of ['0', 'x', '7', '9']) t = typeDigit(t, k);
  expect(t).toBe('07');
  expect(isWholeNumber(t)).toBe(true);
  expect(typeDigit(t, 'Backspace')).toBe('0');
  expect(isWholeNumber('0')).toBe(false);
  expect(typeDigit('', 'Backspace')).toBe('');
});

test('sites that always need the number: exact addresses, none yet', () => {
  expect(NUMBER_SITES).toEqual([]);
  const list = ['https://listed.example'];
  expect(needsNumber('https://listed.example', list)).toBe(true);
  for (const o of ['http://listed.example', 'https://www.listed.example', 'https://listed.example.other.example'])
    expect(needsNumber(o, list)).toBe(false);
  expect(needsNumber('not an address', list)).toBe(true);
});
