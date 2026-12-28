import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOwnPaymentGate } from './ownPayments';
import { createSealFirst } from './sealFirst';

const setup = () => {
  const gate = createOwnPaymentGate();
  const timers = new Map<number, () => void>();
  let n = 0;
  const s = createSealFirst(gate, 100, {
    set: (fn) => (timers.set(++n, fn), n),
    clear: (h) => void timers.delete(h as number),
  });
  return { gate, s, timers };
};

describe('a seal goes ahead of the device sync', () => {
  test('the sync steps aside from the first check to the end of the payment', () => {
    const { gate, s, timers } = setup();
    s.hold('a');
    expect(gate.waiting()).toBe(true);
    s.hold('a'); // signed: the payment comes next
    expect(timers.size).toBe(1);
    s.release('a');
    expect(gate.waiting()).toBe(false);
    expect(timers.size).toBe(0);
  });
  test('a site that goes away lets go by itself', () => {
    const { gate, s, timers } = setup();
    s.hold('a');
    s.hold('a');
    for (const f of [...timers.values()]) f();
    expect(gate.waiting()).toBe(false);
  });
  test("one site's end is not another's, and letting go twice is once", () => {
    const { gate, s } = setup();
    s.hold('a');
    s.hold('b');
    s.release('a');
    s.release('a');
    s.release('never held');
    expect(gate.waiting()).toBe(true);
    s.release('b');
    expect(gate.waiting()).toBe(false);
  });
});

describe('background.ts', () => {
  const bg = readFileSync(join(import.meta.dir, '..', 'background.ts'), 'utf8');
  test('held before the readiness check, kept after the signature, let go when the sign fails or the payment ends', () => {
    const fn = bg.slice(bg.indexOf('const processCWICreateSignature'), bg.indexOf('const processCWIEncrypt'));
    const first = fn.indexOf('sealFirst.hold(sealSite)');
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(fn.indexOf('await sealStorageReady('));
    expect(fn.lastIndexOf('sealFirst.hold(sealSite)')).toBeGreaterThan(fn.indexOf('await signApprovedSeal('));
    expect(fn.slice(fn.indexOf('} catch (error) {'))).toContain('sealFirst.release(sealSite)');
    const at = bg.indexOf('const donePay = () => {');
    const pay = bg.slice(at, bg.indexOf('.finally(donePay)', at));
    expect(pay).toContain('sealFirst.release(sealSiteKey)');
  });
});
