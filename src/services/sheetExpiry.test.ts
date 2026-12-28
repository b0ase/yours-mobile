import { describe, expect, test } from 'bun:test';
import { PROMPT_EXPIRY_MS } from './promptWatchdog';
import { LONGEST_PAY_SHEET_MS, LONGEST_SHEET_MS, SheetExpiry } from './sheetExpiry';
import { SPEND_RUN_HOLD_MS } from './spendRecipients';

const clock = () => {
  let now = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const gone: [string, number][] = [];
  const e = new SheetExpiry(
    (id) => gone.push([id, now]),
    () => now,
    (fn, ms) => timers.push({ at: now + ms, fn }),
  );
  const to = (t: number) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > t) break;
      const next = timers.shift()!;
      now = next.at;
      next.fn();
    }
    now = t;
  };
  return { e, gone, to };
};

describe('an unanswered sheet', () => {
  test('nobody touches it: gone after the usual minute', () => {
    const { e, gone, to } = clock();
    e.watch('a', true);
    to(10 * 60_000);
    expect(gone).toEqual([['a', PROMPT_EXPIRY_MS]]);
  });

  test('someone going through its steps keeps it; a minute after they stop, it goes', () => {
    const { e, gone, to } = clock();
    e.watch('a', true);
    for (const t of [20_000, 50_000, 80_000]) {
      to(t);
      e.active('a');
    }
    to(80_000 + PROMPT_EXPIRY_MS - 1);
    expect(gone).toEqual([]);
    to(80_000 + PROMPT_EXPIRY_MS);
    expect(gone).toEqual([['a', 80_000 + PROMPT_EXPIRY_MS]]);
  });

  test('never past the limit, which is inside the time a payment holds its site and a phone waits', () => {
    for (const [paying, most] of [
      [true, LONGEST_PAY_SHEET_MS],
      [false, LONGEST_SHEET_MS],
    ] as const) {
      const { e, gone, to } = clock();
      e.watch('a', paying);
      for (let t = 5_000; t < 400_000; t += 5_000) {
        to(t);
        e.active('a');
      }
      expect(gone).toEqual([['a', most]]);
    }
    expect(LONGEST_PAY_SHEET_MS).toBeLessThan(SPEND_RUN_HOLD_MS);
    expect(LONGEST_SHEET_MS).toBeLessThan(120_000);
  });
});
