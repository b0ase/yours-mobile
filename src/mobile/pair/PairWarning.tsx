import { MonitorSmartphone, TriangleAlert } from 'lucide-react';
import type { PairWords } from './pairWords';

/** Keeps a plain button's shape on a light theme, where its fill is the page's own white. */
const EDGE = '1px solid var(--bw-line, #2A2A2C)';

/** Off: an outline with no fill, its words still easy to read (4.5:1 or more in every theme). */
const OFF = { background: 'transparent', color: '#98A2B3', border: '1px dashed #98A2B3' };

/** The first thing on a pairing card: what saying yes does, and when to stop (pairWords.ts). */
export const PairWarning = ({ words }: { words: PairWords }) => {
  const colour = words.strong ? '#F04438' : '#F5A524';
  const Icon = words.strong ? TriangleAlert : MonitorSmartphone;
  return (
    <div
      role="alert"
      data-testid="pair-warning"
      data-strong={words.strong || undefined}
      className="w-full rounded-2xl px-3.5 py-3 text-left"
      style={{ border: `2px solid ${colour}`, background: `${colour}1f` }}
    >
      <div className="flex items-start gap-2.5">
        <Icon size={24} color={colour} className="mt-px shrink-0" aria-hidden="true" />
        <p className="m-0 text-[18px] font-bold leading-[1.25] text-white">{words.title}</p>
      </div>
      <p className="mb-0 mt-1.5 text-[15px] leading-[1.35] text-white">{words.body}</p>
      {words.extra && <p className="mb-0 mt-1.5 text-[15px] font-bold leading-[1.35] text-white">{words.extra}</p>}
    </div>
  );
};

/** One plain step before the button works: ticked by the person, never by the card. */
export const PairTick = ({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) => (
  <button
    type="button"
    role="checkbox"
    aria-checked={on}
    onClick={() => onChange(!on)}
    className="mb-2 flex min-h-[48px] w-full items-center gap-3 rounded-xl bg-[#17191E] px-3 py-2 text-left"
    style={{ border: EDGE }}
    data-testid="pair-tick"
  >
    <span
      className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-lg font-bold"
      style={{
        border: '2px solid var(--bw-accent)',
        background: on ? 'var(--bw-accent)' : 'transparent',
        color: '#000',
      }}
      aria-hidden="true"
    >
      {on ? '✓' : ''}
    </span>
    <span className="text-[15px] font-semibold text-white">{label}</span>
  </button>
);

/** The two buttons, held at the bottom of the card. */
export const PairButtons = ({
  words,
  onStop,
  onYes,
  disabled,
  yesTestId,
}: {
  words: PairWords;
  onStop: () => void;
  onYes: () => void;
  disabled?: boolean;
  yesTestId?: string;
}) => (
  <div className="flex w-full gap-3">
    <button
      type="button"
      onClick={onStop}
      className={`min-h-[48px] rounded-xl px-2 text-[15px] font-bold leading-tight text-white ${words.stop.length > 8 ? 'flex-[1.3]' : 'flex-1'}`}
      style={{ background: '#17191E', border: EDGE }}
      data-testid="pair-stop"
    >
      {words.stop}
    </button>
    <button
      type="button"
      disabled={disabled}
      onClick={onYes}
      className={`min-h-[48px] rounded-xl px-2 text-[15px] font-bold leading-tight ${words.stop.length > 8 ? 'flex-1' : 'flex-[2]'}`}
      style={disabled ? OFF : { background: 'var(--bw-accent)', color: '#000', border: '1px solid transparent' }}
      data-testid={yesTestId}
    >
      {words.yes}
    </button>
  </div>
);
