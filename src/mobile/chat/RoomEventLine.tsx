import type { ReactNode } from 'react';
import type { ChatMessage } from './messages';
import { eventLine } from './roomDocState';

const MUTED = '#8a8f98';

/**
 * A room's system event (owner, 6 Dec 2026: "Chatrooms usually have chat messages with only like xxx joined or yyy
 * left. They aren't full of text junk"). A document's state line is hidden when its card shows that state; a "ready
 * to sign" note with no file card of its own is drawn as the card (`card`); joined / left and anything else is ONE
 * short line, with the full text on long-press / hover. Display only: nothing is deleted (roomDocState.eventLine).
 */
const RoomEventLine = ({
  message,
  card,
  cardIds,
  hasCards,
}: {
  message: ChatMessage;
  /** This note's document card, when the note stands in for it. */
  card: ReactNode | null;
  cardIds: ReadonlySet<string>;
  hasCards: boolean;
}) => {
  const line = eventLine(message, { isDocCard: !!card, cardIds, hasCards });
  if (line.kind === 'hide') return null;
  if (line.kind === 'card') return <div className="my-2 flex min-w-0 justify-center px-3">{card}</div>;
  return (
    <div className="my-1 flex min-w-0 justify-center px-3">
      <span
        className="bw-room-event block max-w-[85%] truncate rounded-xl px-3 py-1 text-center text-[11px]"
        style={{ background: '#141414', color: MUTED }}
        title={message.body && message.body !== line.text ? message.body : undefined}
      >
        {line.text}
      </span>
    </div>
  );
};

export default RoomEventLine;
