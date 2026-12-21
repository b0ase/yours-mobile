import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApprovalCard } from '../components/approval/ApprovalCard';
import { choiceLines, withoutSuffix } from './approvalKind';

const root = join(import.meta.dir, '..');
const sheet = readFileSync(join(root, 'pages', 'requests', 'BundleSheet.tsx'), 'utf8');

// Owner, 20 Dec 2026: the connect sheet said "Connect without bwallet service link" with no tick box in sight.
describe('a line that starts unticked is drawn under the title', () => {
  const lines = [
    { text: 'See your name', checked: true },
    { text: 'Sign as you ("bwallet service link")', checked: false },
    { text: 'New: see your balance', checked: false, isNew: true },
  ];

  test('only unticked lines the sheet opened with move up, in order', () => {
    expect(choiceLines(lines)).toEqual([lines[1]]);
    expect(choiceLines([lines[0]])).toEqual([]);
  });

  test('every line the button calls "without …" when the sheet opens is one of them', () => {
    expect(withoutSuffix(lines, (i) => lines[i].checked)).toContain('bwallet service link');
    expect(withoutSuffix(choiceLines(lines), () => true)).toBe('');
  });

  test('a row is drawn once: up front or in the details, and before the tiles', () => {
    expect(sheet).toContain('const inDetails = (l: (typeof model.lines)[number]) => !l.isNew && !upFront.includes(l);');
    expect(sheet.match(/inDetails\(l\)/g)?.length).toBe(3);
    // Above every card's own body (tiles, amount, chips); untickedLinesDrawn.test.ts draws the sheet to prove it.
    expect(sheet.match(/data-testid="choice-lines"/g)?.length).toBe(1);
    expect(sheet.indexOf('data-testid="choice-lines"')).toBeLessThan(sheet.indexOf('\n        {body}\n'));
  });

  test('a long button label is smaller and can wrap, and a long site name wraps', () => {
    const html = (label: string) =>
      renderToStaticMarkup(
        createElement(ApprovalCard, {
          site: 'merchant.bvoucherx.com',
          hero: null,
          title: 'Connect to merchant.bvoucherx.com',
          primary: { label, onClick: () => undefined },
        }),
      );
    expect(html('Connect without bwallet service link')).toContain('font-size:17px');
    expect(html('Connect')).toContain('font-size:22px');
    expect(html('Connect')).toContain('overflow-wrap:anywhere');
  });
});
