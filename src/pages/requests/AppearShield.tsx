import { useCallback, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { groundIsStill } from './ground';
import { APPEAR_HOLD_MS } from './sheetControls';

/**
 * One request's screen can open right after another, in the same place. For a moment after it appears a press does
 * nothing, so a double tap on the last screen never answers the next one. The keyboard's Enter and Space are clicks too.
 * Approval cards have their own hold, drawn on their buttons (BundleSheet.tsx): pass `off` for those. `id`: one value
 * per request. The same again when a call that lay over it is gone (ground.ts). Sheets drawn over the page (createPortal) work too: React passes their clicks up through here.
 */
export const AppearShield = ({ id, off, children }: { id: unknown; off?: boolean; children: ReactNode }) => {
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [id]);
  const guard = useCallback(
    (e: MouseEvent) => {
      if (off || (performance.now() - since.current >= APPEAR_HOLD_MS && groundIsStill())) return;
      e.preventDefault();
      e.stopPropagation();
    },
    [off],
  );
  return (
    <div style={{ display: 'contents' }} onClickCapture={guard}>
      {children}
    </div>
  );
};
