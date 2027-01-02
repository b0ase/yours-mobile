import { describe, expect, test } from 'bun:test';
import { FETCH_NOTHING, fetchNothing, hasOutsideParts } from './docFrame';
import { fitHtml } from './roomDocState';

describe('a document in its frame', () => {
  test('its policy comes before anything of its own, and it allows only what the document carries', () => {
    for (const d of ['<p>hi', '<!-- <head> --><html><head><title>x</title></head>', '<head></head>']) {
      expect(fetchNothing(d).startsWith(FETCH_NOTHING)).toBe(true);
      expect(fitHtml(d).startsWith(FETCH_NOTHING)).toBe(true);
    }
    expect(FETCH_NOTHING).toContain("default-src 'none'");
    expect(FETCH_NOTHING).not.toContain('http:');
  });
  test('no link element is left: the policy does not stop looking a name up or connecting ahead', () => {
    const html = fetchNothing(
      `<link rel=preconnect href="//a.test"><LINK\nrel='dns-prefetch' href=//a.test title=">"><linker>`,
    );
    expect(html).not.toMatch(/<link[\s/>]/i);
    expect(html).toContain('<linker>');
  });
  test('the screen says when something is left out', () => {
    for (const d of [
      '<img src="https://a.test/x.png?who=you">',
      "<IMG alt='a' SRC = //a.test/x>",
      '<link rel=stylesheet href=http://a.test/x.css>',
      '<div style="background:url( \'https://a.test/x\')">',
      '<style>@import "https://a.test/x.css"</style>',
      '<video poster="https://a.test/x">',
    ])
      expect([d, hasOutsideParts(d)]).toEqual([d, true]);
    for (const d of [
      '<img src="data:image/png;base64,AA==">',
      '<a href="https://a.test">site</a>',
      '<p>https://a.test</p>',
    ])
      expect([d, hasOutsideParts(d)]).toEqual([d, false]);
  });
});
