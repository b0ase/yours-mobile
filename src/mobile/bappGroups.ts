/**
 * The bApps page's sections, the same groups as the family page (bwalletx.com/b-family), so the list stays quick to
 * scan. A group with no apps in this edition isn't drawn.
 */
import { GAMES_ENABLED } from './storeBuild';

export type FamilyGroup = 'start' | 'money' | 'watch' | 'people' | 'work' | 'games' | 'brands';

export const FAMILY_GROUPS: readonly { id: FamilyGroup; label: string }[] = [
  { id: 'start', label: 'Start here' },
  { id: 'money', label: 'Money' },
  { id: 'watch', label: 'Watch, listen, read' },
  { id: 'people', label: 'People' },
  { id: 'work', label: 'Work and business' },
  ...(GAMES_ENABLED ? [{ id: 'games' as const, label: 'Games' }] : []),
  { id: 'brands', label: 'Our other brands' },
];

/** Tiles → their sections, in page order, each keeping the order it was given. A tile is never dropped. */
export const byFamily = <T extends { family?: FamilyGroup }>(
  tiles: readonly T[],
): { id: FamilyGroup; label: string; tiles: T[] }[] => {
  const known = new Set(FAMILY_GROUPS.map((g) => g.id));
  const of = (t: T): FamilyGroup => (t.family && known.has(t.family) ? t.family : 'start');
  return FAMILY_GROUPS.map((g) => ({ ...g, tiles: tiles.filter((t) => of(t) === g.id) })).filter(
    (g) => g.tiles.length > 0,
  );
};
