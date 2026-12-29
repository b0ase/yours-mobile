import { describe, expect, test } from 'bun:test';
import type { FriendsNews } from '../calls/friends';
import { newsLines, someNames } from './FriendsNotice';

const people = (...names: string[]) => names.map((name, i) => ({ key: `k${i}`, name, avatar: null }));
const quiet: FriendsNews = { unstored: 0, waiting: 0, refused: [], away: [], missing: [], stayed: [] };

describe('what the person is told about their contacts', () => {
  test('nothing when all is well', () => expect(newsLines(quiet)).toEqual([]));
  test('names, never an email address', () => {
    expect(someNames(people('Mira'))).toBe('Mira');
    expect(someNames(people('Mira', 'Tobias'))).toBe('Mira and Tobias');
    expect(someNames(people('Mira', 'Tobias', 'Ann', 'Bo'))).toBe('Mira, Tobias and 2 more');
    expect(someNames(people('alice@gmail.com'))).toBe('a•••@gmail.com');
  });
  test('each thing that happened has its line, and removing asks twice', () => {
    const l = newsLines({
      unstored: 1,
      waiting: 2,
      refused: [{ friend: people('Ann')[0], why: 'You can save up to 500 friends.' }],
      away: people('Mira'),
      missing: people('Tobias'),
      stayed: people('Bo'),
    });
    expect(l.map((x) => x.id)).toEqual(['room', 'missing', 'away', 'stayed', 'refused', 'waiting']);
    expect(l[1].does?.map((d) => [d.label, !!d.sure])).toEqual([
      ['Save again', false],
      ['Remove here too', true],
    ]);
  });
});
