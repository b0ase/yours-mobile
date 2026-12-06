import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageCircle } from 'lucide-react';
import { APP_NAME } from '../storeBuild';
import { resumeAt } from '../url/resume';
import { parsePage, type RoomPage } from '../spaces/invite';
import { withTimeout } from '../withTimeout';
import { sharedChatClient } from './sharedRooms';
import { CHAT_ROUTE, guestNeedsLookup, guestRoomView } from './roomUrl';

const GOLD = '#d4af37';
const MUTED = '#8a8f98';

/**
 * A room's address (/chat/<room>, chat/roomUrl.ts) opened with no wallet here, or a locked one (web): the room's
 * name and what it takes to enter, from its public page, then create / unlock, after which UrlSync opens the room.
 * Never its messages. A private address, or a name with no public page, reads the same as a room that doesn't exist.
 */
const GuestRoom = ({ roomRef, hasWallet, onWallet }: { roomRef: string; hasWallet: boolean; onWallet: () => void }) => {
  const [page, setPage] = useState<RoomPage | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    if (!guestNeedsLookup(roomRef)) return void setPage(null);
    void withTimeout(sharedChatClient().roomPage(roomRef), 8_000, 'Room page')
      .then(parsePage)
      .catch(() => null)
      .then((p) => live && setPage(p?.kind === 'room' ? p : null));
    return () => {
      live = false;
    };
  }, [roomRef]);
  const view = guestRoomView(roomRef, page);
  const enter = hasWallet ? 'Unlock to enter' : 'Create a wallet to enter';
  const backToChat = () => {
    resumeAt(CHAT_ROUTE);
    try {
      window.history.replaceState(null, '', '/chat');
    } catch {
      /* no history (tests) */
    }
    onWallet();
  };
  return createPortal(
    <div
      className="fixed inset-0 z-[500] overflow-y-auto flex items-center justify-center px-6"
      style={{ background: '#07080a' }}
    >
      <div className="w-full max-w-sm flex flex-col items-center text-center gap-3 py-10">
        <div
          className="h-16 w-16 rounded-2xl flex items-center justify-center"
          style={{ background: '#1a1408', border: '1px solid #3a2f0c' }}
        >
          <MessageCircle size={28} color={GOLD} />
        </div>
        {view.kind === 'lookup' ? (
          <p className="text-sm" style={{ color: MUTED }}>
            Finding the room…
          </p>
        ) : view.kind === 'room' ? (
          <>
            <h1 className="text-xl font-bold text-white m-0 break-words">{view.name}</h1>
            <p className="text-sm m-0" style={{ color: MUTED }}>
              {[view.entry, view.members].filter(Boolean).join(' · ')}
            </p>
            <button
              type="button"
              onClick={onWallet}
              className="mt-3 w-full rounded-2xl py-3 font-bold"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {enter}
            </button>
            <p className="text-xs m-0" style={{ color: MUTED }}>
              {hasWallet
                ? `The room opens as soon as ${APP_NAME} is unlocked.`
                : `Already have ${APP_NAME}? Restore it on the next screen. The room opens once you're in.`}
            </p>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-white m-0 break-all">No room called {view.name}</h1>
            <p className="text-sm m-0" style={{ color: MUTED }}>
              If it&rsquo;s a private room you&rsquo;re in, {hasWallet ? 'unlock' : 'sign in'} to open it.
            </p>
            <button
              type="button"
              onClick={onWallet}
              className="mt-3 w-full rounded-2xl py-3 font-bold"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {hasWallet ? 'Unlock' : `Open ${APP_NAME}`}
            </button>
            <button type="button" onClick={backToChat} className="text-sm underline" style={{ color: GOLD }}>
              Back to Chat
            </button>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default GuestRoom;
