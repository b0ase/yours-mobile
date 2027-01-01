/**
 * What a pairing card gives up, and in which order, when it doesn't fit (fitCard.tsx):
 *   1 the gaps
 *   2, 3 the grey explanations go back towards their designed size
 *   4 the explanations that only repeat; the permissions two by two
 *   5 to 8 the words that matter, last of all back to their designed size. Never smaller than that.
 */
export const LAST_LEVEL = 8;
/** How far each kind of text follows the phone's text size, by level. */
const GROWTH = {
  small: [9, 9, 1.3, 1, 1, 1, 1, 1, 1],
  main: [9, 9, 9, 9, 9, 1.5, 1.3, 1.15, 1],
} as const;

export type Fit = {
  level: number;
  /** The phone's text size: 1 as designed, 2 twice as large. */
  scale: number;
  tight: boolean;
  slim: boolean;
  /** A font size in CSS px for text designed at `px`. */
  px: (px: number, kind?: 'small' | 'main') => number;
  /** A gap designed at `px`. */
  gap: (px: number) => number;
};

export const fitAt = (level: number, scale: number): Fit => ({
  level,
  scale,
  tight: level >= 1,
  slim: level >= 4,
  px: (px, kind = 'main') => (px * Math.min(scale, GROWTH[kind][level])) / scale,
  gap: (px) => Math.round(level >= 4 ? px / 3 : level >= 1 ? px / 2 : px),
});

/** How long "yes" stays off after a card appears: the second tap of a double tap never answers the card after it. */
export const HOLD_MS = 600;
