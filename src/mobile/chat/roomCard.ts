import { useCallback, useEffect, useRef, useState } from 'react';
import { type BchatClient } from './api';
import { parseRoomCard, type OpenRoomCard } from './openRooms';

/** Long-press (touch) or right-click (desktop) on a message bubble. */
export const longPress = (fn: () => void) => {
  let timer: number | undefined;
  const clear = () => window.clearTimeout(timer);
  return {
    onTouchStart: () => {
      clear();
      timer = window.setTimeout(fn, 500);
    },
    onTouchEnd: clear,
    onTouchMove: clear,
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      fn();
    },
  };
};

/** Fetch an open room's card (role, members, invite code). Null until loaded or on failure. */
export const useRoomCard = (client: BchatClient, ticker: string | null) => {
  const now = useRef(ticker);
  now.current = ticker;
  // Kept with the room it was asked for: an answer about the last room is never this one's.
  const [got, setGot] = useState<{ ticker: string; card: OpenRoomCard | null } | null>(null);
  const reload = useCallback(() => {
    if (!ticker) return;
    const keep = (card: OpenRoomCard | null) => now.current === ticker && setGot({ ticker, card });
    client
      .openRoomCard(ticker)
      .then((d) => keep(parseRoomCard(d)))
      .catch(() => keep(null));
  }, [client, ticker]);
  useEffect(reload, [reload]);
  return { card: got && got.ticker === ticker ? got.card : null, reload };
};
