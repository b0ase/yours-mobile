import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOwnPaymentGate } from './ownPayments';
import { createSealFirst } from './sealFirst';

const setup = () => {
  const gate = createOwnPaymentGate();
  let t = 0;
  let n = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const s = createSealFirst(
    gate,
    { maxMs: 150, askMs: 25, asks: 4, windowMs: 180 },
    {
      now: () => t,
      set: (fn, ms) => (timers.set(++n, { at: t + ms, fn }), n),
      clear: (h) => void timers.delete(h as number),
    },
  );
  const pass = (ms: number) => {
    t += ms;
    for (const [id, x] of [...timers]) {
      if (x.at > t) continue;
      timers.delete(id);
      x.fn();
    }
  };
  return { gate, s, timers, pass };
};

describe('a seal goes ahead of the device sync', () => {
  test('while the wallet checks it is ready, and from the approval to the end of the payment', () => {
    const { gate, s, timers } = setup();
    s.hold('a');
    expect(gate.waiting()).toBe(true);
    s.release('a'); // the sheet is up
    expect(gate.waiting()).toBe(false);
    s.hold('a', true);
    expect(gate.waiting()).toBe(true);
    s.release('a');
    expect(gate.waiting()).toBe(false);
    expect(timers.size).toBe(0);
  });

  test('each of four quick asks holds: the first and three retries while the wallet is busy', () => {
    const { gate, s, pass } = setup();
    for (let i = 0; i < 4; i++) {
      const letGo = s.hold('a');
      expect(gate.waiting()).toBe(true);
      pass(20); // the readiness check gave up
      letGo();
      pass(3);
    }
    s.hold('a');
    expect(gate.waiting()).toBe(false);
  });

  test('a site that keeps asking without an approval holds the sync 100 in every 180, never longer', () => {
    const { gate, s, pass } = setup();
    let waited = 0;
    for (let i = 0; i < 720; i++) {
      s.hold('a');
      if (gate.waiting()) waited++;
      pass(1);
    }
    expect(waited).toBe(400);
  });

  test('a waiting sync never slips in as an approved seal takes over from an ask', async () => {
    const { gate, s } = setup();
    s.hold('a');
    let woke = false;
    void gate.idle().then(() => (woke = true));
    s.hold('a', true);
    await Promise.resolve();
    expect(woke).toBe(false);
    s.release('a');
    await Promise.resolve();
    expect(woke).toBe(true);
  });

  test('an approved seal whose site goes away lets go by itself', () => {
    const { gate, s, pass } = setup();
    s.hold('a', true);
    pass(149);
    expect(gate.waiting()).toBe(true);
    pass(1);
    expect(gate.waiting()).toBe(false);
  });

  test('a second seal right after an approved one is not made to wait', () => {
    const { gate, s } = setup();
    s.hold('a');
    s.release('a');
    s.hold('a', true);
    s.release('a');
    s.hold('a');
    expect(gate.waiting()).toBe(true);
  });

  test("one site's end is not another's, and letting go twice is once", () => {
    const { gate, s } = setup();
    s.hold('a', true);
    s.hold('b', true);
    s.release('a');
    s.release('a');
    s.release('never held');
    expect(gate.waiting()).toBe(true);
    s.release('b');
    expect(gate.waiting()).toBe(false);
  });
});

describe('each hold lets go of itself only', () => {
  test("another tab's failed call never ends an approved seal's hold", () => {
    const { gate, s } = setup();
    const second = s.hold('a'); // a second tab, still being checked
    s.hold('a', true); // the first tab's seal is approved
    second();
    expect(gate.waiting()).toBe(true);
    s.hold('a')();
    expect(gate.waiting()).toBe(true);
    s.release('a');
    expect(gate.waiting()).toBe(false);
  });
  test('locking the wallet, or another account, lets go of everything', () => {
    const { gate, s, timers } = setup();
    s.hold('a', true);
    s.hold('b', true);
    s.clear();
    expect(gate.waiting()).toBe(false);
    expect(timers.size).toBe(0);
  });
});

describe('background.ts', () => {
  const bg = readFileSync(join(import.meta.dir, '..', 'background.ts'), 'utf8');
  test("let go when the approved seal's payment ends, and only then; and when the wallet closes", () => {
    const at = bg.indexOf('const donePay = () => {');
    expect(bg.slice(at, bg.indexOf('.finally(donePay)', at))).toContain('if (isSeal) sealFirst.release(sealSiteKey)');
    const close = bg.slice(bg.indexOf('const dropWalletContextAndClose ='), bg.indexOf('const dropWalletContext ='));
    expect(close).toContain('sealFirst.clear()');
  });
});
