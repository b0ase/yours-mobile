import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ground } from '../../pages/requests/ground';

/**
 * Tells the page what lies on top (callLook.ts callScene) in the same step in which it is put there, and takes the
 * keyboard along. True while no press counts.
 */
export const useScene = (scene: string, root: RefObject<HTMLElement | null>): boolean => {
  const [settled, setSettled] = useState('idle');
  const was = useRef('idle');
  const before = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const from = was.current;
    if (scene === from) return;
    was.current = scene;
    ground().cover(scene === 'ringing');
    ground().shift();
    // Enter belongs to what is seen: the call while it lies over the rest, then the approval that was under it.
    if (scene === 'ringing' || from === 'idle') {
      const now = document.activeElement;
      if (!root.current?.contains(now)) before.current = now instanceof HTMLElement ? now : null;
      root.current?.focus({ preventScroll: true });
    } else if (scene === 'idle' || (from === 'ringing' && before.current instanceof HTMLIFrameElement)) {
      if (before.current?.isConnected) before.current.focus({ preventScroll: true });
      before.current = null;
    }
  }, [scene, root]);
  useEffect(() => {
    if (settled === scene) return;
    const g = ground();
    const t = setInterval(() => g.takes(g.now(), true) && setSettled(scene), 50);
    return () => clearInterval(t);
  }, [scene, settled]);
  // The wallet was locked while it rang: nothing lies over the rest any more.
  useEffect(
    () => () => {
      if (was.current === 'idle') return;
      was.current = 'idle';
      ground().cover(false);
      ground().shift();
    },
    [],
  );
  return settled !== scene;
};
