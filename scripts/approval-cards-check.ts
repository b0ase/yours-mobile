/**
 * Every line that starts unticked is on screen, with both buttons, when its approval card opens: no scrolling, nothing
 * covering it. Draws the real BundleSheet in a real browser (src/testing/approval-cards) for every card kind with 0 to
 * 10 such lines, at the smallest windows the wallet opens in and at 200% text, walks each "Choices 1 of 2" step, and
 * measures with getBoundingClientRect and elementFromPoint. Exits 1 when anything is out of view.
 *
 *   bun scripts/approval-cards-check.ts            # everything
 *   PART=taps bun scripts/approval-cards-check.ts  # or PART=100, 200, pairing: one part, as CI does
 *   SHOTS=/some/folder bun scripts/approval-cards-check.ts
 *   ONLY='careful.*320x568' bun scripts/approval-cards-check.ts    # some of them
 *
 * One headless browser, always closed, and the whole run stops after five minutes (ten in CI).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { build } from 'vite';
import { pairingChecks } from './lib/pairingCards';
import { COUNTS, KINDS, drawn, type CardCase } from '../src/testing/approval-cards/cases';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const SIZES = [
  { name: '392x540 in page', w: 392, h: 540, inPage: true },
  { name: '392x567 window', w: 392, h: 567, inPage: false },
  { name: '392x600 window', w: 392, h: 600, inPage: false },
  { name: '320x568 phone', w: 320, h: 568, inPage: false },
  { name: '375x667 phone', w: 375, h: 667, inPage: false },
];
/** One part at a time keeps each run inside its limit: PART=taps, 100 or 200 (text size), or pairing. All, without it. */
const PART = process.env.PART ?? '';
const TEXT = [100, 200].filter((t) => !PART || PART === String(t));
const CHROME = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));

interface Look {
  problems: string[];
  /** Each payee drawn: its payment, then its words. */
  payeesOf: string[];
  /** The line that repeats a payment whose payees go on from the step before. */
  lead: string;
  allow: boolean;
  next: boolean;
  scrolls: boolean;
  rows: string[];
  blocks: string[];
  text: string;
  kind: string;
  words: string;
}

