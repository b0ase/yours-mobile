import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { oneOpening } from './oneOpening';

describe('one approval window at a time while it opens', () => {
  test('two calls before the window is up open one', () => {
    const o = oneOpening(3000, () => 1000);
    expect([o.begin(), o.begin(), o.begin()]).toEqual([true, false, false]);
  });
  test('once it is up, or never came up, the next one may open', () => {
    let t = 0;
    const o = oneOpening(3000, () => t);
    o.begin();
    o.end();
    expect(o.begin()).toBe(true);
    t = 2999;
    expect(o.begin()).toBe(false);
    t = 3000;
    expect(o.begin()).toBe(true);
  });
  test('background.ts opens its window through it, and says when it is up', () => {
    const bg = readFileSync(join(import.meta.dir, '..', 'background.ts'), 'utf8');
    const fn = bg.slice(bg.indexOf('const createNewPopup ='), bg.indexOf('const notifyPromptWindow ='));
    expect(fn.indexOf('if (!popupOpening.begin()) return;')).toBeGreaterThan(0);
    expect(fn.indexOf('if (!popupOpening.begin()) return;')).toBeLessThan(fn.indexOf('chrome.windows.create('));
    expect(fn.indexOf('popupOpening.end();')).toBeGreaterThan(fn.indexOf('(window) => {'));
  });
});
