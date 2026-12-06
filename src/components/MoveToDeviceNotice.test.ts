import { describe, expect, test } from 'bun:test';
import { nextTryText, RETRY_STILL_MOVING, retryButtonText, retryNote, shownRetryNote } from './moveToDevice';

describe('MoveToDeviceNotice (review 4 Nov 2026, F4)', () => {
  test('says when the next automatic try is', () => {
    expect(nextTryText(0, 1_000)).toMatch(/next time the wallet opens/);
    expect(nextTryText(1_000 + 4.5 * 60_000, 1_000)).toBe('It tries again on its own in about 5 min.');
  });
});

describe('Retry answers in about 2 s, then "Still moving: N of M" (5.2.62)', () => {
  test('the note after Retry: done, still moving, or not moved with the reason', () => {
    expect(retryNote({ success: true })).toBe('Done. You can pay now.');
    expect(retryNote({ success: false, error: 'Loading: 3 of 9', data: { moving: true } })).toBe(RETRY_STILL_MOVING);
    // The technical reason is folded under "Details" in the notice, never in the line (owner, 6 Dec 2026).
    expect(retryNote({ success: false, error: 'backup short', data: { moving: false } })).toBe(
      'Not done yet. It tries again by itself.',
    );
    expect(retryNote(undefined)).toBe('Not done yet. It tries again by itself.');
  });

  test('the button counts while the move runs; the "still moving" note goes when it ends', () => {
    expect(retryButtonText(true, { moving: false })).toBe('Loading…');
    expect(retryButtonText(false, { moving: true, progress: { done: 3, total: 9 } })).toBe('Loading: 3 of 9…');
    expect(retryButtonText(false, { moving: true, progress: null })).toBe('Loading…');
    expect(retryButtonText(false, { moving: false })).toBe('Try again');
    expect(shownRetryNote(RETRY_STILL_MOVING, true)).toBe(RETRY_STILL_MOVING);
    expect(shownRetryNote(RETRY_STILL_MOVING, false)).toBe('');
    expect(shownRetryNote('Not moved yet (x).', false)).toBe('Not moved yet (x).');
  });
});

test('the "still moving" note promises only what is true in the extension too (review of #557, L5)', () => {
  // The extension's worker can go idle: the move resumes on the next open, it does not run with the wallet closed.
  expect(RETRY_STILL_MOVING).not.toMatch(/leave this screen/i);
  expect(RETRY_STILL_MOVING).toMatch(/Keep the wallet open/);
  expect(RETRY_STILL_MOVING).toMatch(/next time the wallet opens/);
});
