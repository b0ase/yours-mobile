import { MonitorSmartphone, TriangleAlert } from 'lucide-react';
import type { PairWords } from './pairWords';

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
      className="min-h-[48px] flex-1 rounded-xl border-0 py-3 text-[15px] font-bold text-white"
      style={{ background: '#17191E' }}
      data-testid="pair-stop"
    >
      {words.stop}
    </button>
    <button
      type="button"
      disabled={disabled}
      onClick={onYes}
      className="min-h-[48px] flex-[2] rounded-xl border-0 px-2 py-3 text-[15px] font-bold"
      style={{ background: 'var(--bw-accent)', color: '#000', opacity: disabled ? 0.4 : 1 }}
      data-testid={yesTestId}
    >
      {words.yes}
    </button>
  </div>
);
