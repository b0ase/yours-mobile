import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BetaGate } from './BetaGate';
import { betaNotice } from './betaTest';

const open = () => renderToStaticMarkup(createElement(BetaGate, { onBack: () => {}, children: 'wallet list' }));

afterEach(() => {
  betaNotice.seen = false;
});

test('the notice shows once: after Continue, coming back to Restore shows the wallet list', () => {
  expect(open()).toContain('Dream big');
  // Leaving with "Not now" (or just looking) doesn't count as having continued.
  expect(open()).toContain('Dream big');
  betaNotice.seen = true;
  expect(open()).toBe('wallet list');
});
