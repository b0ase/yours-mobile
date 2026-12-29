import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SheetPage } from './sheetPage';

const rig = (answers: (unknown | Error)[], loading: boolean[] = []) => {
  let sheet: { tabId: number; token: string } | undefined = { tabId: 1, token: 'a' };
  const gone: number[] = [];
  const later: (() => void)[] = [];
  const asked: string[] = [];
  const page = new SheetPage({
    sheet: () => sheet,
    ask: async (_t, token) => {
      asked.push(token);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    },
    loading: async () => loading.shift() ?? false,
    gone: (t) => gone.push(t),
    later: (fn) => later.push(fn),
  });
  return { page, gone, later, asked, set: (s: typeof sheet) => (sheet = s) };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the page under a sheet', () => {
  test('changed its own address, or a frame in it moved: it still has the sheet, so nothing ends', async () => {
    const r = rig([{ there: true }]);
    await r.page.check(1);
    expect(r.gone).toEqual([]);
    expect(r.later).toEqual([]);
  });
  test('loaded again: a new page has no sheet, and one that has gone can’t answer', async () => {
    for (const a of [{ there: false }, undefined, new Error('Receiving end does not exist')]) {
      const r = rig([a]);
      await r.page.check(1);
      expect(r.gone).toEqual([1]);
    }
  });
  test('the old page still answers as the new one starts: asked again until the tab has loaded', async () => {
    const r = rig([{ there: true }, { there: false }], [true]);
    await r.page.check(1);
    expect(r.gone).toEqual([]);
    r.later[0]();
    await tick();
    expect(r.gone).toEqual([1]);
  });
  test('told again while an answer is on its way: asked once more', async () => {
    const r = rig([{ there: true }, { there: false }]);
    await Promise.all([r.page.check(1), r.page.check(1)]);
    expect(r.asked).toEqual(['a']);
    expect(r.later).toHaveLength(1);
  });
  test('another tab, no sheet, or a sheet that was answered meanwhile', async () => {
    const r = rig([{ there: false }]);
    await r.page.check(2);
    expect(r.asked).toEqual([]);
    const p = r.page.check(1);
    r.set({ tabId: 1, token: 'b' });
    await p;
    expect(r.gone).toEqual([]);
    r.set(undefined);
    await r.page.check(1);
    expect(r.asked).toEqual(['a']);
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');
  test('a tab that says "loading" for the same site ends nothing by itself', () => {
    const bg = src('background.ts');
    const at = bg.indexOf('chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {');
    const body = bg.slice(at, bg.indexOf('const nav = siteAfterNavigation(', at));
    expect(body).toContain('if (left) pageGone(tabId, true);');
    expect(body).toContain('sheetPage.check(tabId)');
    expect(body).not.toContain('pageGone(tabId, left)');
  });
  test('only the top page answers, for the very sheet it was given', () => {
    const cs = src('content.ts');
    expect(cs).toContain('there: !!sheetHost?.isConnected && msg.token === sheetToken');
  });
});
