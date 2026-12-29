/** Longer than the gap in a double tap; short enough that nobody waits to draw. */
export const SECOND_TAP_MS = 400;

type TapEvent = { type: string; target: unknown; preventDefault: () => void; stopPropagation: () => void };

/**
 * The second tap of a double tap lands on whatever the new screen has put there: Review, or a dot on the pad. After
 * `turned()` nothing but Cancel hears a tap for a moment. A press that was ignored has its click ignored too, however
 * late the finger lifts.
 */
export const secondTapGuard = (now: () => number = () => performance.now()) => {
  let from = -Infinity;
  let ignoring = false;
  return {
    turned: () => {
      from = now();
    },
    hear: (e: TapEvent) => {
      const early = now() - from <= SECOND_TAP_MS;
      const press = e.type === 'pointerdown';
      const ignore = press ? early : early || ignoring;
      ignoring = press && early;
      if (!ignore) return;
      if ((e.target as Element | null)?.closest?.('[data-cancel]')) return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
};
