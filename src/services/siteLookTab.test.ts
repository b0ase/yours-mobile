import { describe, expect, test } from 'bun:test';
import { siteOfTab, SiteLook, type FrontTab, type Look } from './siteLookTab';
import { siteIsOff, withSiteNews } from './siteNews';

const RED = 'https://red.test/a';
const BLUE = 'https://blue.test/';
const later = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const none = { theme: null, origin: null, path: null };
const red = { theme: null, origin: 'https://red.test', path: '/a' };

/** A browser with one window: which tab is in front, who is connected, and what the wallet's pages were told. */
const world = (over: { waitMs?: number; askMs?: number } = {}) => {
  const w = {
    front: { id: 1, url: RED } as FrontTab,
    connected: new Set(['red.test']),
    open: true,
    asked: [] as number[],
    told: [] as Look<string>[],
    checks: [] as string[],
    /** How long each site takes to look up. */
    slow: {} as Record<string, number>,
    onAsk: (_id: number) => {},
  };
  const look = new SiteLook<string>({
    front: async () => w.front,
    watched: () => w.open,
    connected: async (s) => {
      w.checks.push(s);
      if (w.slow[s]) await later(w.slow[s]);
      return w.connected.has(s);
    },
    ask: async (id) => {
      w.asked.push(id);
      w.onAsk(id);
    },
    show: (l) => w.told.push(l),
    waitMs: over.waitMs ?? 20,
    askMs: over.askMs ?? 5,
  });
  return { w, look, last: () => w.told[w.told.length - 1] };
};

describe('siteOfTab', () => {
  test('a secure page: its origin, path and the name its permissions are kept under', () => {
    expect(siteOfTab('https://red.test/a?b#c')).toEqual({ origin: 'https://red.test', path: '/a', site: 'red.test' });
    expect(siteOfTab('https://red.test:8443/')?.site).toBe('red.test:8443');
  });
  test('nothing else has one, this computer’s own http pages included', () => {
    for (const u of [
      'http://red.test/',
      'http://localhost:3000/',
      'chrome://settings',
      'file:///a',
      'about:blank',
      'x',
      '',
      undefined,
    ])
      expect(siteOfTab(u)).toBeNull();
  });
});

describe('a page that has said nothing', () => {
  test('its site is connected: the panel wears it, and the page is asked for its pack', async () => {
    const { w, look, last } = world();
    await look.push(true);
    expect(last()).toEqual(red);
    expect(w.asked).toEqual([1]);
  });
  test('not connected (never, signed out, blocked or lapsed): the person’s own, and the page is not asked', async () => {
    const { w, look, last } = world();
    w.connected.clear();
    await look.push(true);
    expect(last()).toEqual(none);
    expect(w.asked).toEqual([]);
  });
  test('http, or no address: nothing is looked up', async () => {
    const { w, look, last } = world();
    for (const url of ['http://red.test/', undefined]) {
      w.front = { id: 1, url };
      await look.push(true);
      expect(last()).toEqual(none);
    }
    expect(w.checks).toEqual([]);
  });
  test('no wallet page open: nothing is looked up or asked', async () => {
    const { w, look } = world();
    w.open = false;
    await look.push();
    expect([w.checks, w.asked]).toEqual([[], []]);
  });
  test('the pack it names comes with its answer, with nothing worn in between', async () => {
    const { w, look } = world({ askMs: 50, waitMs: 100 });
    w.onAsk = (id) => look.announced(id, { ...red, theme: 'white' }, true);
    await look.push(true);
    await later(20);
    expect(w.told).toEqual([{ ...red, theme: 'white' }]);
  });
  test('a lookup that fails is a no', async () => {
    const told: unknown[] = [];
    const look = new SiteLook<string>({
      front: async () => ({ id: 1, url: RED }),
      watched: () => true,
      connected: async () => Promise.reject(new Error('locked')),
      ask: async () => undefined,
      show: (l) => told.push(l),
    });
    await look.push(true);
    expect(told).toEqual([none]);
  });
});

