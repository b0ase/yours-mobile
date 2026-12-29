import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isExtensionSender } from './adminOriginator';
import {
  BEAT_MAX_AGE_MS,
  SHEET_BEAT,
  SHEET_TAMPERED_ACTION,
  SHEET_TILES,
  createBeatGuard,
  createPlaceWatch,
  sheetMoved,
  sheetTamper,
  tamperedSheetTab,
  type SheetPlace,
  type StyleReader,
} from './inPageTamper';

const plain: Record<string, string> = {
  opacity: '1',
  visibility: 'visible',
  filter: 'none',
  'mask-image': 'none',
  '-webkit-mask-image': 'none',
  'clip-path': 'none',
  clip: 'auto',
  'mix-blend-mode': 'normal',
  transform: 'none',
};
const style = (over: Record<string, string> = {}): StyleReader => ({
  getPropertyValue: (n) => ({ ...plain, ...over })[n] ?? '',
});

describe('in-page sheet tamper check (b-Aware 941)', () => {
  test('a plain host and plain ancestors pass', () => {
    expect(sheetTamper([style(), style(), style()])).toBeNull();
  });

  test('properties the browser does not know (empty) pass', () => {
    expect(sheetTamper([{ getPropertyValue: () => '' }])).toBeNull();
  });

  test.each([
    ['-webkit-mask-image', 'linear-gradient(transparent, transparent)'],
    ['mask-image', 'url(#m)'],
    ['clip-path', 'inset(50%)'],
    ['clip', 'rect(0px, 0px, 0px, 0px)'],
    ['mix-blend-mode', 'multiply'],
    ['filter', 'opacity(0)'],
    ['opacity', '0.01'],
    ['visibility', 'hidden'],
    ['transform', 'matrix(1, 0, 0, 1, 0, 0.5)'],
    ['offset-path', 'path("M0 0")'],
  ])('%s on <html> takes the sheet down', (prop, value) => {
    expect(sheetTamper([style(), style(), style({ [prop]: value })])).toBe(`${prop} on ancestor 2`);
  });

  test('a change on the host itself is named as the sheet', () => {
    expect(sheetTamper([style({ 'clip-path': 'circle(1px)' })])).toBe('clip-path on the sheet');
  });
});

describe('the sheet stays where it was put', () => {
  const at: SheetPlace = {
    attributes: 'style=ours',
    host: { left: 0, top: 0, width: 1280, height: 800 },
    sheet: { left: 884, top: 184, width: 380, height: 600 },
    view: [1280, 800, 1280, 800],
  };
  const sheet = (over: object): SheetPlace => ({ ...at, sheet: { ...at.sheet, ...over } });

  test('nothing changed, or a fraction of a pixel: fine', () => {
    expect(sheetMoved(at, at)).toBeNull();
    expect(sheetMoved(at, sheet({ left: 884.4 }))).toBeNull();
  });

  test.each([
    ['slid sideways', sheet({ left: 500 })],
    ['slid a few pixels', sheet({ top: 190 })],
    ['shrunk', sheet({ height: 60 })],
    ['the host pushed off', { ...at, host: { ...at.host, left: -300 } }],
    ['the host edited by the page', { ...at, attributes: 'style=ours;left:-300px' }],
    ['a class added to the host', { ...at, attributes: 'style=ours\nclass=x' }],
  ])('%s with the window as it was: the page did it', (_n, now) => {
    expect(sheetMoved(at, now as SheetPlace)).toBe('moved');
  });

  test('a slow drift is a move, though no one step is', () => {
    const look = createPlaceWatch();
    const seen = [0, 1, 2, 3].map((n) => look(sheet({ left: 884 - n * 0.9 })));
    expect(seen).toEqual([null, null, 'moved', 'moved']);
    const resized = createPlaceWatch();
    const smaller = { ...sheet({ left: 604 }), view: [1000, 800, 1000, 800] };
    expect([at, smaller, smaller].map(resized)).toEqual([null, 'window', null]);
  });

  test('the window changed size: laid out again, not the page’s doing; an edited host still is', () => {
    const smaller = { ...sheet({ left: 604 }), host: { ...at.host, width: 1000 }, view: [1000, 800, 1000, 800] };
    expect(sheetMoved(at, smaller)).toBe('window');
    expect(sheetMoved(at, { ...smaller, attributes: 'x' })).toBe('moved');
  });
});

describe('no click without a fresh look', () => {
  const guard = () => {
    let t = 1_000;
    const g = createBeatGuard('token', () => t);
    return {
      g,
      pass: (ms: number) => void (t += ms),
      beat: (place = 0) => g.beat({ type: SHEET_BEAT, token: 'token', place }),
    };
  };

  test('fresh after a beat, stale once the page has kept the checks from running', () => {
    const { g, pass, beat } = guard();
    expect(g.fresh()).toBe(false);
    expect(beat()).toBe('ok');
    pass(BEAT_MAX_AGE_MS);
    expect(g.fresh()).toBe(true);
    pass(1);
    expect(g.fresh()).toBe(false);
    beat();
    expect(g.fresh()).toBe(true);
  });

  test('a new place makes the buttons wait again; the same place does not', () => {
    const { beat } = guard();
    expect([beat(0), beat(0), beat(1), beat(1)]).toEqual(['ok', 'ok', 'again', 'ok']);
  });

  test('only a beat with this sheet’s own token counts', () => {
    const { g } = guard();
    for (const data of [null, 'x', {}, { type: SHEET_BEAT, place: 0 }, { type: SHEET_BEAT, token: 'other', place: 0 }])
      expect(g.beat(data)).toBeNull();
    expect(g.fresh()).toBe(false);
    const none = createBeatGuard(null);
    expect(none.beat({ type: SHEET_BEAT, token: null, place: 0 })).toBeNull();
  });
});

