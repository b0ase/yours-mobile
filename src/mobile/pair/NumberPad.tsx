import { Delete } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { fitAt, LAST_LEVEL } from './fit';
import { useFit } from './fitCard';
import { typeDigit } from './pairWords';

/**
 * The two digits on the other screen, typed here. Nothing is checked until the card's own button is pressed, so a slip
 * can be put right first. Two rows of keys, so the pad fits the card with everything else on it at 360 x 640.
 */
export const NumberPad = ({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) => {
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
  const fit = useFit();
  // The boxes have one size, so the digits in them do too.
  const digit = fitAt(LAST_LEVEL, fit.scale).px(26);
  const box = fit.slim ? 40 : 48;
  return (
    <div className="w-full" style={{ marginTop: fit.gap(8) }}>
      <div className="flex items-center justify-center gap-[12px]">
        <p
          className="m-0 max-w-[190px] text-left font-semibold leading-tight text-white"
          style={{ fontSize: fit.px(15) }}
        >
          {label}
        </p>
        <div className="flex shrink-0 gap-[6px]">
          <div
            className="flex gap-[6px]"
            role="status"
            aria-label={value ? `Typed ${value.split('').join(' ')}` : 'Nothing typed yet'}
            data-testid="pair-number"
            data-must=""
          >
            {[0, 1].map((i) => (
              <span
                key={i}
                className="grid place-items-center rounded-[12px] font-mono font-bold text-white"
                style={{
                  height: box,
                  width: 40,
                  fontSize: digit,
                  border: `2px solid ${i === value.length ? 'var(--bw-accent)' : '#98A2B3'}`,
                }}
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
            className="grid place-items-center border-0 bg-transparent p-0 text-white"
            style={{ height: box, width: 44, opacity: value ? 1 : 0.4 }}
          >
            <Delete size={24} aria-hidden="true" />
          </button>
        </div>
      </div>
      {['12345', '67890'].map((row) => (
        <div key={row} className="flex gap-[6px]" style={{ marginTop: fit.slim ? 4 : 6 }} data-must="">
          {[...row].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => press(d)}
              className="grid min-w-0 flex-1 place-items-center rounded-[12px] bg-[#17191E] p-0 font-bold leading-none text-white"
              style={{ height: fit.slim ? 44 : 48, fontSize: digit, border: '1px solid var(--bw-line, #2A2A2C)' }}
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