/** In the page: what is wrong with the step on screen now. */
const look = (): Look => {
  const problems: string[] = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const card = document.querySelector<HTMLElement>('[data-approval-scroll]')!;
  const foot = document.querySelector<HTMLElement>('[data-testid="approval-choices"]')!;
  const footTop = foot.getBoundingClientRect().top;
  const inView = (el: Element, what: string, bottom: number) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) problems.push(`${what} has no size`);
    else if (r.top < -0.5 || r.left < -0.5 || r.right > vw + 0.5 || r.bottom > bottom + 0.5)
      problems.push(`${what} is out of view (${Math.round(r.top)}-${Math.round(r.bottom)} of ${Math.round(bottom)})`);
  };
  const onTop = (el: Element, what: string) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !(el === hit || el.contains(hit))) problems.push(`${what} is covered`);
  };
  const rows = [...document.querySelectorAll<HTMLElement>('[data-line-id]')];
  for (const r of rows) {
    const id = r.dataset.lineId!;
    onTop(r.querySelector('input[type="checkbox"]')!, `tick of ${id}`);
    if (r.getBoundingClientRect().height < 44) problems.push(`row ${id} is under 44px`);
  }
  // Everything the card says, not only its ticks: warnings, who is paid, what is remembered.
  const blocks = [...document.querySelectorAll<HTMLElement>('[data-step-block]')];
  for (const b of blocks) {
    inView(b, `block ${b.dataset.stepBlock}`, footTop);
    onTop(b, `block ${b.dataset.stepBlock}`);
  }
  if (!blocks.length) problems.push('nothing is drawn');
  // Whose payees are these? Each is right under its own payment's heading or tick, or under the line that repeats it.
  let owner = '';
  const payeesOf: string[] = [];
  const marks = '[data-step-block], [data-step-lead]:not([aria-hidden])';
  for (const el of document.querySelectorAll<HTMLElement>(marks)) {
    if (el.dataset.stepLead !== undefined) {
      owner = el.dataset.stepLead;
      inView(el, `"${el.innerText}"`, footTop);
      if (!/^(Pay|Costs|This post costs|Also pay|New: pay).*, continued$/.test(el.innerText))
        problems.push(`the repeated line says "${el.innerText}"`);
      continue;
    }
    const id = el.dataset.stepBlock!;
    const to = /^to:\d+:(.*)$/.exec(id)?.[1];
    if (to === undefined) owner = el.querySelector<HTMLElement>('[data-pays]')?.dataset.pays ?? id;
    else {
      if (owner !== to) problems.push(`payee "${el.innerText}" is under ${owner || 'nothing'}, not ${to}`);
      payeesOf.push(`${to}\n${el.innerText}`);
    }
  }
  const said = blocks.map((b) => b.innerText).join('\n');
  if (/see below|in Details|and \d+ more/i.test(said)) problems.push('points at something that is not on the card');
  const buttons = [...foot.querySelectorAll<HTMLButtonElement>('button')];
  for (const b of buttons) {
    inView(b, `button "${b.innerText}"`, vh);
    onTop(b, `button "${b.innerText}"`);
    if (b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1)
      problems.push(`button "${b.innerText}" does not fit its words`);
  }
  if (!buttons.some((b) => b.innerText.trim() === 'Not now')) problems.push('no Not now button');
  const main = buttons.find((b) => !/^(Not now|Block)/.test(b.innerText.trim()));
  if (!main) problems.push('no Allow button');
  const scrolls = card.scrollHeight > card.clientHeight;
  if (scrolls) problems.push(`scrolls (${card.scrollHeight} in ${card.clientHeight})`);
  const label = main?.innerText.trim() ?? '';
  return {
    problems,
    payeesOf,
    lead: document.querySelector<HTMLElement>('[data-step-lead]:not([aria-hidden])')?.innerText ?? '',
    allow: !!main && !main.disabled && !/^(Next|Tick a line)/.test(label),
    next: label === 'Next',
    scrolls,
    blocks: blocks.map((b) => b.dataset.stepBlock!),
    text: said,
    rows: rows.map((r) => `${r.dataset.lineId}:${r.querySelector('input')!.checked}`),
    kind: document.querySelector<HTMLElement>('[data-approval-kind]')!.dataset.approvalKind!,
    words: label,
  };
};

const settle = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 1000)))),
  );

const bundle = async (outDir: string) => {
  const input = resolve(root, 'src/testing/approval-cards/index.html');
  // Every page build says whether account syncing is in it (scripts/lib/accountSyncFlag.ts): in, as people get it.
  process.env.VITE_ACCOUNT_SYNC ??= '1';
  await build({
    root,
    configFile: resolve(root, 'vite.config.ts'),
    logLevel: 'error',
    plugins: [
      {
        // The extension's own config (its stylesheet and text), with this one page as the only input.
        name: 'approval-cards-only',
        enforce: 'post',
        config: (c) => {
          c.publicDir = false;
          c.build = {
            ...c.build,
            outDir,
            emptyOutDir: true,
            sourcemap: false,
            minify: false,
            rollupOptions: { ...c.build?.rollupOptions, input },
          };
        },
      },
    ],
  });
};

const serve = (dir: string) =>
  new Promise<{ url: string; close: () => void }>((ok) => {
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    const server = createServer((req, res) => {
      const path = join(dir, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname));
      readFile(path).then(
        (b) => res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(b),
        () => res.writeHead(404).end(),
      );
    }).listen(0, '127.0.0.1', () => {
      const a = server.address() as { port: number };
      ok({ url: `http://127.0.0.1:${a.port}/src/testing/approval-cards/index.html`, close: () => server.close() });
    });
  });

