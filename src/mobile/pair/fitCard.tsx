/* eslint-disable react-refresh/only-export-components -- the card and the hooks its parts use, together */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { fitAt, LAST_LEVEL, type Fit } from './fit';

/**
 * A card that is all on screen at once, at any text size the phone is set to (RB: every unticked permission visible,
 * nothing to scroll to). It draws itself as designed; if that doesn't fit, it gives up what matters least first, one
 * level at a time (fit.ts), and measures again before anything is painted. The buttons are never part of what can
 * scroll. If even the last level doesn't fit, the card says how many things are still below, next to the buttons, and
 * "yes" stays off until they have been on screen.
 */
const FitContext = createContext<Fit>(fitAt(0, 1));
export const useFit = () => useContext(FitContext);

const PROBE: CSSProperties = {
  position: 'absolute',
  visibility: 'hidden',
  pointerEvents: 'none',
  font: '100px/1 sans-serif',
  left: 0,
  top: 0,
};

/** How much larger than designed the phone draws text (its text-size setting), measured on a hidden letter. */
export const useTextScale = () => {
  const [scale, setScale] = useState(1);
  const watch = useRef<ResizeObserver | null>(null);
  const probe = useCallback((el: HTMLSpanElement | null) => {
    watch.current?.disconnect();
    watch.current = null;
    if (!el) return;
    const read = () => setScale(Math.max(1, el.offsetHeight / 100 || 1));
    read();
    if (typeof ResizeObserver === 'undefined') return;
    watch.current = new ResizeObserver(read);
    watch.current.observe(el);
  }, []);
  return {
    scale,
    probe: (
      <span ref={probe} style={PROBE} aria-hidden="true">
        b
      </span>
    ),
  };
};

/**
 * `children`: what the card says. Anything a person must have seen before saying yes has `data-must`.
 * `foot`: the buttons, always on screen; `seen` is false while something marked is still below.
 * `sheet`: as tall as what it holds, from the bottom of the screen, and never past the top.
 */
export const FitCard = ({
  children,
  foot,
  sheet,
  className = '',
  footStyle,
}: {
  children: ReactNode;
  foot: (seen: boolean) => ReactNode;
  sheet?: boolean;
  className?: string;
  footStyle?: CSSProperties;
}) => {
  const { scale, probe } = useTextScale();
  const [level, setLevel] = useState(0);
  /** `unseen`: how many marked things have not been on screen yet. `more`: some are below right now. */
  const [{ unseen, more }, setBelow] = useState({ unseen: 0, more: false });
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const seenEls = useRef(new Set<Element>());

  /** Counts what is marked and has not been wholly on screen yet. */
  const look = useCallback(() => {
    const b = body.current;
    if (!b) return;
    const { top, bottom } = b.getBoundingClientRect();
    let unseen = 0;
    let more = false;
    for (const el of b.querySelectorAll('[data-must]')) {
      const r = el.getBoundingClientRect();
      const out = r.bottom > bottom + 1;
      more ||= out;
      // One taller than the room there is has been seen when its end comes by.
      if (!out && (r.top >= top - 1 || r.height > bottom - top)) seenEls.current.add(el);
      if (!seenEls.current.has(el)) unseen++;
    }
    setBelow((was) => (was.unseen === unseen && was.more === more ? was : { unseen, more }));
  }, []);

  // Another window size, or another text size: start again from the card as designed.
  useLayoutEffect(() => {
    const el = card.current?.parentElement;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let was = `${el.clientWidth}x${el.clientHeight}`;
    const o = new ResizeObserver(() => {
      const now = `${el.clientWidth}x${el.clientHeight}`;
      if (now === was) return;
      was = now;
      setLevel(0);
    });
    o.observe(el);
    return () => o.disconnect();
  }, []);
  useLayoutEffect(() => setLevel(0), [scale]);
  // After every draw: something may have opened, or a font arrived. It only ever gets smaller while the card is open, so
  // nothing jumps back and forth under a finger. It ends at the last level.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- every draw is to be measured
  useLayoutEffect(() => {
    const b = body.current;
    if (!b) return;
    if (b.scrollHeight > b.clientHeight + 1 && level < LAST_LEVEL) setLevel(level + 1);
    else look();
  });

  const fit = fitAt(level, scale);
  return (
    <FitContext.Provider value={fit}>
      <div
        ref={card}
        data-fit-level={level}
        className={`relative mx-auto flex min-h-0 w-full max-w-md flex-col ${sheet ? 'max-h-full' : 'flex-1'} ${className}`}
      >
        {probe}
        <div
          ref={body}
          onScroll={look}
          data-fit-body=""
          className={`flex min-h-0 flex-col items-center overflow-y-auto text-center ${sheet ? 'flex-initial' : 'flex-1 sm:flex-initial'}`}
        >
          {children}
        </div>
        <div className="shrink-0" style={{ paddingTop: fit.slim ? 6 : fit.gap(12), ...footStyle }}>
          {(more || unseen > 0) && (
            <button
              type="button"
              onClick={() => body.current?.scrollBy({ top: body.current.clientHeight * 0.8, behavior: 'smooth' })}
              className="mb-[6px] block w-full rounded-[10px] border-0 p-[6px] text-center font-bold"
              style={{ background: '#F5A524', color: '#000', fontSize: fit.px(15) }}
              data-testid="fit-below"
            >
              {unseen ? `${unseen} more below ↓` : 'More below ↓'}
            </button>
          )}
          {foot(unseen === 0)}
        </div>
      </div>
    </FitContext.Provider>
  );
};
