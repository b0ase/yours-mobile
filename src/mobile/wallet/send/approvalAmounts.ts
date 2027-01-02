/** The approval's amounts must agree: what each recipient gets, plus the fee, is the total. For every kind of send. Pure. */

type Num = number | bigint;

export const AMOUNTS_DISAGREE =
  "The amounts on this page don't add up to the total, so nothing can be sent. Go back and enter the amount again.";

/** In whole units (sats, a token's smallest unit). Returns why they can't be approved, or null. */
export const amountsProblem = (each: readonly Num[], total: Num, fee: Num = 0): string | null => {
  if (!each.length || [...each, total, fee].some((n) => typeof n === 'number' && !Number.isSafeInteger(n)))
    return AMOUNTS_DISAGREE;
  const amounts = each.map(BigInt);
  if (amounts.some((n) => n < 0n) || BigInt(fee) < 0n || BigInt(total) <= 0n) return AMOUNTS_DISAGREE;
  return amounts.reduce((a, n) => a + n, BigInt(fee)) === BigInt(total) ? null : AMOUNTS_DISAGREE;
};

/** Why a sheet whose lines are all in sats can't be approved: they don't make the total. Other sheets: null. */
export const sheetProblem = (lines: readonly { sats?: number }[], totalSats: number | undefined): string | null => {
  if (totalSats === undefined || !lines.length || lines.some((l) => l.sats === undefined)) return null;
  return lines.reduce((n, l) => n + l.sats!, 0) === totalSats ? null : AMOUNTS_DISAGREE;
};
