import { describe, expect, test } from 'bun:test';
import {
  cliHereWords,
  isOwnComputer,
  isWholeNumber,
  typeDigit,
  pairFrom,
  pairWords,
  plainName,
  shownHost,
  type PairFrom,
} from './pairWords';
import { mustPairAgain, needsNumber, NUMBER_SITES } from './numberSites';
import { storeBannedWord } from '../storeBuild';

const ret = { ret: 'https://a.example/', rid: 'r'.repeat(22) };
const all: PairFrom[] = ['camera', 'cameraOdd', 'link', 'returnLink', 'paste'];

describe('where a pairing code came from', () => {
  test('a link, with a return the wallet can use or without', () => {
    expect(pairFrom('link', ret, ret)).toBe('returnLink');
    expect(pairFrom('link', ret, null)).toBe('link'); // a return the wallet won't use
    expect(pairFrom('link', {}, null)).toBe('link');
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
        strong: from !== 'camera', // red is for the unusual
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
  test('a link: the same warning and tick with a return or without; only the colour and the place differ', () => {
    for (const phone of [true, false])
      for (const signIn of [true, false])
        for (const later of [true, false]) {
          const here = phone ? 'on this phone' : 'on this device';
          const same = {
            title: 'This link may sign in another computer as you.',
            yes: signIn ? 'Yes, sign in' : 'Yes, connect',
            stop: 'Stop',
          };
          const [ret, plain] = (['returnLink', 'link'] as const).map((f) => pairWords(f, { phone, signIn, later }));
          expect(ret).toMatchObject({
            ...same,
            strong: false,
            body: `Only go on if you just pressed Connect ${here}. If someone sent you this link, stop.`,
          });
          expect(plain).toMatchObject({ ...same, strong: true });
          expect(plain.body).toContain('or on a computer in front of you. If someone sent you this link, stop.');
          for (const w of [ret, plain]) expect(w.tick).toBe(later ? undefined : 'I just pressed Connect myself');
        }
  });
  test('a number to type takes the place of the tick', () => {
    for (const from of ['camera', 'cameraOdd', 'paste'] as const) {
      const w = pairWords(from, { ...o, number: true });
      expect(w).toMatchObject({
        yes: 'Yes, sign it in',
        stop: "There's no number in front of me",
        digits: "Type the two digits on that computer's screen",
      });
      expect(w.tick).toBeUndefined();
      expect(w.strong).toBe(from !== 'camera');
      expect(!!w.extra).toBe(from !== 'camera');
    }
  });
  test('a number to type for a link: only the one on that computer, never one this phone shows', () => {
    for (const phone of [true, false]) {
      const w = pairWords('link', { ...o, phone, number: true });
      expect(w).toEqual({
        strong: true,
        title: 'This signs in another computer as you.',
        body: `It came from a link. Only type the number on that computer's screen, in front of you. If someone sent you this link, told you a number, or a web page on this ${phone ? 'phone' : 'device'} is showing you one, stop.`,
        yes: 'Yes, sign it in',
        stop: "There's no number in front of me",
        digits: "Type the two digits on that computer's screen",
      });
    }
    expect(pairWords('link', { ...o, number: true, later: true }).title).toStartWith('This link may sign in');
  });
  test('the CLI card has the tick too; the sign-in sheet later only asks', () => {
    for (const w of [
      pairWords('camera', { ...o, cli: true }),
      pairWords('paste', { ...o, cli: true }),
      cliHereWords('paste'),
    ])
      expect(w).toMatchObject({ tick: 'That computer is in front of me', yes: 'Yes, pair it', stop: 'Stop' });
    expect(pairWords('camera', { ...o, cli: true }).strong).toBe(false);
    for (const from of all)
      for (const more of [{ later: true }, { later: true, number: true }]) {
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

test("a developer's page is always the red card, whichever way its code came", () => {
  for (const from of ['camera', 'link', 'paste', 'returnLink', 'cameraOdd'] as const)
    for (const o of [{}, { number: true }, { later: true }]) {
      const w = pairWords(from, { phone: true, signIn: true, local: true, ...o });
      expect(w.strong).toBe(true);
      expect(w.extra).toContain('not a website');
    }
  for (const o of [
    'http://localhost:3000',
    'https://localhost',
    'http://127.0.0.1:5173',
    'http://[::1]:8080',
    'http://app.localhost',
    'http://localhost.:3000',
    'http://0.0.0.0:8000',
    'http://0:8000',
    'http://[::]:8000',
    'http://127.1',
    'http://2130706433',
    'http://[::ffff:7f00:1]',
    'http://[::ffff:127.0.0.1]:3000',
    'http://[::ffff:127.255.0.9]',
    'http://[::ffff:0.0.0.0]',
  ])
    expect(isOwnComputer(o), o).toBe(true);
  for (const o of [
    'https://localhost.example.com',
    'https://127.0.0.1.example',
    'https://www.example.com',
    'http://128.0.0.1',
    'http://[::ffff:8.8.8.8]',
    'http://[::ffff:7f0:1]',
    'nonsense',
  ])
    expect(isOwnComputer(o), o).toBe(false);
});

test('a pairing from before its site was listed pairs again; one with the number, or for another site, does not', () => {
  const sites = ['https://www.example.com'];
  expect(mustPairAgain({ origin: 'https://www.example.com' }, sites)).toBe(true);
  expect(mustPairAgain({ origin: 'https://www.example.com', nm: true }, sites)).toBe(false);
  expect(mustPairAgain({ origin: 'https://example.com' }, sites)).toBe(false);
  expect(mustPairAgain({ origin: 'https://www.example.com' })).toBe(false); // the list is empty today
});
