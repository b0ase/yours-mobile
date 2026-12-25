import { FEE_PER_KB } from './constants';

/** The most a custom fee rate may be (sat/kb): ten times the default. A higher one only burns money. */
export const MAX_FEE_PER_KB = 1000;

/** The stored custom fee rate, or the default when it is missing, not a number or out of range. */
export const safeFeeRate = (rate: unknown): number =>
  typeof rate === 'number' && Number.isFinite(rate) && rate >= 1 && rate <= MAX_FEE_PER_KB ? rate : FEE_PER_KB;
