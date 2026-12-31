import { Delete } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { typeDigit } from './pairWords';

/**
 * The two digits on the other screen, typed here. Nothing is checked until the card's own button is pressed, so a slip
 * can be put right first. Two rows of keys, so the pad fits the card with everything else on it at 360 x 640.
 */
export const NumberPad = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => {
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const press = (key: string) => {
    const { value: now, onChange: set } = latest.current;
    const next = typeDigit(now, key);
    if (next !== now) set(next);
  };
  // A computer's own keyboard works too.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || !(e.key === 'Backspace' || /^\d$/.test(e.key))) return;
      e.preventDefault();
      press(e.key);
    };
    window.addEventListener('keydown', down);
    return () => window.removeEventListener('keydown', down);
  }, []);
  return (
    <div className="mt-2 w-full">
      <div className="flex items-center justify-center gap-3">
        <p className="m-0 max-w-[190px] text-left text-[15px] font-semibold leading-tight text-white">
          Type the two digits on that computer&apos;s screen
        </p>
        <div className="flex shrink-0 gap-1.5">
          <div
            className="flex gap-1.5"
            role="status"
            aria-label={value ? `Typed ${value.split('').join(' ')}` : 'Nothing typed yet'}
            data-testid="pair-number"
          >
            {[0, 1].map((i) => (
              <span
                key={i}
                className="grid h-12 w-10 place-items-center rounded-xl font-mono text-[28px] font-bold text-white"
                style={{ border: `2px solid ${i === value.length ? 'var(--bw-accent)' : '#98A2B3'}` }}
              >
                {value[i] ?? ''}
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => press('Backspace')}
            disabled={!value}
            aria-label="Delete the last digit"
            className="grid h-12 w-11 place-items-center border-0 bg-transparent p-0 text-white"
            style={{ opacity: value ? 1 : 0.4 }}
          >
            <Delete size={24} aria-hidden="true" />
          </button>
        </div>
      </div>
      {['12345', '67890'].map((row) => (
        <div key={row} className="mt-1.5 flex gap-1.5">
          {[...row].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => press(d)}
              className="grid h-12 min-w-0 flex-1 place-items-center rounded-xl bg-[#17191E] p-0 text-[22px] font-bold text-white"
              style={{ border: '1px solid var(--bw-line, #2A2A2C)' }}
              data-digit={d}
            >
              {d}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
};
