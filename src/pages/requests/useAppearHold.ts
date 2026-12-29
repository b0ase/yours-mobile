import { useEffect, useState } from 'react';
import { ground, groundIsStill } from './ground';
import { APPEAR_HOLD_MS } from './sheetControls';

/**
 * True for a moment after this approval appears, and again after something that lay over it is gone, as if it had just
 * opened (ground.ts). True as long as something lies over it. `id`: one value per request.
 */
export function useAppearHold(id: unknown): boolean {
  const [appearing, setAppearing] = useState(true);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const end = () => {
      if (groundIsStill()) setAppearing(false);
      else t = setTimeout(end, 50);
    };
    const begin = () => {
      clearTimeout(t);
      setAppearing(true);
      t = setTimeout(end, APPEAR_HOLD_MS);
    };
    begin();
    const stop = ground().watch(begin);
    // A frame that is taken away never unmounts.
    window.addEventListener('pagehide', stop);
    return () => {
      clearTimeout(t);
      stop();
      window.removeEventListener('pagehide', stop);
    };
  }, [id]);
  return appearing;
}
