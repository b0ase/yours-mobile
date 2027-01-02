import type { CSSProperties } from 'react';
import { coinCheckLine, useCoinCheck } from '../utils/coinCheck';

/** Beside every balance while its coins are still being checked (utils/coinCheck.ts); nothing once it is whole. */
export const CoinCheckNote = ({
  short,
  before = '',
  fmt,
  className,
  style,
}: {
  short?: 'line' | 'word';
  /** What joins it to the text before it (" · "). */
  before?: string;
  /** Satoshis in the screen's unit. Left out while amounts are hidden. */
  fmt?: (sats: number) => string;
  className?: string;
  style?: CSSProperties;
}) => {
  const line = coinCheckLine(useCoinCheck(), short, fmt);
  if (!line) return null;
  return (
    <span role={short === 'word' ? undefined : 'status'} data-testid="coin-check" className={className} style={style}>
      {before}
      {line}
    </span>
  );
};