test('the tiles cover the whole sheet, with no gap and no overlap', () => {
  const n = (v: string) => Number.parseFloat(v);
  const area = SHEET_TILES.reduce((sum, t) => sum + n(t.width) * n(t.height), 0);
  expect(area).toBeCloseTo(100 * 100, 6);
  expect(new Set(SHEET_TILES.map((t) => `${t.left} ${t.top}`)).size).toBe(SHEET_TILES.length);
  for (const t of SHEET_TILES) {
    expect(n(t.left) + n(t.width)).toBeLessThanOrEqual(100.0001);
    expect(n(t.top) + n(t.height)).toBeLessThanOrEqual(100.0001);
  }
});

describe('the wiring', () => {
  const prompt = readFileSync(new URL('../prompt-tab.tsx', import.meta.url), 'utf8');

  test('the sheet goes live only with every tile seen, and takes no click or key without a fresh look', () => {
    expect(prompt).toContain('if (seen.size === tiles.length) timer = window.setTimeout(() => setVisible(true), 500);');
    expect(prompt).toContain('SHEET_TILES.map(');
    // Fixed to the frame: laid out in the page, the last row sat a pixel below the fold and nobody could press Allow.
    expect(prompt).toContain("style={{ position: 'fixed', inset: 3, zIndex: 2147483647, pointerEvents: 'none' }}");
    // The way out (close, or the wallet's own window) is never ignored.
    expect(prompt).toContain("e.target.closest('[data-way-out]')");
    expect(prompt).toContain('for (const u of uses) window.addEventListener(u, onUse, true);');
    expect(prompt).toContain("guard.beat(e.data) === 'again'");
    // The page is never handed this frame's window: nothing in here posts to it.
    expect(prompt).not.toMatch(/parent\.postMessage|top[!?]?\.postMessage/);
    // The host's own styles beat any the page writes, and the beats go to our frame alone.
    expect(content).toContain('position:fixed!important;inset:0!important;z-index:2147483647!important;');
    expect(content).toContain('satisfies SheetBeat, origin)');
  });

  const content = readFileSync(new URL('../content.ts', import.meta.url), 'utf8');
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');

  test('the content script watches the sheet while it shows and stops when it hides', () => {
    expect(content).toContain('stopTamperWatch = watchSheet(host, sheet, (place) =>');
    const hide = content.slice(content.indexOf('const hideSheet = () => {'));
    expect(hide.slice(0, hide.indexOf('};'))).toContain('stopTamperWatch?.()');
    expect(content).toContain('action: SHEET_TAMPERED_ACTION');
  });

  test('the background answers the report before the wallet-pages-only list, then moves the request to the window', () => {
    const at = bg.indexOf('if (message?.action === SHEET_TAMPERED_ACTION) {');
    expect(at).toBeGreaterThan(0);
    // The list refuses every content script, so a report that reached it was always "Unauthorized" (19 Dec 2026).
    expect(at).toBeLessThan(bg.indexOf('const isFromExtension = isExtensionSender('));
    expect(bg).not.toContain("'BWX_INPAGE_SHEET_TAMPERED'");
    const h = bg.slice(at);
    const body = h.slice(0, h.indexOf('return true;'));
    expect(body).toContain('tamperedSheetTab(sender, chrome.runtime.id, inPageSheet?.tabId)');
    expect(body).toContain('inPageTamperedTabs.add(tabId)');
    expect(body).toContain('sheetToWindow()');
    const move = bg.slice(bg.indexOf('const sheetToWindow = () => {'));
    const moved = move.slice(0, move.indexOf('\n  };'));
    expect(moved).toContain('hideInPageSheet()');
    expect(moved).toContain('showPromptWindow(next.kind, next.requestID)');
    expect(moved).toContain('createNewPopup()');
    expect(moved).not.toContain('deny');
  });

  test('a tab that hid a sheet gets no in-page sheet again', () => {
    // One rule for every place a sheet is chosen (promptPlace.test.ts).
    expect(bg).toContain('if (inPageTamperedTabs.has(askers[0].tabId) || ');
  });
});

describe('whose report counts (b-Aware, 19 Dec 2026)', () => {
  const me = 'abcdefghijklmnopabcdefghijklmnop';
  const contentScript = {
    id: me,
    origin: 'https://site.example',
    url: 'https://site.example/',
    frameId: 0,
    tab: { id: 7 },
  };

  test("our content script in the sheet's tab counts, though it is not an extension page", () => {
    expect(isExtensionSender(contentScript, me)).toBe(false);
    expect(tamperedSheetTab(contentScript, me, 7)).toBe(7);
    expect(SHEET_TAMPERED_ACTION).toBe('BWX_INPAGE_SHEET_TAMPERED');
  });

  test('another tab, a sub-frame, another extension, no sheet, or no sender does not', () => {
    expect(tamperedSheetTab(contentScript, me, 8)).toBeUndefined();
    expect(tamperedSheetTab(contentScript, me, undefined)).toBeUndefined();
    expect(tamperedSheetTab({ ...contentScript, frameId: 3 }, me, 7)).toBeUndefined();
    expect(tamperedSheetTab({ ...contentScript, frameId: undefined }, me, 7)).toBeUndefined();
    expect(tamperedSheetTab({ ...contentScript, id: 'other' }, me, 7)).toBeUndefined();
    expect(tamperedSheetTab({ ...contentScript, tab: undefined }, me, undefined)).toBeUndefined();
    expect(tamperedSheetTab(undefined, me, 7)).toBeUndefined();
    expect(tamperedSheetTab({ frameId: 0, tab: { id: 7 } }, '', 7)).toBeUndefined();
  });
});
