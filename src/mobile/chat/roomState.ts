import { useCallback, useEffect, useState } from 'react';

/**
 * State that belongs to the open room: which sheet is open over it, which message was picked. In any other room it is
 * `none`, from that room's very first paint, and coming back doesn't bring it up again.
 */
export function useRoomState<T>(room: string | null, none: T): [T, (v: T) => void] {
  const [at, setAt] = useState<{ room: string | null; v: T } | null>(null);
  useEffect(() => setAt((cur) => (cur && cur.room !== room ? null : cur)), [room]);
  const set = useCallback((v: T) => setAt({ room, v }), [room]);
  return [at && at.room === room ? at.v : none, set];
}
