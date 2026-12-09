import { useId } from 'react';

/** The b letter, the same path as the app glyph (brand/bwallet-glyph.svg, BPulse, ServiceBrand's BMark). */
const B_PATH = 'M45 12V44.5A33 33 0 1 1 27 72V30L45 12ZM60 57A15 15 0 1 0 60.01 57Z';

/**
 * The bottom bar's centre tab: our gold b (opens Ask b). Brand gold on every theme, a hairline dark-gold edge so it
 * reads on light themes too; a little dimmed when another tab is lit, like the lucide icons beside it.
 */
export const BTabGlyph = ({ selected = false, size = 22 }: { selected?: boolean; size?: number }) => {
  const id = 'btab' + useId().replace(/:/g, '');
  return (
    <svg
      viewBox="23 8 74 100"
      height={size}
      width={Math.round(size * 0.74)}
      aria-hidden="true"
      focusable="false"
      data-bw-tab-b
      style={{ display: 'block', overflow: 'visible', opacity: selected ? 1 : 0.85 }}
    >
      <defs>
        <linearGradient id={id} x1="0" y1="12" x2="0" y2="105" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFE58A" />
          <stop offset=".55" stopColor="#FFD24D" />
          <stop offset="1" stopColor="#C98F00" />
        </linearGradient>
      </defs>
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
    </svg>
  );
};
