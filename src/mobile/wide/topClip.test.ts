import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';

/**
 * The Desktop column hides its first 3.5rem, where the phone top bar was (wide.css .ww-col). A page that starts there
 * loses its first row: bMint's tabs could be neither seen nor pressed. Each page below starts under the hidden strip.
 */
const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const css = src('./wide.css');
const rule = (selector: string, from = css) => {
  const at = from.indexOf(`\n${selector} {`);
  return at < 0 ? '' : from.slice(at, from.indexOf('}', at));
};

describe('Desktop: the first row of a page is not under the hidden strip', () => {
  test('the strip and what clears it are the same height, on Desktop only', () => {
    expect(rule('.ww-col')).toContain('inset: -3.5rem 0 0 0');
    expect(rule('.ww-col > .bw-tools')).toContain('padding-top: 3.5rem');
    expect(css).toContain('.ww-col .ww-clear,\n.ww-col > .bw-tools {');
    expect(rule('.ww-col > .ww-clear.min-h-full')).toContain('overflow-y: auto');
    // Never without .ww-col, which only the wide layout has: the phone layout stays as it is.
    for (const line of css.split('\n').filter((l) => /\.ww-clear|\.bw-tools/.test(l) && /[{,]$/.test(l)))
      expect(line.startsWith('.ww-col ')).toBe(true);
  });
  test('the pages that start at the very top clear it', () => {
    for (const page of [
      '../bmint/BmintPage.tsx',
      '../nfts/NftLibraryPage.tsx',
      '../bpics/BPicsPage.tsx',
      '../spaces/SpacesPage.tsx',
      '../spaces/CalendarPage.tsx',
      '../deals/RoyaltyGrantsPage.tsx',
      './WalletKindPages.tsx',
    ])
      expect([page, /[`" ]ww-clear[$ ]/.test(src(page))]).toEqual([page, true]);
    expect(src('../../pages/AppsAndTools.tsx')).toContain('bw-tools bw-75h');
  });
  test('the list of what is on chain clears it by its own padding', () => {
    const own = /padding-top: ([\d.]+)rem/.exec(rule('.ww-col .mt', src('../minted/minted.css')))?.[1];
    expect(Number(own)).toBeGreaterThanOrEqual(3.5);
  });
});
