import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isExtensionSender } from './adminOriginator';
import { SHEET_TAMPERED_ACTION, sheetTamper, tamperedSheetTab, type StyleReader } from './inPageTamper';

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

describe('the wiring', () => {
  const content = readFileSync(new URL('../content.ts', import.meta.url), 'utf8');
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');

  test('the content script watches the sheet while it shows and stops when it hides', () => {
    expect(content).toContain('stopTamperWatch = watchSheet(host);');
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
    expect(body).toContain('hideInPageSheet()');
    expect(body).toContain('createNewPopup()');
  });

  test('a tab that hid a sheet gets no in-page sheet again', () => {
    expect(bg).toContain('if (inPageTamperedTabs.has(tab.tabId)) return false;');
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
