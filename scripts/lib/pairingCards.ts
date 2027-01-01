/**
 * The pairing part of approval-cards-check.ts (PART=pairing): every pairing card and the sign-in sheet
 * (src/mobile/pair), at a phone's own text sizes up to 200% and under real status bars. Everything a person decides on,
 * the whole warning, and both buttons are on screen without scrolling; nothing is covered, cut off or past the top.
 *
 * Where a card truly can't fit, it must say how many things are below, keep "yes" off, and turn it on only once they
 * have been on screen. Those cases are listed, so a change that adds to them is seen.
 */
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import type { Browser, Page } from 'puppeteer';
import { HOLD_MS } from '../../src/mobile/pair/fit';
import { buildFixture } from '../../src/testing/siteLookRender';

const LONG = `${'long-name-'.repeat(5)}x.${'long-name-'.repeat(5)}x.example`;
const LONG_NAME = 'a'.repeat(40);
type Card = Record<string, unknown> & { mint?: boolean };
export const PAIRING: Record<string, Card> = {
  scan: { card: 'site', source: 'camera' },
  'scan-long': { card: 'site', source: 'camera', host: LONG },
  'scan-says-this-phone': { card: 'site', source: 'camera', ret: true, host: LONG },
  'link-return': { card: 'site', source: 'link', ret: true },
  'link-long': { card: 'site', source: 'link', host: LONG },
  'paste-long': { card: 'site', source: 'paste', host: LONG },
  number: { card: 'site', source: 'camera', nm: true },
  'number-long': { card: 'site', source: 'camera', nm: true, host: LONG },
  'number-link-long': { card: 'site', source: 'link', nm: true, host: LONG },
  cli: { card: 'cli', source: 'camera' },
  'cli-paste': { card: 'cli', source: 'paste' },
  'cli-agent': { card: 'cli', source: 'camera', agent: true },
  'cli-agent-paste': { card: 'cli', source: 'paste', agent: true },
  'cli-agent-paste-mint': { card: 'cli', source: 'paste', agent: true, mint: true },
  'localhost-number-link': { card: 'site', source: 'link', nm: true, local: true },
  'localhost-paste': { card: 'site', source: 'paste', local: true },
  'localhost-signin': { card: 'login', from: 'returnLink', local: true },
  signin: { card: 'login', from: 'camera' },
  'signin-paste-long': { card: 'login', from: 'paste', host: LONG },
  'signin-link': { card: 'login', from: 'returnLink' },
  'signin-old': { card: 'login' },
  'signin-long-name': { card: 'login', from: 'camera', name: LONG_NAME },
  'scan-long-name': { card: 'site', source: 'camera', name: LONG_NAME },
};
/** Window, and the bars the phone draws over it (status bar, home bar). */
const PHONES = [
  { w: 320, h: 568, top: 20, bottom: 0 },
  { w: 360, h: 640, top: 24, bottom: 0 },
  { w: 360, h: 640, top: 48, bottom: 24 },
  { w: 375, h: 667, top: 20, bottom: 0 },
  { w: 393, h: 852, top: 59, bottom: 34 },
  { w: 412, h: 915, top: 48, bottom: 24 },
];
const TEXT = [100, 115, 130, 150, 200];

type Seen = { problems: string[]; scrolls: boolean; level: number; below: string; off: boolean };
const look = (bars: { top: number; bottom: number }): Seen => {
  const problems: string[] = [];
  const [vw, vh] = [innerWidth, innerHeight];
  const body = document.querySelector<HTMLElement>('[data-fit-body]');
  if (document.querySelector('[data-testid="fit-cut"]')) problems.push('says that part of it is cut off');
  const card = document.querySelector<HTMLElement>('[data-fit-level]');
  if (!body || !card) return { problems: ['no card'], scrolls: false, level: -1, below: '', off: true };
  const scrolls = body.scrollHeight > body.clientHeight + 1;
  const name = (el: Element) =>
    `"${(el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40)}"`;
  const inside = (el: Element, top: number, bottom: number) => {
    const r = el.getBoundingClientRect();
    if (r.top < top - 1 || r.bottom > bottom + 1 || r.left < -0.5 || r.right > vw + 0.5)
      problems.push(`${name(el)} is out of view (${Math.round(r.top)}-${Math.round(r.bottom)} of ${top}-${bottom})`);
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (r.top >= top && r.bottom <= bottom && !(hit && (el === hit || el.contains(hit) || hit.contains(el))))
      problems.push(`${name(el)} is covered`);
  };
  const b = body.getBoundingClientRect();
  if (b.top < bars.top - 1) problems.push(`the card starts under the status bar (${Math.round(b.top)})`);
  if (!scrolls) for (const el of body.querySelectorAll('[data-must]')) inside(el, bars.top, Math.round(b.bottom));
  const buttons = [...card.querySelectorAll<HTMLElement>('button')].filter((x) => !scrolls || !body.contains(x));
  for (const x of buttons) {
    inside(x, bars.top, vh - bars.bottom);
    const r = x.getBoundingClientRect();
    if (r.height < 31 || r.width < 40) problems.push(`${name(x)} is too small to tap`);
  }
  for (const el of card.querySelectorAll<HTMLElement>('p, button, input, span')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'inline' || cs.visibility === 'hidden') continue;
    if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth) problems.push(`${name(el)} is cut off sideways`);
    if (el.matches('button, input') && el.scrollHeight > el.clientHeight + 1) problems.push(`${name(el)} is cut off`);
  }
  for (const el of card.querySelectorAll('[data-testid="pair-scope"], [data-testid="pair-tick"]'))
    if (el.getAttribute('role') !== 'checkbox' || !el.hasAttribute('aria-checked'))
      problems.push(`${name(el)} does not say whether it is ticked`);
  const yes = card.querySelector<HTMLButtonElement>('[data-testid="pair-yes"], [data-testid="pair-login-approve"]');
  if (!yes) problems.push('no yes button');
  return {
    problems,
    scrolls,
    level: Number(card.dataset.fitLevel),
    below: card.querySelector<HTMLElement>('[data-testid="fit-below"]')?.innerText ?? '',
    off: !!yes?.disabled,
  };
};

