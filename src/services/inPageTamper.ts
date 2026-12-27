/**
 * The in-page sheet (prompt.html framed over a site by content.ts, docs/ONE-SHEET-PERMISSIONS.md §3d) arms its buttons
 * only while Chrome's IntersectionObserver v2 says it is fully visible. That check does not model every way a page can
 * hide a frame it cannot reach: a CSS mask, a clip-path or a blend mode on the sheet's host or on <html> / <body> leaves
 * the frame "visible" but unseen, so a click aimed at the page lands on Allow (b-Aware, 13 Dec 2026).
 *
 * The content script therefore watches the host and every ancestor while the sheet shows. Anything here that is not
 * its plain value takes the sheet down and the request moves to the wallet's own window (nothing is denied, and that
 * tab gets no in-page sheet again). A page that sets one of these on purpose only sends its own prompts to the window.
 *
 * It must also stay where it was put. The host is in the page's own document, so a page could move the sheet after its
 * buttons went live (left/top, or a containing block made by perspective, will-change, contain…) and slide Allow under
 * a click meant for the page. So where the sheet sits is checked too (sheetMoved), whatever the way it was moved.
 * And the checks must be running: a page that keeps its main thread busy stops them, so the content script tells the
 * sheet each time it looked (a beat), and the sheet takes no click without a fresh one (createBeatGuard).
 *
 * PURE: takes computed styles and boxes, no DOM.
 */

/** Property → the values that mean "not changed" ('' = the browser doesn't know the property: fine). */
const PLAIN: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['opacity', ['1']],
  ['visibility', ['visible']],
  ['filter', ['none']],
  ['mask-image', ['none']],
  ['-webkit-mask-image', ['none']],
  ['mask-border-source', ['none']],
  ['-webkit-mask-box-image', ['none']],
  ['clip-path', ['none']],
  ['clip', ['auto']],
  ['mix-blend-mode', ['normal']],
  ['transform', ['none']],
  ['translate', ['none']],
  ['scale', ['none']],
  ['rotate', ['none']],
  ['offset-path', ['none']],
  // Shrinks the sheet to a sliver without touching transform or scale.
  ['zoom', ['1', 'normal', '100%']],
];

export type StyleReader = { getPropertyValue(name: string): string };

/** The first property, on the first element of the chain (sheet host first, <html> last), that is not plain. */
export const sheetTamper = (chain: readonly StyleReader[]): string | null => {
  for (let i = 0; i < chain.length; i++) {
    for (const [prop, ok] of PLAIN) {
      const v = (chain[i].getPropertyValue(prop) || '').trim().toLowerCase();
      if (v && !ok.includes(v)) return `${prop} on ${i === 0 ? 'the sheet' : `ancestor ${i}`}`;
    }
  }
  return null;
};

type Box = { left: number; top: number; width: number; height: number };
/** Where the sheet sits, and the window it sits in. */
export type SheetPlace = {
  /** The host's attributes as they are: ours carries one style and nothing else. */
  attributes: string;
  host: Box;
  sheet: Box;
  /** Window and page area sizes: what an honest change of place comes with. */
  view: readonly number[];
};

const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const sameBox = (a: Box, b: Box) =>
  near(a.left, b.left) && near(a.top, b.top) && near(a.width, b.width) && near(a.height, b.height);

/**
 * Has the sheet moved since `was`? 'moved' (or resized, or its host edited) with the window as it was: the page did it.
 * 'window': the window itself changed size, so the sheet laid itself out again and its buttons wait again.
 */
export const sheetMoved = (was: SheetPlace, now: SheetPlace): 'moved' | 'window' | null => {
  if (was.attributes !== now.attributes) return 'moved';
  const view = was.view.length === now.view.length && was.view.every((v, i) => near(v, now.view[i]));
  if (!view) return 'window';
  return sameBox(was.host, now.host) && sameBox(was.sheet, now.sheet) ? null : 'moved';
};

/**
 * One look after another at the same sheet. It is held to where it was put, not to where it was at the last look: a
 * slow drift, each step too small to count, is a move too. A change of window starts afresh from where it is then.
 */
export const createPlaceWatch = () => {
  let was: SheetPlace | undefined;
  return (now: SheetPlace): 'moved' | 'window' | null => {
    const moved = was ? sheetMoved(was, now) : null;
    if (!was || moved === 'window') was = now;
    return moved;
  };
};

/** content.ts → the framed sheet: "I looked just now". `place` goes up when the sheet laid itself out again. */
export const SHEET_BEAT = 'BWX_INPAGE_SHEET_BEAT';
export type SheetBeat = { type: typeof SHEET_BEAT; token: string; place: number };
/** No click counts this long after the last look. */
export const BEAT_MAX_AGE_MS = 300;

/** The sheet's side of the beats: only ones carrying its own one-time token count. */
export const createBeatGuard = (token: string | null, now: () => number = Date.now) => {
  let at = -Infinity;
  let place: number | undefined;
  return {
    /** 'again': the sheet was laid out again since the last beat, so its buttons wait again. */
    beat: (data: unknown): 'ok' | 'again' | null => {
      const b = data as Partial<SheetBeat> | null | undefined;
      if (!token || b?.type !== SHEET_BEAT || b.token !== token || typeof b.place !== 'number') return null;
      at = now();
      const again = place !== undefined && b.place !== place;
      place = b.place;
      return again ? 'again' : 'ok';
    },
    fresh: () => now() - at <= BEAT_MAX_AGE_MS,
  };
};

/**
 * The spots of the sheet that must all be seen before its buttons go live: tiles over the whole of it, so nothing can
 * cover part of it. Percent boxes, a few pixels in from the edge (a box that reaches it can round to 99.9% in view).
 */
export const SHEET_TILES: readonly { left: string; top: string; width: string; height: string }[] = Array.from(
  { length: 12 },
  (_, i) => ({
    left: `${(i % 2) * 50}%`,
    top: `${(Math.floor(i / 2) * 100) / 6}%`,
    width: '50%',
    height: `${100 / 6}%`,
  }),
);

/** How often the content script looks again between DOM changes (a stylesheet rule changes no attribute). */
export const TAMPER_POLL_MS = 50;

/** content.ts → background.ts: the page hid the sheet. */
export const SHEET_TAMPERED_ACTION = 'BWX_INPAGE_SHEET_TAMPERED';

type ReportSender = { id?: string; frameId?: number; tab?: { id?: number } };

/**
 * The tab a tamper report is about, or undefined when it must be ignored. Only our own content script, in the top
 * frame of the tab the sheet is in now. Its sender.origin is the SITE's, so this is never an "extension page" check.
 */
export const tamperedSheetTab = (
  sender: ReportSender | undefined,
  runtimeId: string,
  sheetTabId: number | undefined,
): number | undefined => {
  const tabId = sender?.tab?.id;
  if (!runtimeId || sender?.id !== runtimeId || sender.frameId !== 0) return undefined;
  return tabId !== undefined && tabId === sheetTabId ? tabId : undefined;
};