/** The pictures worth looking at, at the two smallest windows. */
const shoot = async (page: Page, dir: string, c: CardCase, size: string, step: number) => {
  const wanted: Record<string, number[]> = {
    connect: [0, 1, 3, 10],
    signin: [0],
    post: [0, 1],
    pay: [0, 1],
    payMany: [0, 1],
    connectAndPay: [0],
    private: [0],
    mint: [1],
    seal: [0],
    careful: [3],
    signonce: [0],
    live: [2],
    framed: [0, 1],
    twoPays: [1],
    reconnectPay: [0],
  };
  if (!wanted[c.kind]?.includes(c.n) || !/^(392x540|320x568|375x667)/.test(size)) return;
  await new Promise((r) => setTimeout(r, 700)); // the card has faded in
  await page.screenshot({ path: join(dir, `${c.kind}-${c.n}-${size.split(' ')[0]}-step${step + 1}.png`) });
};

let browser: Browser | undefined;
const failures: string[] = [];
const table = new Map<string, string>();
const kinds = new Map<string, Set<string>>();
let measured = 0;
/** Every repeated payment line drawn, to see that the split cards were really there. */
const leads: string[] = [];

/** Walks the card's steps from the first to the last, measuring each. */
const walk = async (page: Page, n: number, each?: (step: number) => Promise<void>) => {
  const steps: Look[] = [];
  const problems: string[] = [];
  for (let i = 0; i < 40; i++) {
    const l = await page.evaluate(look);
    steps.push(l);
    measured++;
    problems.push(...l.problems.map((p) => `step ${i + 1}: ${p}`));
    await each?.(i);
    if (!l.next) break;
    // Next waits a moment after each step, so a double tap can't run through them.
    const count = '[data-testid="step-count"]';
    const was = await page.$eval(count, (e) => e.textContent);
    await page.waitForFunction(
      (sel, before) => {
        const all = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="approval-choices"] button')];
        const next = all.find((b) => b.innerText.trim() === 'Next');
        if (document.querySelector(sel)?.textContent !== before) return true;
        if (next && !next.disabled) next.click();
        return false;
      },
      { timeout: 5000 },
      count,
      was,
    );
    await settle(page);
  }
  const last = steps[steps.length - 1];
  if (last.next) problems.push('the steps never end');
  if (steps.slice(0, -1).some((l) => l.allow)) problems.push('Allow before the last step');
  if (steps.some((l) => new Set(l.rows).size !== l.rows.length)) problems.push('a row is drawn twice');
  // Two payees of one payment never read the same, and the card's own payment is always first.
  for (const l of steps)
    if (new Set(l.payeesOf).size !== l.payeesOf.length) problems.push('two payees of one payment read the same');
  const paid = steps.flatMap((l) => l.payeesOf.map((p) => p.split('\n')[0]));
  if (paid.includes('pay') && paid[0] !== 'pay')
    problems.push(`the first payees are of ${paid[0]}, not of the payment`);
  leads.push(...steps.map((l) => l.lead).filter(Boolean));
  // A row may come round again when a longer button moved it to the next step; none may be missing.
  const unticked = new Set(steps.flatMap((l) => l.rows).filter((r) => r.endsWith(':false')));
  if (unticked.size !== n) problems.push(`${unticked.size} unticked rows drawn, not ${n}`);
  // Nobody is locked out: at the end Allow works, unless nothing at all is ticked to allow.
  if (!last.allow && !/^Tick a line/.test(last.words)) problems.push(`Allow is off at the end ("${last.words}")`);
  return { steps, last, problems };
};

const show = (page: Page, c: CardCase, inPage: boolean) =>
  page.evaluate(
    (card, framed) => {
      const w = window as unknown as { cards: { show(c: unknown, p: boolean): void } };
      w.cards.show(card, framed);
    },
    c as never,
    inPage,
  );

