/** Two copies of the real code over one stored list, with the browser's storage event (testing/notifyPages.ts). */
import { beforeAll, describe, expect, test } from 'bun:test';
import { walletPages, type NotifyPage } from '../../testing/notifyPages';
import type { NotifyItem } from './notify';

// Building the page's code takes a few seconds the first time, on a slow machine.
beforeAll(async () => void (await walletPages()), 60_000);

const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));
let at = 1_000;
const chat = (id: string, more: Partial<NotifyItem> = {}): NotifyItem => ({
  id,
  kind: 'chat',
  title: id,
  body: '',
  at: ++at,
  read: false,
  ...more,
});
const ids = (p: NotifyPage) =>
  p
    .getItems()
    .map((i) => i.id)
    .sort();
const unread = (p: NotifyPage) => p.getItems().filter((i) => !i.read).length;
const background = () => {
  const kept: Record<string, unknown> = {};
  const heard = new Set<(c: Record<string, unknown>) => void>();
  return {
    local: {
      get: async (k: string) => ({ [k]: structuredClone(kept[k]) }),
      set: async (i: Record<string, unknown>) => {
        Object.assign(kept, structuredClone(i));
        for (const f of [...heard]) f(i);
      },
    },
    onChanged: {
      addListener: (f: (c: Record<string, unknown>) => void) => void heard.add(f),
      removeListener: (f: (c: Record<string, unknown>) => void) => void heard.delete(f),
    },
  };
};
const note = (originator: string, account = 'A') => ({
  account,
  originator,
  app: 'bWriterX',
  what: 'a document',
  at: 1,
});

describe('two open pages of one wallet', () => {
  test('a page hears of what the other added, read and cleared, and draws it', async () => {
    const { open } = await walletPages();
    const [panel, tab] = [open(), open()];
    let drawn = 0;
    tab.subscribeItems(() => drawn++);
    panel.pushItems([chat('one'), chat('two')]);
    expect(ids(tab)).toEqual([]);
    await settle();
    expect([ids(tab), unread(tab), drawn]).toEqual([['one', 'two'], 2, 1]);
    panel.readAll(['one']);
    await settle();
    expect(unread(tab)).toBe(1);
    tab.clearItems(['one']);
    await settle();
    expect([ids(panel), unread(panel)]).toEqual([['two'], 1]);
  });

  test('both hear of the same payment: it is there once', async () => {
    const { open } = await walletPages();
    const [a, b] = [open(), open()];
    expect(a.pushItems([chat('pay')])).toHaveLength(1);
    expect(b.pushItems([chat('pay')])).toHaveLength(0);
    await settle();
    expect([ids(a), ids(b)]).toEqual([['pay'], ['pay']]);
  });

  test('Mark all read and Clear leave alone what this page has not shown yet', async () => {
    for (const act of ['readAll', 'clearItems'] as const) {
      const { open } = await walletPages();
      const [a, b] = [open(), open()];
      a.pushItems([chat('seen')]);
      await settle();
      const shown = ids(b);
      a.pushItems([chat('just came')]);
      // Before b has heard of it.
      b[act](shown);
      await settle();
      for (const p of [a, b]) {
        expect(p.getItems().find((i) => i.id === 'just came')).toMatchObject({ read: false });
        const seen = p.getItems().find((i) => i.id === 'seen');
        expect(act === 'readAll' ? seen?.read : seen).toBe(act === 'readAll' ? true : undefined);
      }
    }
  });

  test('storage full: neither page loses the other’s, what was read stays read, what was cleared stays cleared', async () => {
    const { open, disk } = await walletPages();
    const [a, b] = [open(), open()];
    a.pushItems([chat('old'), chat('gone'), chat('read')]);
    await settle();
    disk.full = true;
    a.pushItems([chat('from a')]);
    a.clearItems(['gone']);
    a.readAll(['read']);
    b.pushItems([chat('from b')]);
    expect(ids(a)).toEqual(['from a', 'old', 'read']);
    disk.full = false;
    b.pushItems([chat('later b')]); // b saves first, without knowing of a's
    await settle();
    expect(ids(a)).toEqual(['from a', 'from b', 'later b', 'old', 'read']);
    a.pushItems([chat('later a')]);
    await settle();
    for (const p of [a, b]) {
      expect(ids(p)).toEqual(['from a', 'from b', 'later a', 'later b', 'old', 'read']);
      expect(p.getItems().find((i) => i.id === 'read')?.read).toBe(true);
    }
    // Saved is saved: a change made since isn't undone by an old one.
    b.clearItems(['from a']);
    await settle();
    a.pushItems([chat('last')]);
    expect(ids(a)).not.toContain('from a');
  });

  test('many at once from both, with storage failing now and then: all there, once', async () => {
    const { open, disk } = await walletPages();
    const pages = [open(), open()];
    const want: string[] = [];
    for (let i = 0; i < 180; i++) {
      disk.full = i % 7 === 3;
      want.push(`n${i}`);
      pages[i % 2].pushItems([chat(`n${i}`)]);
      if (i % 5 === 0) await settle(2);
    }
    disk.full = false;
    pages.forEach((p, i) => p.pushItems([chat(`end${i}`)]));
    await settle();
    for (const p of pages) expect(ids(p)).toEqual([...want, 'end0', 'end1'].sort());
  });
});

