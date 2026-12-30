import { expect, test } from 'bun:test';
import { paidParts, partKey } from './paidParts';
import { publishedSoFar } from '../media/releases/publishedSoFar';
import { paymentRunningFrom, trackPayments } from '../../services/keepOpen';

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

test('parts already paid for are found again by the same account only, until the job is done', () => {
  const s = memory();
  const k = partKey(new Uint8Array([1, 2]), 'audio/mpeg', 'One');
  expect(partKey(new Uint8Array([1, 2]), 'audio/mpeg', 'Two')).not.toBe(k);
  paidParts('release', 'A', s).add(k, 'x_0');
  expect(paidParts('release', 'A', s).get(k)).toBe('x_0');
  expect(paidParts('release', 'B', s).get(k)).toBeUndefined();
  paidParts('release', 'A', s).done([k]);
  expect(paidParts('release', 'A', s).get(k)).toBeUndefined();
});

test('a release that stopped names its tracks', () => {
  expect(publishedSoFar(2, 5)).toContain('Tracks 1 to 2 are published; tracks 3 to 5 and the release are not.');
  expect(publishedSoFar(5, 5)).toContain('Tracks 1 to 5 are published; the release is not.');
  expect(publishedSoFar(0, 5)).toBe('Nothing was published.');
});

test('the card waits for a payment begun before the switch, not for later ones', async () => {
  const ends: (() => void)[] = [];
  let now = 1000;
  const w = trackPayments({ createAction: () => new Promise<void>((ok) => ends.push(ok)) }, () => now);
  const first = w.createAction();
  expect(paymentRunningFrom(1500, 1500)).toBe(true);
  now = 2000;
  const later = w.createAction();
  ends[0]();
  await first;
  expect(paymentRunningFrom(1500, 2500)).toBe(true); // its note, for a moment
  expect(paymentRunningFrom(1500, 9000)).toBe(false); // though the later one still runs
  ends[1]();
  await later;
  expect(paymentRunningFrom(1500, 2500)).toBe(false);
});
