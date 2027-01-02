import { MonitorSmartphone, TriangleAlert } from 'lucide-react';
import { useFit } from './fitCard';
import type { PairWords } from './pairWords';

/** Keeps a plain button's shape on a light theme, where its fill is the page's own white. */
const EDGE = '1px solid var(--bw-line, #2A2A2C)';

/** Off: an outline with no fill, its words still easy to read (4.5:1 or more in every theme). */
const OFF = { background: 'transparent', color: '#98A2B3', border: '1px dashed #98A2B3' };

/** The first thing on a pairing card: what saying yes does, and when to stop (pairWords.ts). */
export const PairWarning = ({ words }: { words: PairWords }) => {
  const fit = useFit();
  const colour = words.strong ? '#F04438' : '#F5A524';
  const Icon = words.strong ? TriangleAlert : MonitorSmartphone;
  const body = { fontSize: fit.px(15), marginTop: fit.gap(6), marginBottom: 0 };
  return (
    <div
      role="alert"
      data-testid="pair-warning"
      data-must=""
      data-strong={words.strong || undefined}
      className="w-full rounded-[16px] text-left"
      style={{
        border: `2px solid ${colour}`,
        background: `${colour}1f`,
        padding: fit.tight ? '7px 10px' : '12px 14px',
      }}
    >
      <div className="flex items-start gap-[10px]">
        <Icon size={fit.slim ? 20 : 24} color={colour} className="mt-px shrink-0" aria-hidden="true" />
        <p className="m-0 font-bold leading-[1.25] text-white" style={{ fontSize: fit.px(18) }}>
          {words.title}
        </p>
      </div>
      <p className="leading-[1.35] text-white" style={body}>
        {words.body}
      </p>
      {words.extra && (
        <p className="font-bold leading-[1.35] text-white" style={body}>
          {words.extra}
        </p>
      )}
    </div>
  );
};

/** The square of a tick box. `due`: a step still to do, in the accent colour. */
export const TickBox = ({ on, size, due }: { on: boolean; size: number; due?: boolean }) => (
  <span
    className="grid shrink-0 place-items-center"
    style={{
      width: size,
      height: size,
      borderRadius: size / 4,
      border: `2px solid ${on || due ? 'var(--bw-accent)' : '#98A2B3'}`,
      background: on ? 'var(--bw-accent)' : 'transparent',
    }}
    aria-hidden="true"
  >
    {on && (
      <svg viewBox="0 0 12 12" width={size * 0.6} height={size * 0.6} fill="none" stroke="#000" strokeWidth="2.2">
        <path d="M1.5 6.5 4.7 9.5 10.5 2.5" />
      </svg>
    )}
  </span>
);

/** One plain step before the button works: ticked by the person, never by the card. */
export const PairTick = ({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) => {
  const fit = useFit();
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className="flex w-full items-center gap-[12px] rounded-[12px] bg-[#17191E] text-left"
      style={{
        border: EDGE,
        minHeight: fit.slim ? 44 : 48,
        padding: `${fit.tight ? 4 : 8}px 12px`,
        marginBottom: fit.slim ? 5 : 8,
      }}
      data-testid="pair-tick"
    >
      <TickBox on={on} size={fit.slim ? 24 : 28} due />
      <span className="font-semibold leading-[1.25] text-white" style={{ fontSize: fit.px(15) }}>
        {label}
      </span>
    </button>
  );
};

/** The two buttons, held at the bottom of the card. */
export const PairButtons = ({
  words,
  onStop,
  onYes,
  disabled,
  yesTestId,
}: {
  words: Pick<PairWords, 'stop' | 'yes'>;
  onStop: () => void;
  onYes: () => void;
  disabled?: boolean;
  yesTestId?: string;
}) => {
  const fit = useFit();
  const long = words.stop.length > 8;
  const size = { minHeight: fit.slim ? 44 : 48, fontSize: fit.px(15), padding: '3px 8px' };
  return (
    <div className="relative flex w-full" style={{ gap: fit.slim ? 8 : 12 }}>
      <button
        type="button"
        onClick={onStop}
        className={`rounded-[12px] font-bold leading-tight text-white ${long ? 'flex-[1.3]' : 'flex-1'}`}
        style={{ ...size, background: '#17191E', border: EDGE }}
        data-testid="pair-stop"
      >
        {words.stop}
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={onYes}
        className={`rounded-[12px] font-bold leading-tight ${long ? 'flex-1' : 'flex-[2]'}`}
        style={{
          ...size,
          ...(disabled ? OFF : { background: 'var(--bw-accent)', color: '#000', border: '1px solid transparent' }),
        }}
        data-testid={yesTestId}
      >
        {words.yes}
      </button>
      {/* "Yes" is off at first: a screen reader hears when it comes on. */}
      <div role="status" className="sr-only">
        {disabled ? '' : `You can now press: ${words.yes}`}
      </div>
    </div>
  );
};
