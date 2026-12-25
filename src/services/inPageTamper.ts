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
 * PURE: takes computed styles, no DOM.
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
