import { useEffect, useState } from 'react';

/**
 * True from the very render in which `face` changes, and for `ms` after it settles. `face` is what the card's buttons
 * mean right now (the step, Details open or closed, the lines, the amount): a second tap aimed at the old button, in the
 * same spot, can't press the new one.
 */
export function useFaceHold(face: string, ms: number): boolean {
  // Changes are counted, not compared: Details opened and closed again within `ms` ends on the same face, and still
  // the button under the finger has just changed.
  const [seen, setSeen] = useState({ face, changes: 0 });
  const [settled, setSettled] = useState(0);
  const changed = seen.face !== face;
  if (changed) setSeen({ face, changes: seen.changes + 1 });
  useEffect(() => {
    if (settled === seen.changes) return;
    const t = setTimeout(() => setSettled(seen.changes), ms);
    return () => clearTimeout(t);
  }, [seen.changes, settled, ms]);
  return changed || settled !== seen.changes;
}