describe('the note about a new connection, with two pages open', () => {
  const start = (p: NotifyPage, bg: ReturnType<typeof background>, said: string[]) =>
    p.startOpenedNotices(bg, 'A', (t) => said.push(t));

  test('two pages in sight: said once, by one of them', async () => {
    const { open } = await walletPages();
    const bg = background();
    const [a, b] = [open(), open()];
    const said: string[] = [];
    for (const p of [a, b]) start(p, bg, said);
    for (const o of ['x', 'y']) await a.noteOpened(bg.local, note(o));
    await settle(60);
    expect(said).toHaveLength(2);
    expect([unread(a), unread(b)]).toEqual([2, 2]);
  });

  test('one hidden, one in sight: the one in sight says it, whichever stored it', async () => {
    for (const first of [0, 1]) {
      const { open } = await walletPages();
      const bg = background();
      const pages = [open(false), open(true)];
      const said: string[][] = [[], []];
      start(pages[first], bg, said[first]);
      start(pages[1 - first], bg, said[1 - first]);
      await pages[0].noteOpened(bg.local, note('x'));
      await settle(60);
      expect(said.map((s) => s.length)).toEqual([0, 1]);
    }
  });

  test('none in sight: unread in the list, and said once when one is', async () => {
    const { open } = await walletPages();
    const bg = background();
    const [a, b] = [open(false), open(false)];
    const said: string[] = [];
    for (const p of [a, b]) start(p, bg, said);
    await a.noteOpened(bg.local, note('x'));
    await settle(60);
    expect([said.length, unread(a), unread(b)]).toEqual([0, 1, 1]);
    b.see(true);
    a.see(true);
    await settle(60);
    expect(said).toHaveLength(1);
    // Opened later, a third page has nothing to add.
    start(open(), bg, said);
    await settle(60);
    expect(said).toHaveLength(1);
  });

  test('a page that still sees the list as it was a moment ago doesn’t say it again', async () => {
    const { open, kept } = await walletPages();
    const bg = background();
    const said: string[] = [];
    const [a, b] = [open(false), open(false)];
    for (const p of [a, b]) start(p, bg, said);
    await a.noteOpened(bg.local, note('x'));
    await settle();
    const old = kept.get('bwallet.notify.items')!;
    a.see(true);
    await settle();
    expect(said).toHaveLength(1);
    // As another process may still see it: unsaid.
    kept.set('bwallet.notify.items', old);
    b.see(true);
    await settle();
    expect(said).toHaveLength(1);
    expect(b.getItems()).toMatchObject([{ read: false }]);
  });

  test('what was said can’t be read or written: said all the same', async () => {
    const { open } = await walletPages();
    const bg = background();
    const { get, set } = bg.local;
    bg.local.get = async (k) => {
      if (k === 'bwx-opened-said-v1') throw new Error('no');
      return get(k);
    };
    bg.local.set = async (i) => {
      if ('bwx-opened-said-v1' in i) throw new Error('no');
      return set(i);
    };
    const p = open();
    const said: string[] = [];
    start(p, bg, said);
    await p.noteOpened(bg.local, note('x'));
    await settle();
    p.see(true);
    await settle();
    expect(said).toHaveLength(1);
  });

  test('read in the list before any page could say it: not said', async () => {
    const { open } = await walletPages();
    const bg = background();
    const p = open(false);
    const said: string[] = [];
    start(p, bg, said);
    await p.noteOpened(bg.local, note('x'));
    await settle();
    p.readAll(ids(p));
    p.see(true);
    await settle();
    expect(said).toEqual([]);
  });

  test('notes that keep coming while others are being said are all said', async () => {
    const { open } = await walletPages();
    const bg = background();
    const [a, b] = [open(false), open(true)];
    const said: string[] = [];
    for (const p of [a, b]) start(p, bg, said);
    for (let i = 0; i < 40; i++) {
      await a.noteOpened(bg.local, note(`n${i}`));
      if (i % 6 === 0) await settle(2);
    }
    await settle(80);
    expect(said).toHaveLength(40);
    expect(a.getItems().some((i) => i.unsaid)).toBe(false);
  });

  test('saying it fails: it is tried again when something happens, not over and over', async () => {
    const { open } = await walletPages();
    const bg = background();
    const p = open();
    let tries = 0;
    p.startOpenedNotices(bg, 'A', () => {
      if (++tries < 3) throw new Error('no screen');
    });
    await p.noteOpened(bg.local, note('x'));
    await settle(60);
    expect(tries).toBeLessThan(3);
    for (let i = 0; i < 4; i++) {
      p.see(true);
      await settle();
    }
    expect(tries).toBe(3);
    expect(p.getItems()).toMatchObject([{ read: false }]);
  });

  test('closed before it was said: the next page says it', async () => {
    const { open } = await walletPages();
    const bg = background();
    const first = open(false);
    const stop = start(first, bg, []);
    await first.noteOpened(bg.local, note('x'));
    await settle();
    stop();
    const said: string[] = [];
    start(open(), bg, said);
    await settle(60);
    expect(said).toHaveLength(1);
  });
});
