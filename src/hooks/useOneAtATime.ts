import { useRef } from 'react';

/**
 * One run at a time. While one is going, another start does nothing and gives undefined, so two quick taps can't start
 * a payment twice. It is decided at once, not at the next render, and is free again when the run ends, however it ends.
 */
export const oneAtATime = () => {
  let running = false;
  return async <T>(run: () => Promise<T> | T): Promise<T | undefined> => {
    if (running) return undefined;
    running = true;
    try {
      return await run();
    } finally {
      running = false;
    }
  };
};

/** One for the whole life of a screen. Everything on it that pays goes through the same one. */
export const useOneAtATime = () => {
  const once = useRef<ReturnType<typeof oneAtATime> | null>(null);
  once.current ??= oneAtATime();
  return once.current;
};
