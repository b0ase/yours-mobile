/**
 * One opened approval makes one payment, however it is pressed: quick taps, a press as the sheet fades out, Cancel and
 * then Send. And a payment that was refused, or a second one to the same person, can still be made.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createElement as h, useState } from 'react';
import { miniDom } from '../testing/miniDom';
import { leftOpen } from '../testing/sheetCloses';
import { theme } from '../theme';
import { oneAtATime, useOneAtATime } from '../hooks/useOneAtATime';
import { useApprovedPayments } from '../hooks/useApprovedPayments';
import { approvalIdOf } from '../services/approvalIds';

let dom: ReturnType<typeof miniDom>;
let sheet: typeof import('./SendConfirmation');
const g = globalThis as { SVGElement?: unknown };
const hadSvg = 'SVGElement' in g;
beforeAll(async () => {
  performance.now = () => realNow() + ahead;
  dom = miniDom();
  if (!hadSvg) g.SVGElement = class {};
  sheet = await import('./SendConfirmation');
});
afterEach(() => dom.clear());
afterAll(async () => {
  performance.now = realNow;
  await dom.restore();
  if (!hadSvg) delete g.SVGElement;
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const realNow = performance.now.bind(performance);
let ahead = 0;
/** The sheet is on the screen, and there long enough to be read. The clock is moved, so a slow machine is no different. */
const read = async () => {
  for (let i = 0; i < 2; i++) await dom.run(() => new Promise<unknown>((r) => requestAnimationFrame(r)));
  ahead += sheet.SHEET_READ_MS;
};
/** Nothing else runs for this long: a slow phone. */
const busy = (ms: number) => {
  for (const until = realNow() + ms; realNow() < until; );
};

/** A page that pays: the sheet closes as soon as it is confirmed, as the Send page's does. */
const page = (o: { guard?: boolean; stays?: boolean; slow?: number; pay?: () => Promise<void> } = {}) => {
  const log: string[] = [];
  const Page = () => {
    const [open, setOpen] = useState(false);
    const once = useOneAtATime();
    if (open && o.slow) busy(o.slow);
    const pay = async () => {
      if (!o.stays) setOpen(false);
      log.push('pay');
      await o.pay?.();
      if (o.stays) setOpen(false);
    };
    return h(
      'div',
      null,
      h('button', { onClick: () => setOpen(true) }, 'Review'),
      h(sheet.SendConfirmation, {
        show: open,
        theme,
        usdPerBsv: 50,
        lineItems: [{ address: 'sam@bwalletx.com', amount: '', sats: 1000 }],
        totalSats: 1000,
        onConfirm: () => void (o.guard ? once(pay) : pay()),
        onCancel: () => (log.push('cancel'), setOpen(false)),
      }),
    );
  };
  return { log, show: () => dom.render(h(Page)) };
};

describe('the sheet', () => {
  for (const gap of [0, 60, 120, 250, 400])
    test(`two taps on Send ${gap} ms apart: one payment`, async () => {
      const p = page();
      await p.show();
      await dom.click('Review');
      await read();
      const send = dom.grab('Send');
      await Promise.all([send(), wait(gap).then(() => send())]);
      await send(); // and once more, whatever is left of it on the page
      expect(p.log).toEqual(['pay']);
    });
  test('a sheet that stays open while it works: one payment', async () => {
    const p = page({ stays: true, pay: () => wait(80) });
    await p.show();
    await dom.click('Review');
    await read();
    const send = dom.grab('Send');
    await Promise.all([send(), wait(30).then(() => send())]);
    expect(p.log).toEqual(['pay']);
  });
  test('the second tap on the button that opened it is not an answer to it', async () => {
    const p = page();
    await p.show();
    const first = performance.now();
    await dom.click('Review');
    // However long the page took to open it, and to hear of this.
    await dom.grab('Send')(first + 200);
    expect(p.log).toEqual([]);
    await read();
    await dom.grab('Send')(first + 200);
    expect(p.log).toEqual([]);
    await dom.grab('Send')();
    expect(p.log).toEqual(['pay']);
  });
  test('nor where the phone takes longer to draw it than the finger to tap twice', async () => {
    const p = page({ slow: 400 });
    await p.show();
    const first = performance.now();
    await dom.click('Review');
    await dom.grab('Send')(first + 200);
    expect(p.log).toEqual([]);
    await read();
    await dom.grab('Send')();
    expect(p.log).toEqual(['pay']);
  });
  test('Cancel, then Send as it fades: nothing is paid', async () => {
    const p = page();
    await p.show();
    await dom.click('Review');
    await read();
    const [send, cancel] = [dom.grab('Send'), dom.grab('Cancel')];
    await cancel();
    await send();
    expect(p.log).toEqual(['cancel']);
  });
  test('Cancel works at once, also before Send does', async () => {
    const p = page();
    await p.show();
    await dom.click('Review');
    await dom.grab('Cancel')();
    expect(p.log).toEqual(['cancel']);
  });
  test('opened again, it is a new payment: a refused one is tried again, and a second one goes out', async () => {
    const p = page({ guard: true });
    await p.show();
    for (let i = 0; i < 2; i++) {
      await dom.click('Review');
      await read();
      const send = dom.grab('Send');
      await send();
      await send();
    }
    expect(p.log).toEqual(['pay', 'pay']);
  });
});

