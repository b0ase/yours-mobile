import { useCallback, useMemo, type ReactNode } from 'react';
import type { BchatClient } from './api';
import type { ChatMessage } from './messages';
import RoomDocCard from './RoomDocCard';
import { cardDocIds, docMediaIds, firstPreparedIds, roomSealFor, signedNoTxIds } from './roomDocState';
import { mediaPayload } from './roomMediaInfo';
import { cardFileNames, docForMessage, signableDocs, type SignableDocs } from './signableDocs';
import { useRoomSeals } from './useRoomDoc';

const NONE: readonly ChatMessage[] = [];

export type RoomDocCards = {
  /** The room's signable documents (state from the seal record when the room sends it). */
  docs: SignableDocs;
  /** The document card a message stands for (a file's card, or the "ready to sign" note with no file card), or null. */
  cardFor: (m: ChatMessage) => ReactNode | null;
  /** Ids that stand for a card (documents and their sealed copies): their state lines are hidden. */
  cardIds: ReadonlySet<string>;
  hasCards: boolean;
};

/**
 * A room's document cards (RoomDocCard.tsx) for the chat thread: one card per document, its state from the room's
 * seal records. `enabled` false (a store build: no document signing) reads nothing and draws no cards.
 */
export const useRoomDocCards = (
  client: BchatClient,
  ticker: string,
  messages: readonly ChatMessage[],
  me: string,
  enabled: boolean,
): RoomDocCards => {
  const seals = useRoomSeals(client, ticker, enabled ? messages : NONE);
  const docs = useMemo(() => signableDocs(messages, me, seals), [messages, me, seals]);
  const files = useMemo(() => cardFileNames(messages), [messages]);
  const firsts = useMemo(() => firstPreparedIds(messages), [messages]);
  const uploads = useMemo(() => docMediaIds(messages), [messages]);
  const noTx = useMemo(() => signedNoTxIds(messages, me), [messages, me]);
  const cardIds = useMemo(
    () => (enabled ? cardDocIds(docs.byId.keys(), seals) : new Set<string>()),
    [enabled, docs, seals],
  );

  const cardFor = useCallback(
    (m: ChatMessage): ReactNode | null => {
      if (!enabled) return null;
      const doc = docForMessage(docs, m, files);
      // A document's "ready to sign" note is posted again on each signature: only the first stands in for the card.
      if (!doc || (m.kind === 'event' && !firsts.has(m.id))) return null;
      const media = mediaPayload(m);
      const mediaId = media?.media_id ?? uploads.get(doc.id) ?? null;
      return (
        <RoomDocCard
          client={client}
          ticker={ticker}
          doc={{ id: doc.id, fileName: doc.fileName, mediaId, mime: media?.mime ?? null }}
          me={me}
          seal={seals === undefined ? undefined : roomSealFor(seals, { documentId: doc.id, mediaId })}
          signedNoTx={noTx.has(doc.id)}
        />
      );
    },
    [enabled, docs, files, firsts, uploads, client, ticker, me, seals, noTx],
  );

  return { docs, cardFor, cardIds, hasCards: enabled && docs.byId.size > 0 };
};
