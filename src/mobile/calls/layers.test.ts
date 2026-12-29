import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CALL_LAYER, RINGING_LAYER } from './callLook';

/**
 * A call that rings must be seen. A layer above RINGING_LAYER hides it, so give a new one a lower number. If it really has
 * to be above, it goes here, with why.
 */
const ABOVE: Record<string, string> = {
  'src/content.ts': 'In a site’s own page, not the wallet’s: no call is drawn there.',
  'src/prompt-tab.tsx': 'Inside the approval’s own frame, which is under the call as a whole. It takes no press.',
  'src/mobile/bootWatchdog.ts': 'The wallet didn’t start: there is no call to answer.',
  'src/mobile/webTab.ts': 'The wallet is open in another tab: that one rings.',
};
const ROOT = join(import.meta.dir, '../../..');
const files = [
  ...(readdirSync(join(ROOT, 'src'), { recursive: true }) as string[]).map((f) => join('src', f)),
  ...readdirSync(ROOT),
].filter((f) => /\.(tsx?|css|html)$/.test(f) && !/\.test\.tsx?$/.test(f));
const layers = files.flatMap((f) =>
  [...readFileSync(join(ROOT, f), 'utf8').matchAll(/z-?index['"]?\s*[:=]\s*['"{]*\s*(\d+)|\bz-\[(\d+)\]/gi)].map(
    (m) => ({
      file: relative('.', f),
      z: Number(m[1] ?? m[2]),
    }),
  ),
);

test('nothing in the wallet is drawn over a call that rings, but for what is listed', () => {
  expect(layers.length).toBeGreaterThan(100); // it does find them
  for (const known of ['src/mobile/wallet/balanceCards.css', 'src/mobile/wallet/bcal.css', 'src/mobile/mobile.css'])
    expect(layers.some((l) => l.file === known && l.z > 2147483000)).toBe(true);
  expect(layers.filter((l) => l.z >= RINGING_LAYER && !ABOVE[l.file])).toEqual([]);
});

test('the list has nothing that isn’t above any more', () => {
  for (const file of Object.keys(ABOVE))
    expect([file, layers.some((l) => l.file === file && l.z >= RINGING_LAYER)]).toEqual([file, true]);
});

test('the call is on <body>, so no column or panel keeps it under the rest', () => {
  const screen = readFileSync(join(import.meta.dir, 'CallScreen.tsx'), 'utf8').replace(/\s+/g, ' ');
  expect(screen).toMatch(/return createPortal\( <div ref=\{rootRef\}/);
  expect(screen).toContain('{shield} </div>, document.body, );');
  expect(CALL_LAYER).toBeLessThan(RINGING_LAYER);
});
