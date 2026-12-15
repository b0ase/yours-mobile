import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { sheetTamper, type StyleReader } from './inPageTamper';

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
    expect(content).toContain("action: 'BWX_INPAGE_SHEET_TAMPERED'");
  });

  test('the background only believes the tab the sheet is in, then moves the request to the window', () => {
    const h = bg.slice(bg.indexOf("case 'BWX_INPAGE_SHEET_TAMPERED':"));
    const body = h.slice(0, h.indexOf('return true;'));
    expect(body).toContain('sender.id === chrome.runtime.id');
    expect(body).toContain('sender.frameId === 0');
    expect(body).toContain('inPageSheet?.tabId === tabId');
    expect(body).toContain('inPageTamperedTabs.add(tabId)');
    expect(body).toContain('hideInPageSheet()');
    expect(body).toContain('createNewPopup()');
  });

  test('a tab that hid a sheet gets no in-page sheet again', () => {
    expect(bg).toContain('if (inPageTamperedTabs.has(tab.tabId)) return false;');
  });
});
