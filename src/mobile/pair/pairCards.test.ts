import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Browser, Page } from 'puppeteer';
import {
  buildFixture,
  chromePath,
  CLOSE_CHROME_HOOK_MS,
  closeChrome,
  launchChrome,
  measure,
  openView,
} from '../../testing/siteLookRender';

/**
 * RB's rule for approvals: one card, everything on it visible with no scrolling, from 360 x 640 up. Draws the real cards
 * in headless Chrome with the app's stylesheets. Skipped when no Chrome is installed (nothing is downloaded).
 */
const LONG = `${'long-name-'.repeat(5)}x.${'long-name-'.repeat(5)}x.example`;
const CARDS: Record<string, Record<string, unknown>> = {
  'a scanned code': { card: 'site', source: 'camera' },
  'a scanned code, long address': { card: 'site', source: 'camera', host: LONG },
  'a scanned code that says it is for this phone': { card: 'site', source: 'camera', ret: true, host: LONG },
  'a link that asks for a return': { card: 'site', source: 'link', ret: true, host: LONG },
  'any other link, long address': { card: 'site', source: 'link', host: LONG },
  'a pasted code, long address': { card: 'site', source: 'paste', host: LONG },
  'with a number': { card: 'site', source: 'camera', nm: true },
  'with a number, from a link, long address': { card: 'site', source: 'link', nm: true, host: LONG },
  'the same in the phone app': { card: 'site', source: 'link', nm: true, host: LONG, phone: true },
  "a developer's page": { card: 'site', source: 'camera', local: true },
  "a developer's page, from a link": { card: 'site', source: 'link', ret: true, local: true },
  "a developer's page, with a number, in the phone app": {
    card: 'site',
    source: 'link',
    nm: true,
    local: true,
    phone: true,
  },
  "a developer's page, the sign-in sheet": { card: 'login', from: 'returnLink', local: true },
  'a confirmed address': { card: 'site', source: 'camera', proven: true },
  'the CLI, an ordinary account': { card: 'cli', source: 'camera' },
  'the CLI, an ordinary account, pasted': { card: 'cli', source: 'paste' },
  'the CLI, an agent account': { card: 'cli', source: 'camera', agent: true },
  'the CLI, an agent account, pasted': { card: 'cli', source: 'paste', agent: true },
  'the sign-in sheet': { card: 'login', from: 'camera' },
  'the sign-in sheet, pasted, long address': { card: 'login', from: 'paste', host: LONG },
  'the sign-in sheet, from a link': { card: 'login', from: 'returnLink' },
};
const SIZES = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

/** Every piece of text and every control that isn't fully on screen without scrolling. */
const hidden = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('p, button, input, [data-testid]')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const name = (el.textContent || el.getAttribute('aria-label') || el.tagName).slice(0, 60);
      if (r.top < -0.5 || r.left < -0.5 || r.bottom > innerHeight + 0.5 || r.right > innerWidth + 0.5)
        out.push(`off screen: ${name}`);
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (!/auto|scroll|hidden/.test(getComputedStyle(p).overflowY)) continue;
        const b = p.getBoundingClientRect();
        if (r.bottom > b.bottom + 0.5 || r.top < b.top - 0.5) out.push(`needs scrolling: ${name}`);
      }
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) out.push(`cut off: ${name}`);
    }
    return out;
  });

