import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promptCloseTarget } from '../utils/promptCloseTarget';

/** An answered approval sheet closes on phones and the web wallet, where its "window" is an overlay (overlays.ts). */
describe('the prompt overlay closes after an answer', () => {
  const read = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');

  test('the in-app chrome has every windows call the background makes when it closes a prompt', () => {
    expect(read('../background.ts')).toContain('chrome.windows.get(windowId, { populate: true })');
    expect(read('chromeShim.ts')).toContain("get: host('windows.get')");
    expect(read('overlays.ts')).toContain("case 'windows.get':");
  });

  test('an overlay, as overlays.ts describes it, is a popup of ours: the whole overlay goes', () => {
    const ext = 'http://localhost/';
    const promptUrl = `${ext}prompt.html`;
    expect(
      promptCloseTarget({
        windowId: 1,
        window: { type: 'popup', tabs: [{ id: 1, url: `${promptUrl}?x=1` }] },
        extOrigin: ext,
        promptUrl,
      }),
    ).toEqual({ type: 'window', windowId: 1 });
  });
});
