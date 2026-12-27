/** Owner, 27 Dec 2026: "If you untick permissions you must show them in the card with no scrolling." */
import { describe, expect, test } from 'bun:test';
import { cappedPx, manySteps, packSteps, rowSeen } from './choiceSteps';

describe('lines go on as many steps as they need', () => {
  test('every line is on exactly one step, in order, and no step is taller than the room', () => {
    for (const room of [44, 100, 175, 300])
      for (let n = 0; n <= 12; n++) {
        const heights = Array.from({ length: n }, (_, i) => 44 + ((i * 37) % 90));
        const steps = packSteps(heights, room);
        expect(steps.flat()).toEqual(heights.map((_, i) => i));
        for (const s of steps)
          if (s.length > 1) expect(s.reduce((h, i) => h + heights[i], 0)).toBeLessThanOrEqual(room);
      }
  });

  test('what fits stays on one step; a line taller than the room gets its own', () => {
    expect(packSteps([44, 44, 44], 132)).toEqual([[0, 1, 2]]);
    expect(packSteps([44, 44, 44], 131)).toEqual([[0, 1], [2]]);
    expect(packSteps([44, 400, 44], 100)).toEqual([[0], [1], [2]]);
    expect(packSteps([44, 44], -20)).toEqual([[0], [1]]);
    // The step on screen starts where it did, and nothing before it is lost.
    expect(packSteps([44, 44, 44, 44], 140, 2)).toEqual([
      [0, 1],
      [2, 3],
    ]);
    expect(packSteps([44, 44], 100, -1)).toEqual([[0, 1]]);
  });
});

describe('a line counts as read only when all of it was on screen', () => {
  const area = { top: 100, bottom: 300 };
  test('whole, cut off, and with no size', () => {
    expect(rowSeen({ top: 120, bottom: 180 }, area, {})).toBe(true);
    expect(rowSeen({ top: 270, bottom: 330 }, area, {})).toBe(false);
    expect(rowSeen({ top: 0, bottom: 0 }, { top: 0, bottom: 0 }, {})).toBe(false);
  });

  test('a short line half seen twice is still not read; a line taller than the card needs both its ends', () => {
    const short = {};
    expect(rowSeen({ top: 270, bottom: 330 }, area, short)).toBe(false);
    expect(rowSeen({ top: 80, bottom: 140 }, area, short)).toBe(false);
    const tall = {};
    expect(rowSeen({ top: 110, bottom: 500 }, area, tall)).toBe(false);
    expect(rowSeen({ top: -100, bottom: 290 }, area, tall)).toBe(true);
  });
});

test('large text is capped only past the cap', () => {
  expect(cappedPx(18, 1, 1.15)).toBe(18);
  expect(cappedPx(18, 2, 1.15) * 2).toBeCloseTo(18 * 1.15, 1);
});

describe('a payment and who it pays', () => {
  const at = (of: (string | undefined)[], lead = 10) => ({ of, lead: of.map((g) => (g ? lead : 0)) });

  test('stay on one step when they fit on one', () => {
    // A 40 line, then a payment of 30 + 20 + 20: it would start on the first step and end on the second.
    expect(packSteps([40, 30, 20, 20], 90, 0, at([undefined, 'p', 'p', 'p']))).toEqual([[0], [1, 2, 3]]);
    // Two payments share a step when both fit whole.
    expect(packSteps([20, 20, 20, 20], 90, 0, at(['p', 'p', 'q', 'q']))).toEqual([[0, 1, 2, 3]]);
  });

  test('too many for one step: the next one leaves room for the line that says whose they are', () => {
    // 30 + 30 + 30 fill the first; after it, 10 of the 90 is the repeated line, so only two 30s fit, never three.
    expect(packSteps([30, 30, 30, 30, 30, 30], 90, 0, at(['p', 'p', 'p', 'p', 'p', 'p']))).toEqual([
      [0, 1, 2],
      [3, 4],
      [5],
    ]);
  });

  test('the heading is never left alone at the foot of a step', () => {
    expect(packSteps([60, 30, 30, 30, 30], 90, 0, at([undefined, 'p', 'p', 'p', 'p']))).toEqual([[0], [1, 2, 3], [4]]);
  });
});

test('a card that would take many steps in large text gives up some of it; at the usual size nothing changes', () => {
  expect([manySteps(4, 2, 0), manySteps(5, 2, 0), manySteps(8, 2, 1), manySteps(9, 2, 1)]).toEqual([
    false,
    true,
    false,
    true,
  ]);
  // Never as far as shortening a site's words, and not for a phone at 100%.
  expect([manySteps(40, 2, 2), manySteps(40, 1, 0)]).toEqual([false, false]);
});
