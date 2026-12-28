import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApprovalCard } from '../components/approval/ApprovalCard';
import { choiceLines, lineParts, withoutSuffix } from './approvalKind';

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

  test('the button names the one line left out, and a long name is cut to fit', () => {
    const off = (l: { text: string; privateLabel?: string }) => withoutSuffix([l], () => false);
    expect(off({ text: 'See your balance (read-only)' })).toBe(' without your balance');
    expect(off({ text: 'Use keys from your wallet for your Ask b chats', privateLabel: 'Ask b chats' })).toBe(
      ' without your Ask b chats',
    );
    expect(off({ text: `Sign with your "${'x'.repeat(200)}" keys` }).length).toBeLessThan(45);
    expect(off({ text: 'Keep its tickets and tokens in your wallet' })).toBe(' without one permission');
  });

  test('a line in two parts keeps every word but the name that heads the card', () => {
    const site = 'shop.example.com';
    expect(lineParts(`Sign as you for ${site} ("orders"), a signature anyone can check`, site)).toEqual([
      'Sign as you ("orders")',
      'A signature anyone can check',
    ]);
    expect(lineParts('See your balance (read-only)', site)).toEqual(['See your balance (read-only)', '']);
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
