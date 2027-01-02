import { expect, test } from 'bun:test';
import { loadAllow } from '../../../scripts/store-bundle-check.mjs';

/** The store check's one exception for the everyday-word list lets that list through and nothing else. */
test('the exception is the whole list, and hides no other text', () => {
  const [entry, ...more] = (
    loadAllow() as { reason: string; pattern?: string; chunk: string; test: (s: string) => boolean }[]
  ).filter((a) => a.reason.includes('draftGuard'));
  expect(more).toEqual([]);
  const list = entry.pattern!.slice(1, -1);
  expect(list).toMatch(/^[a-z ]+$/);
  expect(entry.test(list)).toBe(true);
  for (const s of [
    'sell',
    'earn',
    `${list} sell your coins`,
    `Earn more: ${list}`,
    list.replace(' year', ''),
    'about above',
  ])
    expect([s.slice(0, 30), entry.test(s)]).toEqual([s.slice(0, 30), false]);
});