describe.skipIf(!chromePath())('pairing cards, drawn', () => {
  let browser: Browser | null = null;
  let dir = '';
  beforeAll(async () => {
    dir = await buildFixture({ entry: 'pairCards' });
    browser = await launchChrome();
  }, 180_000);
  afterAll(() => closeChrome(browser), CLOSE_CHROME_HOOK_MS);

  const open = (pair: Record<string, unknown>, size = SIZES[0], pack?: string) =>
    openView(browser as Browser, dir, { theme: null, identityPubKey: '', pair, pack }, size);
  /** The card on screen has been there long enough for "yes" to come on. */
  const settled = async (page: Page) => void (await page.waitForSelector('[data-fit-level]:not([data-fit-held])'));
  const openSettled = async (...a: Parameters<typeof open>) => {
    const page = await open(...a);
    await settled(page);
    return page;
  };

  for (const [name, pair] of Object.entries(CARDS))
    test(`${name}: nothing needs scrolling`, async () => {
      for (const size of SIZES) {
        const page = await open(pair, size);
        expect({ size, hidden: await hidden(page) }).toEqual({ size, hidden: [] });
        await page.close();
      }
    }, 120_000);

  const sent = (page: Page) => page.evaluate(() => (window as unknown as { __SENT: string[] }).__SENT);
  const closed = (page: Page) =>
    page.waitForFunction(() => (window as unknown as { __SENT: string[] }).__SENT.at(-1) === 'closed');
  const yesOff = (page: Page) => page.$eval('[data-testid="pair-yes"]', (b) => b.hasAttribute('disabled'));
  const says = (page: Page, text: string) =>
    page.waitForFunction((t: string) => document.body.innerText.includes(t), {}, text);
  const numberOf = async (page: Page) => {
    await page.waitForFunction(() => !!(window as unknown as { __NUMBER?: string }).__NUMBER);
    return page.evaluate(() => (window as unknown as { __NUMBER: string }).__NUMBER);
  };

  for (const pack of [undefined, 'white', 'nautical', 'cyber'])
    test(`the button that is off can still be read (${pack ?? 'gold'})`, async () => {
      const page = await openSettled({ card: 'site', source: 'camera' }, SIZES[0], pack);
      expect(await yesOff(page)).toBe(true);
      const [off] = await measure(page, [{ name: 'off', kind: 'text', select: '[data-testid="pair-yes"]' }]);
      expect(off.ratio).toBeGreaterThanOrEqual(4.5);
      await page.click('[data-testid="pair-tick"]');
      const [on] = await measure(page, [{ name: 'on', kind: 'text', select: '[data-testid="pair-yes"]' }]);
      expect(on.ratio).toBeGreaterThanOrEqual(4.5);
      expect(on.bg).not.toBe(off.bg);
      await page.close();
    }, 60_000);

  test('a confirmed address has nothing doubtful beside it; an unconfirmed one says so once', async () => {
    const text = async (proven: boolean) => {
      const page = await openSettled({ card: 'site', source: 'camera', proven });
      const t = await page.evaluate(() => document.body.innerText);
      await page.close();
      return t;
    };
    expect(await text(true)).toMatch(/Connect to\s+www\.example\.com/);
    expect(await text(true)).not.toMatch(/claims/);
    expect(await text(false)).toMatch(/Connect to a site that claims to be\s+www\.example\.com\s+as sam/);
  }, 60_000);

  test('the CLI, and a link that asks for a return: the same tick before the button', async () => {
    for (const pair of [
      { card: 'cli', source: 'camera', agent: true },
      { card: 'site', source: 'link', ret: true },
    ]) {
      const page = await openSettled(pair);
      expect(await yesOff(page)).toBe(true);
      await page.click('[data-testid="pair-tick"]');
      expect(await yesOff(page)).toBe(false);
      await page.close();
    }
  }, 60_000);

  test('without a number: the button waits for the tick, and Stop tells the site', async () => {
    const page = await openSettled({ card: 'site', source: 'camera' });
    expect(JSON.parse((await sent(page))[0])).not.toHaveProperty('nm');
    expect(await yesOff(page)).toBe(true);
    await page.click('[data-testid="pair-tick"]');
    expect(await yesOff(page)).toBe(false);
    await page.click('[data-testid="pair-stop"]');
    await closed(page);
    expect((await sent(page)).length).toBe(3); // hello, the sealed close, the socket
    await page.close();
  }, 60_000);

  test('with a number: the button waits for two digits; the right ones connect', async () => {
    const page = await openSettled({ card: 'site', source: 'camera', nm: true });
    expect(JSON.parse((await sent(page))[0])).toMatchObject({ nm: 1 });
    expect(await page.$('[data-testid="pair-code"]')).toBeNull();
    const n = await numberOf(page);
    expect(await yesOff(page)).toBe(true);
    await page.click(`[data-digit="${n[0]}"]`);
    expect(await yesOff(page)).toBe(true);
    await page.click(`[data-digit="${n[1]}"]`);
    await page.click('[aria-label="Delete the last digit"]');
    expect(await yesOff(page)).toBe(true);
    await page.keyboard.press(n[1] as never); // a computer's keyboard works too
    expect(await yesOff(page)).toBe(false);
    await page.click('[data-testid="pair-yes"]');
    await says(page, 'Connected to a site that claims to be');
    await page.close();
  }, 60_000);

  test('a wrong number ends it, and nothing is stored', async () => {
    const page = await openSettled({ card: 'site', source: 'camera', nm: true });
    const wrong = String((Number(await numberOf(page)) + 1) % 100).padStart(2, '0');
    for (const d of wrong) await page.click(`[data-digit="${d}"]`);
    await page.click('[data-testid="pair-yes"]');
    await says(page, "That wasn't the number");
    await closed(page);
    expect(await page.evaluate(() => localStorage.getItem('bwallet.pair.sessions'))).toBeNull();
    await page.close();
  }, 60_000);

  test('"There\'s no number in front of me" ends it and says so', async () => {
    const page = await openSettled({ card: 'site', source: 'camera', nm: true });
    await page.click('[data-testid="pair-stop"]');
    await page.waitForSelector('[data-testid="pair-stopped"]');
    await closed(page);
    await page.close();
  }, 60_000);

  /* ---------- one sign-in after another ---------- */
  const SECOND = `${'long-name-'.repeat(5)}x.${'long-name-'.repeat(4)}x.second.example`;
  const TWO = { card: 'login', from: 'paste', queue: [SECOND] };
  const YES = '[data-testid="pair-login-approve"]';
  const loginOff = (page: Page) => page.$eval(YES, (b) => b.hasAttribute('disabled'));
  const answers = (page: Page) => page.evaluate(() => (window as unknown as { __ANSWERS: string[] }).__ANSWERS);
  const title = (page: Page) => page.$eval('[data-testid="pair-login-title"]', (t) => t.textContent ?? '');
  const readToTheEnd = async (page: Page) => {
    for (let i = 0; i < 12; i++) {
      await page.$eval('[data-fit-body]', (b) => b.scrollBy(0, 40));
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
  };

  test('the second site has to be read too, whatever was read of the first', async () => {
    const page = await openSettled(TWO, { width: 320, height: 230 }); // neither card fits in this
    expect(await loginOff(page)).toBe(true);
    await readToTheEnd(page);
    expect(await loginOff(page)).toBe(false);
    await page.click(YES);
    await settled(page);
    expect(await title(page)).toContain('second.example');
    expect(await loginOff(page)).toBe(true);
    expect(await page.$eval('[data-testid="fit-below"]', (b) => b.textContent)).toMatch(/^\d more below/);
    await readToTheEnd(page);
    expect(await loginOff(page)).toBe(false);
    await page.click(YES);
    expect(await answers(page)).toEqual(['www.example.com: yes', `${SECOND}: yes`]);
    await page.close();
  }, 60_000);

  test('a double tap answers one site, not the one behind it', async () => {
    const page = await openSettled(TWO);
    const { x, y } = (await (await page.$(YES))!.clickablePoint()) as { x: number; y: number };
    for (let i = 0; i < 4; i++) await page.mouse.click(x, y);
    expect(await answers(page)).toEqual(['www.example.com: yes']);
    expect(await title(page)).toContain('second.example');
    expect(await page.$eval('[role="status"]', (s) => s.textContent)).toBe('');
    await settled(page);
    expect(await loginOff(page)).toBe(false);
    expect(await page.$eval('[role="status"]', (s) => s.textContent)).toBe(
      "You can now press: Yes, it's in front of me",
    );
    await page.mouse.click(x, y);
    expect((await answers(page)).length).toBe(2);
    await page.close();
  }, 60_000);

  test('the same card drawn again keeps its button on', async () => {
    const page = await openSettled({ card: 'login', from: 'camera' });
    await page.evaluate((yes: string) => {
      const w = window as unknown as { __OFF: number };
      w.__OFF = 0;
      new MutationObserver(() => {
        if (document.querySelector(yes)?.hasAttribute('disabled')) w.__OFF++;
      }).observe(document.body, { subtree: true, childList: true, attributes: true });
    }, YES);
    for (const width of [340, 380, 360]) {
      await page.setViewport({ width, height: 640 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
    expect(await page.evaluate(() => (window as unknown as { __OFF: number }).__OFF)).toBe(0);
    await page.close();
  }, 60_000);

  for (const [what, pair, name, yes] of [
    ['sign-in sheet', { card: 'login', from: 'camera' }, 'pair-login-title', 'pair-login-approve'],
    ['Connect card', { card: 'site', source: 'camera' }, 'pair-sign-in-as', 'pair-yes'],
  ] as const)
    test(`an account name that is cut off keeps "yes" off (${what})`, async () => {
      const page = await openSettled({ ...pair, name: 'a'.repeat(60) });
      const off = () => page.$eval(`[data-testid="${yes}"]`, (b) => b.hasAttribute('disabled'));
      if (pair.card === 'site') await page.click('[data-testid="pair-tick"]');
      expect(await off()).toBe(false); // it goes on to another line by itself
      const style = await page.addStyleTag({
        content: `[data-testid="${name}"]{white-space:nowrap!important;overflow:hidden!important;word-break:normal!important}`,
      });
      await page.setViewport({ width: 359, height: 640 });
      await page.waitForSelector('[data-testid="fit-cut"]');
      expect(await off()).toBe(true);
      await style.evaluate((s) => s.remove());
      await page.setViewport({ width: 360, height: 640 });
      await page.waitForFunction(() => !document.querySelector('[data-testid="fit-cut"]'));
      expect(await off()).toBe(false);
      await page.close();
    }, 60_000);
});
