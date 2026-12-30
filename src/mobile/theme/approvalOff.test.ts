import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'puppeteer';
import {
  buildFixture,
  CLOSE_CHROME_HOOK_MS,
  closeChrome,
  chromePath,
  launchChrome,
} from '../../testing/siteLookRender';
import { ACCENTS } from './accents';
import { contrast } from './colour';
import { TEXT_RATIO } from './contrastGuard';

/** A site may call itself light and still use dark colours. */
const DARK_LIGHT = {
  v: 2,
  name: 'Dusk',
  mode: 'light',
  accent: '#7FB2FF',
  bg: '#14161C',
  surface: '#1C1F27',
  text: '#F2F4F8',
};
const PAPER = { ...DARK_LIGHT, name: 'Paper', accent: '#002FA7', bg: '#F4F1EA', surface: '#FBFAF6', text: '#151311' };

type Off = { card: string; label: string; ink: string; fill: string; dashed: boolean };

/** Each button as it is painted: its words and its own ground, both through its opacity onto the panel behind. */
const read = (page: Page): Promise<Off[]> =>
  page.evaluate(() => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    type C = [number, number, number, number];
    const rgba = (s: string): C => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = s;
      ctx.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (top: C, under: C, o = 1): C => {
      const a = top[3] * o;
      return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a)).concat(1) as C;
    };
    const hex = (c: C) =>
      '#' +
      c
        .slice(0, 3)
        .map((x) => Math.round(x).toString(16).padStart(2, '0'))
        .join('');
    return [...document.querySelectorAll<HTMLElement>("[data-testid='approval-choices'] button")].map((b) => {
      const panel = rgba(getComputedStyle(b.closest("[data-testid='approval-choices']")!).backgroundColor);
      const s = getComputedStyle(b);
      const fill = over(rgba(s.backgroundColor), panel);
      const o = Number(s.opacity);
      return {
        card: b.closest<HTMLElement>('[data-card]')!.dataset.card!,
        label: b.textContent!.trim(),
        ink: hex(over(over(rgba(s.color), fill), panel, o)),
        fill: hex(over(fill, panel, o)),
        dashed: s.outlineStyle === 'dashed' && parseFloat(s.outlineWidth) >= 1,
      };
    });
  });

describe.skipIf(!chromePath())('approval card buttons that are off', () => {
  let browser: Browser | null = null;
  let page: Page;
  beforeAll(async () => {
    const dir = await buildFixture({ entry: 'approvalOff' });
    browser = await launchChrome();
    page = await browser!.newPage();
    await page.setViewport({ width: 820, height: 540 });
    await page.goto('file://' + join(dir, 'index.html'));
    await page.waitForFunction(() => (window as unknown as { __READY?: boolean }).__READY, { timeout: 60_000 });
  }, 180_000);
  afterAll(() => closeChrome(browser), CLOSE_CHROME_HOOK_MS);

  const wear = async (pack: string | null, site?: Record<string, unknown>) => {
    await page.evaluate(
      (p, s) => (window as unknown as { __wear: (a: unknown, b: unknown) => void }).__wear(p, s),
      pack,
      site,
    );
    // SHOTS=/some/folder: pictures of it.
    if (!process.env.SHOTS) return;
    mkdirSync(process.env.SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.SHOTS, `${pack ?? site?.name ?? 'gold'}.png`) as `${string}.png` });
  };
  const weak = (name: string, bs: Off[]) =>
    bs
      .filter((b) => contrast(b.ink, b.fill) < TEXT_RATIO)
      .map((b) => `${name}: ${b.card} "${b.label}" ${b.ink} on ${b.fill} = ${contrast(b.ink, b.fill).toFixed(2)}`);

  test('the careful card’s red main button reads while it is off, in every built-in theme and any site’s', async () => {
    const bad: string[] = [];
    const worn = [
      ...ACCENTS.filter((a) => a.id !== 'custom').map((a) => [a.id, undefined] as const),
      ...[DARK_LIGHT, PAPER].map((s) => [null, s] as const),
    ];
    for (const [pack, site] of worn) {
      await wear(pack, site);
      const main = (await read(page)).filter((b) => b.card === 'red-off' && b.label === 'Not now');
      expect(main.length).toBe(1);
      bad.push(...weak(pack ?? site!.name, main));
    }
    expect(bad).toEqual([]);
  }, 120_000);

  test('light themes: every button that is off reads, and is dashed; one that is on is not', async () => {
    const bad: string[] = [];
    const worn = [
      ...ACCENTS.filter((a) => a.kind === 'theme' && a.scheme === 'light').map((a) => [a.id, undefined] as const),
      ...[DARK_LIGHT, PAPER].map((s) => [null, s] as const),
    ];
    for (const [pack, site] of worn) {
      const name = pack ?? site!.name;
      await wear(pack, site);
      const all = await read(page);
      const off = all.filter((b) => b.card.endsWith('-off'));
      expect(off.length).toBe(6);
      bad.push(...weak(name, off));
      for (const b of all)
        if (b.dashed !== b.card.endsWith('-off')) bad.push(`${name}: ${b.card} "${b.label}" dashed ${b.dashed}`);
    }
    expect(bad).toEqual([]);
  }, 120_000);
});
