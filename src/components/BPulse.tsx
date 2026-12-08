import { useId, type CSSProperties } from 'react';
import { motion, useReducedMotion } from 'framer-motion';

/**
 * The loading sign (owner, 8 Dec 2026: "instead of a loading sign we should have the 'b' logo pulse when something
 * is loading"): the gold b mark breathing gently, in place of spinners and bare "Loading…" text.
 *
 * Same letter and gradient as the app glyph (src/mobile/brand/bwallet-glyph.svg, ServiceBrand's BMark), drawn inline
 * so it shows at once with no image to fetch. The b keeps its brand gold on every theme and paints no background;
 * a hairline dark-gold edge keeps it visible on light and yellow surfaces.
 * With reduced motion it holds still, dimmed.
 */

const B_PATH = 'M45 12V44.5A33 33 0 1 1 27 72V30L45 12ZM60 57A15 15 0 1 0 60.01 57Z';

/** One breath: opacity and scale up and back, 1.2 s ease-in-out, forever. Reduced motion: still and dimmed. */
// eslint-disable-next-line react-refresh/only-export-components
export const bPulseMotion = (reduce: boolean) =>
  reduce
    ? { animate: { opacity: 0.6, scale: 1 }, transition: { duration: 0 } }
    : {
        animate: { opacity: [0.45, 1, 0.45], scale: [0.9, 1.04, 0.9] },
        transition: { duration: 1.2, ease: 'easeInOut' as const, repeat: Infinity },
      };

export type BPulseProps = {
  /** Height of the b: a number is pixels, a string any CSS length. Default 32. */
  size?: number | string;
  /** What a screen reader hears. Default "Loading". */
  label?: string;
  className?: string;
  style?: CSSProperties;
  /** Force the reduced-motion look (tests); by default it follows the device setting. */
  reduceMotion?: boolean;
  /** Inside something that already announces itself (its own role="status" text): hidden from screen readers. */
  decorative?: boolean;
};

export const BPulse = ({
  size = 32,
  label = 'Loading',
  className,
  style,
  reduceMotion,
  decorative = false,
}: BPulseProps) => {
  const prefersReduced = useReducedMotion();
  const reduce = reduceMotion ?? !!prefersReduced;
  const id = 'bpulse' + useId().replace(/:/g, '');
  const h = typeof size === 'number' ? `${size}px` : size;
  const { animate, transition } = bPulseMotion(reduce);
  return (
    <span
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      data-testid="b-pulse"
      data-reduced={reduce ? 'true' : undefined}
      className={`inline-flex items-center justify-center shrink-0 ${className ?? ''}`.trim()}
      style={{ height: h, width: h, lineHeight: 0, ...style }}
    >
      <motion.svg
        viewBox="23 8 74 100"
        aria-hidden="true"
        focusable="false"
        style={{ height: '100%', width: 'auto', display: 'block', overflow: 'visible' }}
        initial={reduce ? false : { opacity: 0.45, scale: 0.9 }}
        animate={animate}
        transition={transition}
      >
        <defs>
          <linearGradient id={id} x1="0" y1="12" x2="0" y2="105" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#FFE58A" />
            <stop offset=".55" stopColor="#FFD24D" />
            <stop offset="1" stopColor="#C98F00" />
          </linearGradient>
        </defs>
        {/* A hairline dark-gold edge so the gold letter still reads on white, paper and yellow surfaces. */}
        <path
          fillRule="evenodd"
          fill={`url(#${id})`}
          d={B_PATH}
          stroke="#7a5600"
          strokeOpacity={0.5}
          strokeWidth={1}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </motion.svg>
    </span>
  );
};
