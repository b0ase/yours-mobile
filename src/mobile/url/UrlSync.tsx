import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ONBOARDING, toPublic, toRouter } from './publicUrl';
import { startRoute } from './resume';
import { BMAILX_APP, showAlone, standsAlone } from '../appMode';
import { historyStep, isRoomPublicPath, type RoomEntryState } from '../chat/roomUrl';

/**
 * Web and Desktop only: mirrors the in-app route into the address bar (publicUrl.ts), and opens a pasted or
 * bookmarked URL such as /spaces/bwallet-lounge once the wallet has started (after unlock and its first redirect).
 *
 * Rooms (/chat/<room>, chat/roomUrl.ts) get their own history entry, so the browser's Back closes the room and
 * returns to where it was opened from, and Forward opens it again. Every other move still replaces the entry.
 */
export const UrlSync = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const pending = useRef(startRoute());
  const here = useRef('');
  here.current = location.pathname + location.search;
  useEffect(() => {
    if (BMAILX_APP) showAlone(standsAlone(location.pathname, ONBOARDING));
  }, [location.pathname]);
  useEffect(() => {
    if (pending.current) {
      // Wait for the start screen's own redirect, then open the URL the visitor came in on.
      // Not during create/restore either: the visitor comes back once the wallet is open.
      if (location.pathname === '/' || ONBOARDING.has(location.pathname)) return;
      const to = pending.current;
      pending.current = null;
      if (to !== location.pathname + location.search) return void navigate(to, { replace: true });
    }
    const next = toPublic(location.pathname, location.search);
    const cur = window.location.pathname + window.location.search;
    if (next === cur) return;
    const step = historyStep(cur, next, window.history.state);
    if (step === 'push') window.history.pushState({ bwxRoom: true, from: cur } satisfies RoomEntryState, '', next);
    else if (step === 'back') window.history.back();
    // Room to room keeps the entry's note of where it was opened from; anything else replaces as before.
    else
      window.history.replaceState(
        isRoomPublicPath(cur) && isRoomPublicPath(next) ? window.history.state : null,
        '',
        next,
      );
  }, [location.pathname, location.search, navigate]);
  // Back / Forward (only room entries are pushed): show what the address bar now says. Same-address entries, such as
  // a wallet card's own layer (wallet/BalanceCarousel.tsx), change nothing here.
  useEffect(() => {
    const onPop = () => {
      const now = window.location.pathname + window.location.search;
      if (toPublic(location.pathname, location.search) === now) return;
      const to = toRouter(window.location.pathname, window.location.search);
      if (to && to !== here.current) navigate(to, { replace: true });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [location.pathname, location.search, navigate]);
  return null;
};
