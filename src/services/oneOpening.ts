/**
 * One approval window at a time while it opens (28 Dec 2026). A sheet that closed as the next request arrived asked for
 * that next sheet twice (the request itself, and the closed window's "anything left?"), and both calls found no window
 * yet, so two opened on top of each other: the one under stayed up after the answer.
 *
 * `begin` is true for the first caller only, until `end`, or `maxMs` if the window never reports back. The window that
 * is opening loads its own prompt and then everything else waiting (prompt-tab advance), so a second call needs nothing.
 */
export const oneOpening = (maxMs = 3000, now: () => number = Date.now) => {
  let since: number | undefined;
  return {
    begin: (): boolean => {
      if (since !== undefined && now() - since < maxMs) return false;
      since = now();
      return true;
    },
    end: (): void => {
      since = undefined;
    },
  };
};
