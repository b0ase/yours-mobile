/**
 * Is this page in the window of an installed web app (bSheetsX or bWriterX opened from the dock)? Chrome has no side
 * panel there: chrome.sidePanel.open puts the wallet in a browser window behind the app (RB, 29 Dec 2026). So for these
 * pages the wallet opens its own window beside the app, and approvals show over the app itself.
 *
 * Read in the content script's isolated world, where the page can't change what matchMedia answers.
 */
const MODES = ['standalone', 'minimal-ui', 'window-controls-overlay'];

export const inAppWindow = (match: ((q: string) => { matches: boolean }) | undefined): boolean => {
  try {
    return !!match && MODES.some((m) => match(`(display-mode: ${m})`).matches);
  } catch {
    return false;
  }
};

export type Bounds = { left?: number; top?: number; width?: number; height?: number };
export type Place = { left: number; top: number; width: number; height: number };

/**
 * Where the wallet's window goes: right beside the app, else over its right edge. Chrome refuses a window that is mostly
 * off the screen, and an extension can't ask how big the screen is, so the caller tries these in turn.
 */
export const placesBeside = (app: Bounds | undefined, width: number, height: number): Place[] => {
  if (!app || [app.left, app.top, app.width, app.height].some((n) => typeof n !== 'number')) return [];
  const { left, top, width: w, height: h } = app as Place;
  const tall = Math.max(height, h);
  return [
    { left: left + w, top, width, height: tall },
    { left: Math.max(left, left + w - width), top, width, height: tall },
  ];
};
