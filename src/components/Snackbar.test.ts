import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SnackbarType } from '../contexts/SnackbarContext';
import { theme } from '../theme';
import { Snackbar } from './Snackbar';

const show = (type: SnackbarType) =>
  renderToStaticMarkup(createElement(Snackbar, { message: 'the message', type, theme, onDismiss: () => undefined }));

describe('snackbar layout', () => {
  test('an error keeps the text and close on the first row, and its buttons on a full-width row under them', () => {
    const html = show('error');
    const parts = [
      'the message',
      'aria-label="Dismiss"',
      'basis-full',
      'aria-label="Copy error"',
      'Report this error to b',
    ];
    const at = parts.map((s) => html.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test('a success message has no buttons row', () => {
    const html = show('success');
    expect(html).toContain('the message');
    expect(html).not.toContain('basis-full');
    expect(html).not.toContain('Copy error');
  });
});