describe('a page that announced itself is worn only while its site is connected', () => {
  const pack = { ...red, theme: 'white' };
  test('one that was never let in, and only asked for the version: the person’s own', async () => {
    const { w, look, last } = world();
    w.connected.clear();
    look.announced(1, pack, false);
    await later();
    expect([last(), w.checks]).toEqual([none, ['red.test']]);
  });
  test('it is let in, then blocked, then a day goes by: looked up each time', async () => {
    const { w, look, last } = world();
    w.connected.clear();
    look.announced(1, pack, false);
    await later();
    w.connected.add('red.test');
    await look.push();
    expect(last()).toEqual(pack);
    w.connected.clear();
    await look.push();
    expect(last()).toEqual(none);
  });
  test('this computer’s own http page may, once connected; any other http page can’t', async () => {
    const { w, look, last } = world();
    w.connected.add('localhost:3000');
    w.front = { id: 1, url: 'http://localhost:3000/' };
    look.announced(1, { theme: null, origin: 'http://localhost:3000', path: '/' }, false);
    await later();
    expect(last()?.origin).toBe('http://localhost:3000');
    w.front = { id: 1, url: 'http://red.test/' };
    look.announced(1, { theme: 'white', origin: 'http://red.test', path: '/' }, false);
    await later();
    expect(last()).toEqual(none);
  });
  test('a slow look-up of the site already on: it stays on meanwhile; for another account it doesn’t', async () => {
    const { w, look } = world({ waitMs: 5 });
    await look.push(true);
    w.slow['red.test'] = 25;
    await look.push();
    expect(w.told).toEqual([red]);
    look.otherAccount();
    await later(50);
    expect(w.told).toEqual([red, none, red]);
  });
  test('a page nobody asked can’t say it was asked', async () => {
    const { w, look } = world();
    look.announced(1, pack, true);
    await later();
    expect(w.told).toEqual([]);
  });
});

describe('signing out puts the person’s own back at once', () => {
  test('with a lookup on its way, and after it', async () => {
    const { w, look, last } = world({ waitMs: 50 });
    w.slow['red.test'] = 15;
    const looking = look.push(true);
    await later(2);
    look.signedOut(1); // the store would still say "connected"
    await later();
    expect(last()).toEqual(none);
    await looking;
    await later(30);
    expect(last()).toEqual(none);
    expect(w.asked).toEqual([]);
  });
  test('a page that had announced itself: off, and not looked up again until it calls or loads', async () => {
    const { w, look, last } = world();
    look.announced(1, red, false);
    await later();
    expect(last()).toEqual(red);
    look.signedOut(1);
    await later();
    await look.push(true);
    look.announced(1, red, true); // an answer that was on its way
    await later();
    expect([last(), w.checks.length]).toEqual([none, 1]); // the once, when it announced itself
    look.announced(1, red, false);
    await later();
    expect(last()).toEqual(red);
  });
});

describe('the person changes tab while one is looked up', () => {
  test('the old answer never paints the new tab', async () => {
    const { w, look } = world({ waitMs: 100 });
    w.slow['red.test'] = 30;
    const first = look.push(true);
    await later(2);
    w.front = { id: 2, url: 'https://plain.test/' };
    await look.push();
    await first;
    await later(40);
    expect(w.told).toEqual([none]);
  });
  test('nor when Chrome has moved on and not said so yet', async () => {
    const { w, look } = world({ waitMs: 100 });
    w.slow['red.test'] = 10;
    const first = look.push(true);
    await later(2);
    w.front = { id: 1, url: BLUE };
    await first;
    expect(w.told).toEqual([]);
  });
  test('a slow lookup: the last tab’s look doesn’t stay on this one meanwhile', async () => {
    const { w, look } = world({ waitMs: 5 });
    await look.push(true);
    w.connected.add('blue.test');
    w.slow['blue.test'] = 40;
    w.front = { id: 2, url: BLUE };
    await look.push();
    expect(w.told).toEqual([red, none, { theme: null, origin: 'https://blue.test', path: '/' }]);
  });
  test('a page that had just opened is told, even when a tab change overtook it', async () => {
    const { w, look } = world();
    await look.push(true);
    const n = w.told.length;
    await Promise.all([look.push(true), look.push()]);
    expect(w.told.length).toBe(n + 1);
  });
});

describe('a site whose look was taken off stays off until it is let in again', () => {
  test('by its last news', () => {
    const off = withSiteNews(undefined, 'red.test', 'off');
    expect([siteIsOff(undefined, 'red.test'), siteIsOff(off, 'red.test'), siteIsOff(off, 'blue.test')]).toEqual([
      false,
      true,
      false,
    ]);
    expect(siteIsOff(withSiteNews(off, 'red.test', 'on'), 'red.test')).toBe(false);
  });
});