const measure = async (page: Page, c: CardCase, s: (typeof SIZES)[number], text: number, shots?: string) => {
  const where = `${c.kind} ${c.n}${c.long ? ' long' : ''} @ ${s.name} ${text}%`;
  if (process.env.ONLY && !new RegExp(process.env.ONLY).test(where)) return;
  await show(page, c, s.inPage);
  await settle(page);
  const { steps, last, problems } = await walk(page, c.n, async (i) => {
    if (shots && !c.long && text === 100) await shoot(page, shots, c, s.name, i);
  });
  const owed = await page.evaluate((card) => {
    type Owed = { payees: string[]; notes: string[]; remember: boolean; pays: string };
    return (window as unknown as { cards: { owed(c: unknown): Owed } }).cards.owed(card);
  }, c as never);
  const said = steps.map((l) => l.text).join('\n');
  for (const p of owed.payees) if (!said.includes(p)) problems.push(`payee ${p} is never shown`);
  for (const p of owed.notes) if (!said.includes(p)) problems.push(`note "${p}" is never shown`);
  if (
    c.n > 0 &&
    last.allow &&
    !/without/.test(last.words) &&
    c.kind !== 'live' &&
    c.kind !== 'signin' &&
    c.kind !== 'private'
  )
    problems.push(`the button does not say what is left out ("${last.words}")`);
  if (owed.pays && last.allow && !last.words.includes(owed.pays))
    problems.push(`the button does not say it pays ("${last.words}")`);
  if (owed.remember !== steps.some((l) => l.blocks.includes('remember')))
    problems.push('Remember is not as it should be');
  failures.push(...problems.map((p) => `${where}, ${p}`));
  (kinds.get(c.kind) ?? kinds.set(c.kind, new Set()).get(c.kind)!).add(last.kind);
  const key = `${c.kind.padEnd(14)} ${s.name.padEnd(16)} ${String(text).padStart(3)}% ${c.long ? 'long ' : 'short'}`;
  const mark = problems.length ? 'FAIL' : 'ok';
  table.set(key, `${table.get(key) ?? ''} ${c.n}:${mark}/${steps.length}`);
};

/** The window shrinks, then lines join, while the card is open: every line is still shown before Allow works. */
const measureMoves = async (page: Page, text: number) => {
  const c: CardCase = { kind: 'connect', n: 5, long: false };
  await page.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: true });
  await show(page, c, false);
  await settle(page);
  const toStart = () =>
    page.waitForFunction(
      () => {
        const all = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="approval-choices"] button')];
        const back = all.find((b) => b.innerText.trim() === 'Back');
        back?.click();
        return !back;
      },
      { timeout: 5000 },
    );
  await page.setViewport({ width: 320, height: 568, deviceScaleFactor: 1, isMobile: true });
  await settle(page);
  const smaller = await walk(page, c.n);
  await page.evaluate((card) => {
    const w = window as unknown as { cards: { join(c: unknown, p: boolean, n: number): void } };
    w.cards.join(card, false, 3);
  }, c as never);
  await settle(page);
  const now = await page.evaluate(look);
  const newHere = now.rows.filter((r) => r.startsWith('late-')).length;
  if (now.allow && newHere < 3) smaller.problems.push('Allow is on before the new lines were on screen');
  await toStart();
  await settle(page);
  const joined = await walk(page, c.n + 3);
  failures.push(
    ...smaller.problems.map((p) => `smaller window ${text}%, ${p}`),
    ...joined.problems.map((p) => `lines joined ${text}%, ${p}`),
  );
  console.log(
    `window made smaller, then 3 lines joined, ${text}%: ${smaller.steps.length}, ${joined.steps.length} steps`,
  );
};

type Sent = { action?: string; [k: string]: unknown };
/** What the card has answered so far (its BUNDLE_PERMISSION_RESPONSE messages). */
const answers = (page: Page): Promise<Sent[]> =>
  page.evaluate(() =>
    (window as unknown as { cards: { sent: Sent[] } }).cards.sent.filter(
      (m) => m.action === 'BUNDLE_PERMISSION_RESPONSE',
    ),
  );
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Real taps, with the real holds: a second tap in the same spot must not press the button that has just appeared there.
 * Each case leaves the card with a tap that would do harm, then taps again properly and sees the card is not stuck.
 */
