import { useLayoutEffect, useRef, type MutableRefObject } from 'react';

/** Nothing is drawn while the page is out of sight, so the wait for it ends after this long. */
const SURELY_MS = 1_000;
/** A press can't have waited longer than this; an older time comes from another clock. */
const WAITED_MOST_MS = 10_000;

/**
 * Since when something opened has really been on the screen (performance.now), undefined until it is. Drawing it can take
 * longer than a finger does to tap twice, on a slow phone: counted from when drawing began, the second tap would pass for
 * an answer to what it says.
 */
export const useOnScreen = (show: boolean): MutableRefObject<number | undefined> => {
  const since = useRef<number>();
  useLayoutEffect(() => {
    since.current = undefined;
    if (!show) return;
    const seen = () => void (since.current ??= performance.now());
    // The first frame draws it. By the second, it is there to be read.
    let frame = requestAnimationFrame(() => void (frame = requestAnimationFrame(seen)));
    const surely = setTimeout(seen, SURELY_MS);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(surely);
      since.current = undefined;
    };
  }, [show]);
  return since;
};

/** When the finger came down, which on a busy phone is earlier than when the page hears of it. */
export const pressedAt = (e?: { timeStamp?: number }): number => {
  const now = performance.now();
  const at = e?.timeStamp;
  return typeof at === 'number' && at > 0 && at <= now && now - at < WAITED_MOST_MS ? at : now;
};
