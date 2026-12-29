import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Ground, Presses } from './ground';
import { APPEAR_HOLD_MS } from './sheetControls';

/** A page whose clock and drawing are ours. */
const page = () => {
  let t = 1000;
  const waiting: (() => void)[] = [];
  const g = new Ground(
    () => t,
    (then) => void waiting.push(then),
  );
  return {
    g,
    p: new Presses(() => g),
    at: (ms: number) => (t = 1000 + ms),
    draw: () => waiting.splice(0).map((f) => f()),
  };
};
const tap = (p: Presses, at: number, top = false, id = 1) => [p.down(id, at, top), p.click(id, true, at, top)];

describe('a press counts for what the person saw', () => {
  test('nothing ever lay over the page: every press counts', () => {
    const { p } = page();
    expect(tap(p, 1000)).toEqual([true, true]);
    expect(p.keyDown('Enter', false, 1000, false)).toBe(true);
    expect(p.keyDown('Enter', true, 1000, false)).toBe(true);
  });

  test('a call comes up: only the call takes a press, and only after a moment', () => {
    const { g, p, at, draw } = page();
    g.cover(true);
    g.shift();
    draw();
    at(150);
    expect([tap(p, 1150, true), tap(p, 1150)]).toEqual([
      [false, false],
      [false, false],
    ]);
    at(APPEAR_HOLD_MS);
    const now = 1000 + APPEAR_HOLD_MS;
    expect([tap(p, now, true), tap(p, now), [p.keyDown('Enter', false, now, false)]]).toEqual([
      [true, true],
      [false, false],
      [false],
    ]);
  });

  test('it is answered: the second press of a double tap does nothing, a later one does', () => {
    const { g, p, at, draw } = page();
    g.cover(true);
    g.shift();
    draw();
    at(5000);
    expect(tap(p, 6000, true)).toEqual([true, true]);
    g.cover(false);
    g.shift();
    draw();
    at(5150);
    expect(tap(p, 6150)).toEqual([false, false]);
    at(5000 + APPEAR_HOLD_MS);
    expect(tap(p, 6000 + APPEAR_HOLD_MS)).toEqual([true, true]);
  });

  test('a slow phone: the moment begins when the new picture is drawn, and a press is as old as it is', () => {
    const { g, p, at, draw } = page();
    g.shift();
    at(3000);
    expect(tap(p, 4000)).toEqual([false, false]);
    draw();
    at(3000 + APPEAR_HOLD_MS);
    // Handled late, but the finger came down while the old picture was there.
    expect(tap(p, 3900)).toEqual([false, false]);
    expect(tap(p, 4000 + APPEAR_HOLD_MS)).toEqual([true, true]);
  });

  test('two changes at once: the moment is counted from the later one', () => {
    const { g, at, draw } = page();
    g.shift();
    g.shift();
    at(500);
    draw();
    expect(g.freeAt).toBe(1500 + APPEAR_HOLD_MS);
  });

  test('begun before the change and let go long after it: never counted, finger, mouse or key', () => {
    const { g, p, at, draw } = page();
    p.down(7, 1000, false);
    p.keyDown(' ', false, 1000, false);
    p.keyDown('Enter', false, 1000, false);
    at(10);
    g.shift();
    draw();
    at(60_000);
    expect(p.click(7, true, 61_000, false)).toBe(false);
    expect(p.click(undefined, true, 61_000, false)).toBe(false); // a browser that doesn't say which pointer
    expect(p.keyUp(' ', false)).toBe(false);
    expect(p.keyDown('Enter', true, 61_000, false)).toBe(false);
    p.keyUp('Enter', false);
    expect(p.keyDown('Enter', false, 61_000, false)).toBe(true);
  });

  test('a key that was already down when this window got it', () => {
    const { g, p, at, draw } = page();
    g.shift();
    draw();
    at(60_000);
    expect(p.keyDown('Enter', true, 61_000, false)).toBe(false);
  });

  test('approvals hear of it, and one that is gone doesn’t keep the others from it', () => {
    const { g } = page();
    let heard = 0;
    g.watch(() => {
      throw new Error('gone');
    });
    const stop = g.watch(() => heard++);
    g.shift();
    stop();
    g.shift();
    expect(heard).toBe(1);
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\s+/g, ' ');
  test('every page of the wallet that opens over it has the guard', () => {
    for (const f of ['prompt-tab', 'usb-tab', 'sweep-tab']) expect(src(`../../${f}.tsx`)).toContain(' guardGround();');
    expect(src('../../mobile/calls/CallScreen.tsx')).toContain(' guardGround();');
  });
  test('an approval asks itself, at the moment it is sent, and holds its buttons again', () => {
    expect(src('./BundleSheet.tsx')).toContain('if (approve && !groundIsStill()) return; setBusy(true);');
    expect(src('./BundleSheet.tsx')).toContain('const held = hold || appearing;');
    expect(src('./AppearShield.tsx')).toContain('>= APPEAR_HOLD_MS && groundIsStill())) return;');
    expect(src('./useAppearHold.ts')).toContain('ground().watch(begin)');
  });
  test('it is told in the step that puts the call there or takes it away, not after', () => {
    const scene = src('../../mobile/calls/useScene.ts');
    expect(scene).toMatch(
      /useLayoutEffect\(\(\) => \{[^}]*ground\(\)\.cover\(scene === 'ringing'\); ground\(\)\.shift\(\);/,
    );
    expect(src('../../mobile/calls/CallScreen.tsx')).toContain('useScene(callScene(call.phase, waits), rootRef)');
  });
});