/** The person does their part: the tick, or two digits. "Yes" is then on, unless something is still below. */
const doTheirPart = (page: Page) =>
  page.evaluate(async () => {
    document.querySelector<HTMLElement>('[data-testid="pair-tick"][aria-checked="false"]')?.click();
    for (const d of ['1', '2']) {
      document.querySelector<HTMLElement>(`[data-digit="${d}"]`)?.click();
      await new Promise((r) => requestAnimationFrame(r));
    }
  });
const frame = (page: Page) =>
  page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

export const pairingChecks = async (browser: Browser, failures: string[], opts: { only?: string; shots?: string }) => {
  const dir = await buildFixture({ entry: 'pairCards' });
  if (opts.shots) mkdirSync(opts.shots, { recursive: true });
  let count = 0;
  const gated: string[] = [];
  const levels = new Map<string, number>();
  try {
    for (const phone of PHONES)
      for (const text of TEXT)
        for (const [name, { mint, ...pair }] of Object.entries(PAIRING)) {
          const where = `${name} @ ${phone.w}x${phone.h} bars ${phone.top}/${phone.bottom} ${text}%`;
          if (opts.only && !new RegExp(opts.only).test(where)) continue;
          const page = await browser.newPage();
          const say = (p: string) => failures.push(`pairing: ${where}: ${p}`);
          try {
            await page.setViewport({
              width: phone.w,
              height: phone.h,
              deviceScaleFactor: opts.shots ? 2 : 1,
              isMobile: true,
            });
            const cdp = await page.createCDPSession();
            await cdp.send(
              'Emulation.setSafeAreaInsetsOverride' as never,
              {
                insets: { top: phone.top, bottom: phone.bottom, left: 0, right: 0 },
              } as never,
            );
            await page.evaluateOnNewDocument(
              (p, t, hold) => {
                // "Yes" is held for a moment after a card appears: pairCards.test.ts checks it; here it would only add up.
                const real = window.setTimeout.bind(window) as (f: () => void, ms?: number) => number;
                window.setTimeout = ((f: () => void, ms?: number) => real(f, ms === hold ? 0 : ms)) as never;
                (window as unknown as { __SITE_THEME: unknown }).__SITE_THEME = { pair: p };
                // As a phone's own text-size setting does it: every font size grows, the window does not.
                document.addEventListener('DOMContentLoaded', () =>
                  document.documentElement.style.setProperty('-webkit-text-size-adjust', `${t}%`),
                );
              },
              { ...pair, phone: true } as never,
              text,
              HOLD_MS,
            );
            await page.goto(`file://${join(dir, 'index.html')}`);
            await page.waitForFunction(() => {
              const w = window as unknown as { __READY?: boolean; __ERROR?: string };
              if (w.__ERROR) throw new Error(w.__ERROR);
              return w.__READY;
            });
            if (mint)
              await page.evaluate(() => {
                const all = [...document.querySelectorAll<HTMLElement>('[data-testid="pair-scope"]')];
                all.find((x) => /^Mint/.test(x.getAttribute('aria-label') ?? ''))?.click();
              });
            await page.waitForSelector('[data-fit-level]:not([data-fit-held])');
            await frame(page);
            const s = await page.evaluate(look, phone);
            count++;
            levels.set(`${text}%`, Math.max(levels.get(`${text}%`) ?? 0, s.level));
            s.problems.forEach(say);
            if (opts.shots) await page.screenshot({ path: join(opts.shots, `${where.replace(/[^\w.-]+/g, '-')}.png`) });
            await doTheirPart(page);
            await frame(page);
            if (!s.scrolls) {
              if (s.below) say(`says "${s.below}" with nothing below`);
              if ((await page.evaluate(look, phone)).off) say('"yes" stays off');
              continue;
            }
            // It didn't fit: it has to say so, and wait.
            gated.push(`${where} ("${s.below.replace(/\s+/g, ' ')}")`);
            if (!/more below/i.test(s.below)) say('scrolls, and does not say what is below');
            const now = await page.evaluate(look, phone);
            if (!now.off && /^\d/.test(now.below)) say('"yes" is on before everything was on screen');
            for (let i = 0; i < 20; i++) {
              await page.evaluate(() => document.querySelector('[data-fit-body]')!.scrollBy(0, 60));
              await frame(page);
            }
            await doTheirPart(page);
            await frame(page);
            const end = await page.evaluate(look, phone);
            if (end.off || /^\d/.test(end.below)) say('"yes" stays off after everything was on screen');
          } catch (e) {
            say(String(e));
          } finally {
            await page.close();
          }
        }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${count} pairing cards measured. Furthest level by text size: ${[...levels].join(' ')}`);
  console.log(`${gated.length} do not fit and say so:${gated.map((g) => `\n  ${g}`).join('')}`);
  return gated;
};
