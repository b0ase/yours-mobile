import { describe, expect, test } from 'bun:test';
import { parseRoomFilter } from './roomFilterPref';

describe('parseRoomFilter', () => {
  test('keeps every current chip', () => {
    for (const f of ['all', 'rooms', 'holders', 'companies', 'spaces', 'bapps'] as const)
      expect(parseRoomFilter(f)).toBe(f);
  });

  test('defaults to All; the old "rooms" (which meant everything) becomes All', () => {
    expect(parseRoomFilter(null)).toBe('all');
    expect(parseRoomFilter('junk')).toBe('all');
    expect(parseRoomFilter(null, 'rooms')).toBe('all');
  });

  test('an old Spaces or bApps choice carries over', () => {
    expect(parseRoomFilter(null, 'spaces')).toBe('spaces');
    expect(parseRoomFilter(null, 'bapps')).toBe('bapps');
    expect(parseRoomFilter('holders', 'spaces')).toBe('holders');
  });
});