/** Sheets whose closing isn't set<what `show` reads>. */
const CLOSED_BY: Record<string, string> = { 'mobile/feed/FeedPage.tsx': 'setConfirming' };

describe('where the payment starts', () => {
  test('one at a time, decided before anything is waited for, and free again after a refusal', async () => {
    const once = oneAtATime();
    const log: string[] = [];
    const pay = async (fail = false) => {
      log.push('pay');
      await wait(20);
      if (fail) throw new Error('refused');
      return 'sent';
    };
    expect(await Promise.all([once(() => pay()), once(() => pay()), once(() => pay())])).toEqual([
      'sent',
      undefined,
      undefined,
    ]);
    await expect(once(() => pay(true))).rejects.toThrow('refused');
    expect(await once(() => pay())).toBe('sent');
    expect(log).toHaveLength(3);
  });

  test('what a run pays carries its sheet’s own approval, and nothing does once it is over', async () => {
    const ids: (string | undefined)[] = [];
    const ctx = { wallet: { createAction: async (a: object) => void ids.push(approvalIdOf(a)) } };
    let given = ctx;
    const Page = () => {
      const [open, setOpen] = useState(false);
      const { apiContext, once } = useApprovedPayments(ctx);
      given = apiContext;
      const pay = async () => {
        setOpen(false);
        await apiContext.wallet.createAction({});
        await apiContext.wallet.createAction({});
      };
      const sheetProps = { show: open, theme, usdPerBsv: 50, lineItems: [], onCancel: () => setOpen(false) };
      return h(
        'div',
        null,
        h('button', { onClick: () => setOpen(true) }, 'Review'),
        h(sheet.SendConfirmation, { ...sheetProps, onConfirm: (id) => void once(pay, id) }),
      );
    };
    await dom.render(h(Page));
    for (let i = 0; i < 2; i++) {
      await dom.click('Review');
      await read();
      await dom.grab('Send')();
    }
    await given.wallet.createAction({});
    const [a, b] = [ids[0]?.split('#')[0], ids[2]?.split('#')[0]];
    expect(ids).toEqual([`${a}#1`, `${a}#2`, `${b}#1`, `${b}#2`, undefined]);
    expect(a).not.toBe(b);
  });

  test('every screen with this sheet goes through it', () => {
    const src = join(import.meta.dir, '..');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
      );
    let sheets = 0;
    const open: string[] = [];
    for (const f of files(src)) {
      const text = readFileSync(f, 'utf8');
      if (!text.includes('<SendConfirmation')) continue;
      for (const part of text.split('<SendConfirmation').slice(1)) {
        sheets++;
        const end = part.search(/\n\s*\/>/);
        const confirm = /onConfirm=\{([\s\S]*?)\n\s*onCancel=/.exec(part.slice(0, end))?.[1] ?? '';
        const name = relative(src, f);
        // And however the payment ends, the sheet is closed, so a refused one can be tried again.
        const state = /^\s*show=\{!*(\w+)/m.exec(part)?.[1] ?? 'confirm';
        const close = CLOSED_BY[name] ?? `set${state[0].toUpperCase()}${state.slice(1)}`;
        const run =
          name === 'mobile/agent/ActionCards.tsx'
            ? 'mint'
            : (/once\((?:\(\) => )?(?:sendConfirmation\?\.)?(\w+)/.exec(confirm)?.[1] ?? '');
        // HeldPayments closes it in the button itself, before anything is waited for.
        if (name === 'components/HeldPayments.tsx') expect(confirm).toMatch(/setConfirming\(undefined\);[\s\S]*once\(/);
        else open.push(...leftOpen(text, run, close).map((l) => `${name} ${l}`));
        // ActionCards hands it down: the card itself does it.
        if (name === 'mobile/agent/ActionCards.tsx') expect(text).toContain('void once(() => mint(confirm), id)');
        // A held payment is the same transaction sent again, so it needs no approval to go out once.
        else if (name === 'components/HeldPayments.tsx') expect(confirm, name).toMatch(/\bonce\(/);
        else expect(confirm, name).toMatch(/\(id\) => .*\bonce\(.*, id\)/);
      }
    }
    expect(sheets).toBe(21);
    expect(open).toEqual([]);
    // It reads every screen's source.
  }, 60_000);
});
