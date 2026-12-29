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

/**
 * The same, remembered through fullscreen: there the display mode is 'fullscreen' for an app and a tab alike, so the
 * answer is the one from before. A page that starts in fullscreen says nothing, and the background asks Chrome.
 */
export const appWindowSense = (
  match: ((q: string) => { matches: boolean; addEventListener?: (t: 'change', f: () => void) => void }) | undefined,
): (() => boolean) => {
  let app = false;
  const look = () => {
    try {
      if (match && !match('(display-mode: fullscreen)').matches) app = inAppWindow(match);
    } catch {
      /* keep what we knew */
    }
    return app;
  };
  try {
    // A tab can become an app window ("Open in app") and back, with no reload.
    for (const m of [...MODES, 'browser']) match?.(`(display-mode: ${m})`).addEventListener?.('change', look);
  } catch {
    /* asked on each call anyway */
  }
  look();
  return look;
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