const tapChecks = async (page: Page, url: string) => {
  await page.setViewport({ width: 392, height: 540, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.goto(`${url}?real`, { waitUntil: 'load' });
  const spot = (words: RegExp) =>
    page.evaluate((src) => {
      const re = new RegExp(src);
      const b = [...document.querySelectorAll<HTMLButtonElement>('[data-approval-scroll] button')].find((x) =>
        re.test((x.innerText.trim() || x.getAttribute('aria-label')) ?? ''),
      );
      const box = b?.getBoundingClientRect();
      return box ? { x: box.left + box.width / 2, y: box.top + box.height / 2, off: b!.disabled } : null;
    }, words.source);
  /** Waits for the button to be on, then taps it. Returns where. */
  const tap = async (words: RegExp, what: string) => {
    for (let i = 0; i < 40; i++) {
      const at = await spot(words);
      if (at && !at.off) {
        await page.mouse.click(at.x, at.y);
        return at;
      }
      await wait(50);
    }
    failures.push(`taps: ${what}: no ${words} to tap`);
    return null;
  };
  const none = async (what: string) => {
    const got = await answers(page);
    if (got.length) failures.push(`taps: ${what}: the second tap answered (${JSON.stringify(got[0]).slice(0, 160)})`);
  };
  const open = async (kind: CardCase['kind'], n: number) => {
    await show(page, { kind, n, long: false }, true);
    await wait(900);
  };
  let done = 0;
  const MAIN = /^(Connect|Pay|Allow|I trust|Mint|Sign|Reconnect|Seal)/;

  // Details: Back turns into Allow (or into Next) where it was.
  for (const [kind, n] of [
    ['connect', 0],
    ['pay', 0],
    ['careful', 1],
    ['signonce', 0],
  ] as const)
    for (const gap of [0, 90, 120, 250, 500]) {
      await open(kind, n);
      if (n) await page.evaluate(() => document.querySelector<HTMLInputElement>('[data-line-id] input')!.click());
      await tap(/^Details$/, `${kind} details`);
      const at = await tap(/^Back$/, `${kind} back`);
      if (!at) continue;
      await wait(gap);
      await page.mouse.click(at.x, at.y);
      await wait(120);
      await none(`${kind}, Back twice ${gap} ms apart`);
      done++;
    }
  // Next turns into Allow, or, on a red card, makes room for Block this site.
  for (const [kind, n] of [
    ['connect', 3],
    ['payMany', 0],
    ['careful', 3],
  ] as const)
    for (const gap of [0, 90, 120, 250, 500]) {
      await open(kind, n);
      const at = await tap(/^Next$/, `${kind} next`);
      if (!at) continue;
      await wait(gap);
      await page.mouse.click(at.x, at.y);
      await wait(120);
      await none(`${kind}, Next twice ${gap} ms apart`);
      done++;
    }
  // A line joins, or the site's amount arrives, just as the finger comes down.
  for (const gap of [0, 90, 250, 500, 900]) {
    await open('connect', 0);
    const at = await spot(MAIN);
    await page.evaluate(() => {
      const w = window as unknown as { cards: { join(c: unknown, p: boolean, n: number): void } };
      w.cards.join({ kind: 'connect', n: 0, long: false }, true, 1);
    });
    await wait(gap);
    if (at) await page.mouse.click(at.x, at.y);
    await wait(60);
    await none(`a line joined ${gap} ms before the tap`);
    done++;
  }
  // One card answered, the next one opens in its place: whatever it asks for.
  for (const [kind, n] of [
    ['connect', 0],
    ['signin', 0],
    ['private', 0],
    ['pay', 0],
  ] as const)
    for (const gap of [0, 120, 250, 500]) {
      await open('connect', 0);
      const at = await tap(MAIN, `the card before ${kind}`);
      if (!at) continue;
      await show(page, { kind, n, long: false }, true);
      await wait(gap);
      const before = (await answers(page)).length;
      for (const y of [at.y, (await spot(MAIN))?.y ?? at.y]) await page.mouse.click(at.x, y);
      await wait(120);
      if ((await answers(page)).length > before)
        failures.push(`taps: ${kind} answered ${gap} ms after the card before`);
      done++;
    }
  // Not now, twice: on a red card Block this site can be where it was.
  for (const height of [540, 667, 800])
    for (const gap of [0, 120, 250, 500]) {
      await page.setViewport({ width: 392, height, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await open('connect', 0);
      const at = await tap(/^Not now$/, 'not now before a red card');
      await show(page, { kind: 'careful', n: 1, long: false }, true);
      const block = await spot(/^Block/);
      await wait(gap);
      const before = (await answers(page)).length;
      if (at) await page.mouse.click(at.x, at.y);
      if (block) await page.mouse.click(block.x, block.y);
      await wait(120);
      if ((await answers(page)).slice(before).some((a) => a.block))
        failures.push(`taps: blocked ${gap} ms after Not now`);
      done++;
    }
  await page.setViewport({ width: 392, height: 540, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  // The other request screens share one shield (AppearShield.tsx).
  await page.evaluate(() => (window as unknown as { cards: { shield(id: string): void } }).cards.shield('one'));
  const presses = () => page.evaluate(() => Number(document.querySelector('[data-presses]')?.textContent));
  const press = async () => {
    const b = await spot(/^Accept$/);
    if (b) await page.mouse.click(b.x, b.y);
  };
  await press();
  if ((await presses()) !== 0) failures.push('taps: a new request screen took a press at once');
  await wait(800);
  await press();
  if ((await presses()) !== 1) failures.push('taps: a request screen stayed off');
  await page.evaluate(() => (window as unknown as { cards: { shield(id: string): void } }).cards.shield('two'));
  await page.keyboard.press('Enter');
  await press();
  if ((await presses()) !== 1) failures.push('taps: the next request screen took the second press');
  await page.evaluate(() =>
    (window as unknown as { cards: { shield(id: string, over: boolean): void } }).cards.shield('three', true),
  );
  await press();
  if ((await presses()) !== 1) failures.push('taps: a sheet over the page took a press at once');
  await wait(800);
  await press();
  if ((await presses()) !== 2) failures.push('taps: a sheet over the page stayed off');
  done++;
  // Not stuck: the same cards answer a proper tap, with what they drew and no more.
  const expectAnswer = async (what: string, want: Record<string, unknown>) => {
    await wait(100);
    const [got] = await answers(page);
    if (!got) return void failures.push(`taps: ${what}: Allow did nothing`);
    for (const [k, v] of Object.entries(want))
      if (JSON.stringify(got[k]) !== JSON.stringify(v))
        failures.push(`taps: ${what}: sent ${k}=${JSON.stringify(got[k])}, not ${JSON.stringify(v)}`);
    done++;
  };
  await open('pay', 0);
  await tap(MAIN, 'pay');
  await expectAnswer('a payment alone', { approved: true, remember: false, trustSite: false, envelopeUsd: 0 });
  // Two payments: the first can be paid without the second, and the button says exactly what it pays.
  const main = () => page.evaluate(() => document.querySelector('[data-testid="approval-choices"]')!.textContent ?? '');
  const phone = { width: 392, height: 540, deviceScaleFactor: 1, isMobile: true, hasTouch: true };
  await page.setViewport({ ...phone, height: 900 }); // room for all of it on one step
  await open('twoPays', 1);
  const alone = await main();
  if (!/pay .*without/.test(alone)) failures.push(`taps: the first of two payments alone: "${alone}"`);
  await page.evaluate(() => document.querySelector<HTMLInputElement>('[data-line-id] input')!.click());
  await wait(900);
  const both = await main();
  const amount = (words: string) => /pay ([^,]*?)(?:,|Block|$)/.exec(words)?.[1];
  if (!amount(both) || amount(both) === amount(alone) || /without/.test(both))
    failures.push(`taps: both of two payments: "${both}"`);
  await page.evaluate(() => document.querySelector<HTMLInputElement>('[data-line-id] input')!.click());
  await wait(900);
  await tap(MAIN, 'one of two payments');
  await expectAnswer('one of two payments', { approved: true, decisions: { pay0: false, pay: true } });
  await page.setViewport(phone);
  await open('connect', 0);
  await tap(MAIN, 'connect');
  await expectAnswer('connect', { approved: true, remember: true, trustSite: true, envelopeUsd: 0 });
  await open('connect', 1);
  await tap(/^Not now$/, 'not now');
  await expectAnswer('Not now to a card with ticked lines too', {
    approved: false,
    leftUnticked: false,
    remember: false,
  });

  // The keyboard: Escape in Details closes Details; after Next the step is announced and holds the focus.
  await open('connect', 3);
  await tap(/^Details$/, 'details');
  await page.keyboard.press('Escape');
  await wait(100);
  await none('Escape in Details');
  if (await page.$('[data-testid="step-details"]')) failures.push('taps: Escape did not close Details');
  await tap(/^Next$/, 'next');
  await wait(100);
  const focus = await page.evaluate(() => ({
    on: document.activeElement?.textContent ?? '',
    live: document.activeElement?.getAttribute('aria-live'),
  }));
  if (!/Choices 2 of/.test(focus.on) || focus.live !== 'polite')
    failures.push(`taps: after Next the focus is on "${focus.on}" (${focus.live})`);
  await page.keyboard.press('Escape');
  await expectAnswer('Escape on the card', { approved: false });

  // Nothing could be measured: Allow is off, and the card says why.
  await page.evaluate(() => {
    const zero = { configurable: true, get: () => 0 };
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', zero);
    Object.defineProperty(Element.prototype, 'clientHeight', zero);
  });
  await show(page, { kind: 'connect', n: 10, long: false }, true);
  await wait(1500);
  const unmeasured = await page.evaluate(() => document.querySelector('[role="alert"]')?.textContent ?? '');
  const allow = await spot(MAIN);
  if (!/scrolled/.test(unmeasured) || !allow?.off)
    failures.push(`taps: not measured: "${unmeasured}", Allow ${allow?.off ? 'off' : 'on'}`);
  console.log(`${done + 3} tap checks with the real holds`);
};

const main = async () => {
  if (!CHROME) throw new Error('Chrome not found: set CHROME_PATH');
  const out = mkdtempSync(join(tmpdir(), 'approval-cards-'));
  const shots = process.env.SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  const open = () =>
    puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: [
        ...(process.env.CI ? ['--no-sandbox'] : ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']),
        '--allow-file-access-from-files',
      ],
    });
  try {
    if (!PART || PART === 'pairing') {
      browser = await open();
      await pairingChecks(browser, failures, { only: process.env.ONLY, shots });
      if (PART) return;
      await browser.close();
    }
    await bundle(out);
    server = await serve(out);
    browser = await open();
    const page = await browser.newPage();
    page.on('pageerror', (e) => failures.push(`page error: ${String(e)}`));
    if (PART ? PART === 'taps' : !process.env.ONLY) await tapChecks(page, server.url);
    for (const text of TEXT)
      for (const s of SIZES) {
        await page.setViewport({ width: s.w, height: s.h, deviceScaleFactor: shots ? 2 : 1, isMobile: true });
        await page.goto(server.url, { waitUntil: 'load' });
        // As a phone's own text-size setting does it: every font size grows, the window does not.
        await page.evaluate((t) => {
          document.documentElement.style.setProperty('-webkit-text-size-adjust', `${t}%`);
        }, text);
        for (const long of [false, true])
          for (const kind of KINDS)
            for (const n of text > 100 ? COUNTS.filter((x) => x < 2 || x === 10) : COUNTS)
              if (drawn({ kind, n, long })) await measure(page, { kind, n, long }, s, text, shots);
        if (s === SIZES[SIZES.length - 1]) await measureMoves(page, text);
      }
  } finally {
    await browser?.close();
    server?.close();
    rmSync(out, { recursive: true, force: true });
  }
};

const stop = setTimeout(
  () => {
    console.error(`Stopped: out of time (${measured} steps measured)`);
    void Promise.resolve(browser?.close()).finally(() => process.exit(1));
    // A CI runner draws on the CPU and is slower.
  },
  process.env.CI ? 600_000 : 290_000,
);
await main().catch((e: unknown) => failures.push(String(e)));
clearTimeout(stop);
for (const [k, v] of table) console.log(k, v);
console.log(`card drawn for each: ${[...kinds].map(([k, v]) => `${k}=${[...v].join('/')}`).join(' ')}`);
console.log(`${measured} steps measured. n:ok/s = n unticked lines in s steps.`);
if (leads.length) console.log(`${leads.length} steps go on with a payment: ${[...new Set(leads)].join(' | ')}`);
if (failures.length) console.error(`\n${failures.length} problems:\n${failures.slice(0, 60).join('\n')}`);
process.exit(failures.length ? 1 : 0);
