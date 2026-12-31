import { describe, expect, test } from 'bun:test';
import { cliHereWords, isAnotherComputer, pairFrom, pairWords, plainName, shownHost, type PairFrom } from './pairWords';
import { storeBannedWord } from '../storeBuild';

const ret = { ret: 'https://a.example/', rid: 'r'.repeat(22) };
const plan = { ...ret };

describe('where a pairing code came from', () => {
  test('only a page that opened the wallet by link, with a return it can use, is on this device', () => {
    expect(pairFrom('link', ret, plan)).toBe('thisDevice');
    expect(pairFrom('link', ret, null)).toBe('link'); // a return the wallet won't use
    expect(pairFrom('link', {}, null)).toBe('link');
    expect(pairFrom('paste', ret, plan)).toBe('paste');
  });
  test('a code the camera read is another computer, also when it says it is for this phone', () => {
    expect(pairFrom('camera', {}, null)).toBe('camera');
    expect(pairFrom('camera', ret, plan)).toBe('cameraOdd');
    expect(pairFrom('camera', { ret: ret.ret }, null)).toBe('cameraOdd');
    expect(pairFrom('camera', { rid: ret.rid }, null)).toBe('cameraOdd');
  });
});

describe('the words', () => {
  const o = { phone: true, signIn: false };
  const others: PairFrom[] = ['camera', 'cameraOdd', 'link', 'paste'];
  test('another computer: what it does, when to stop, and the two buttons', () => {
    for (const from of others) {
      const w = pairWords(from, o);
      expect(isAnotherComputer(from)).toBe(true);
      expect(w.title).toBe('This signs in another computer as you.');
      expect(w.body).toBe('Only go on if that computer is in front of you. If someone sent you this code, stop.');
      expect([w.yes, w.stop]).toEqual(["Yes, it's in front of me", 'Stop']);
    }
  });
  test('stronger for anything but a plain scan, and each says why', () => {
    expect(pairWords('camera', o)).toMatchObject({ strong: false });
    expect(pairWords('camera', o).extra).toBeUndefined();
    expect(pairWords('link', o).extra).toContain('came from a link');
    expect(pairWords('paste', o).extra).toContain('was pasted');
    expect(pairWords('cameraOdd', o).extra).toContain('read from somewhere else');
    for (const from of ['link', 'paste', 'cameraOdd'] as const) expect(pairWords(from, o).strong).toBe(true);
  });
  test('a page on this device: never "another computer", still when to stop', () => {
    for (const phone of [true, false])
      for (const signIn of [true, false]) {
        const w = pairWords('thisDevice', { phone, signIn });
        expect(Object.values(w).join(' ')).not.toMatch(/computer|in front of/);
        expect(w.title).toContain(phone ? 'on this phone' : 'on this device');
        expect(w.body).toContain('If someone sent you this link, stop.');
        expect([w.yes, w.stop]).toEqual([signIn ? 'Yes, sign in' : 'Yes, connect', 'Stop']);
      }
  });
  test('the store word list passes, and nobody gets a "$"', () => {
    for (const from of [...others, 'thisDevice'] as const)
      for (const w of [pairWords(from, o), pairWords(from, { ...o, signIn: true, cli: true }), cliHereWords(from)])
        for (const t of [w.title, w.body, w.extra ?? '', w.yes, w.stop]) {
          expect(storeBannedWord(t)).toBeNull();
          expect(t).not.toContain('$');
        }
    expect(plainName(' $sam ')).toBe('sam');
    expect(plainName('sam@bwalletx.com')).toBe('sam@bwalletx.com');
  });
  test('a long address keeps its end', () => {
    expect(shownHost('www.example.com')).toBe('www.example.com');
    const long = shownHost(`www.bank.com.${'a'.repeat(200)}.example`);
    expect(long.length).toBe(48);
    expect(long).toStartWith('…');
    expect(long).toEndWith('.example');
  });
});
