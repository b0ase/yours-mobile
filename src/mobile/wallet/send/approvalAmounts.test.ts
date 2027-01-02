import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { AMOUNTS_DISAGREE, amountsProblem, sheetProblem } from './approvalAmounts';

describe("the approval's amounts must agree", () => {
  test('the recipients, plus the fee, make the total', () => {
    expect(amountsProblem([1000], 1000)).toBeNull();
    expect(amountsProblem([1000, 500], 1520, 20)).toBeNull();
  });
  test('anything else is refused, and says why', () => {
    const bad: [number[], number, number?][] = [
      [[1000], 50_000_000],
      [[1000], 999],
      [[1000], 1000, 20],
      [[], 0],
      [[0], 0],
      [[-5, 10], 5],
      [[NaN], NaN],
      [[0.5, 0.5], 1],
      [[1000], 990, -10],
    ];
    for (const [each, total, fee] of bad) expect(amountsProblem(each, total, fee)).toBe(AMOUNTS_DISAGREE);
  });
  test('a sheet whose lines are all in sats', () => {
    const line = (sats?: number) => ({ sats });
    expect(sheetProblem([line(1000), line(20)], 1020)).toBeNull();
    expect(sheetProblem([line(1000)], 50_000_000)).toBe(AMOUNTS_DISAGREE);
    // Nothing to compare: a line in words, or no total.
    expect(sheetProblem([line(), line(20)], 1020)).toBeNull();
    expect(sheetProblem([line(20)], undefined)).toBeNull();
  });
  test('the Send page checks before the approval opens, and sends everything only after asking the row itself', () => {
    const page = readFileSync(new URL('../../../pages/BsvWallet.tsx', import.meta.url), 'utf8');
    const at = (t: string) => {
      expect(page).toContain(t);
      return page.indexOf(t);
    };
    expect(at('const problem = amountsProblem(')).toBeLessThan(at('icon: bsvCoin,'));
    expect(at('const everything = sendsEverything(')).toBeLessThan(at('sendAllBsv.execute('));
    expect(page.split('sendAllBsv.execute(')).toHaveLength(2);
  });
});
