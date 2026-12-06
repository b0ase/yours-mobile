import type { ChatRoom } from './messages';
import { ownsGatedRoom } from './roomGate';
import { isNotYetIndexed } from './roomIndexing';
import type { TokenRoomEntry } from './tokenRooms';
import { withTimeout } from '../withTimeout';

/**
 * Opening a token room from the Chats list (RB, 6 Dec 2026: "$BWXTEST room won't open… It just says 'opening'").
 *
 * Proving holdings (chat/holdings.ts proveHoldings) reads the wallet's baskets and signs per key. Those wallet
 * storage calls can stall while the account is still moving its records to this device, and nothing timed them
 * out, so the row sat on "opening…" for good. Now:
 *  - a room I'm already in (a member row, or a gated room I own) opens at once; proving runs in the background;
 *  - anywhere else, proving gets PROVE_WAIT_MS, then we carry on and let bit-sign's own gate answer;
 *  - "not indexed yet" for my own token, or a room I own, opens the room when there is one (its RoomIndexCard
 *    shows the listing card inside). Waiting in the list is kept only for other people's tokens, and for my own
 *    token while no room exists yet (there is nothing to open until bit-sign can create it).
 */
export const PROVE_WAIT_MS = 6_000;

export type RoomOpenResult =
  | { kind: 'open'; room: ChatRoom }
  /** bit-sign can't see the token yet: wait and retry (chat/roomIndexing.ts). */
  | { kind: 'indexing' }
  | { kind: 'error'; error: unknown };

export interface RoomOpenDeps {
  /** proveHoldings for this key (may never settle). */
  prove: (key: string) => Promise<unknown>;
  /** Create the token's room; resolves to its ticker. */
  startRoom: (key: string) => Promise<string>;
  /** My chat handle. */
  me: string | null | undefined;
  /** The token was minted in this wallet (roomIndexing.ts isOwnTokenKey). */
  ownToken: boolean;
  proveWaitMs?: number;
}

/** Already in the room, or it's mine: nothing to prove before opening it. */
export const opensAtOnce = (entry: TokenRoomEntry, me: string | null | undefined, ownToken: boolean): boolean =>
  !!entry.room && (entry.status === 'member' || ownToken || ownsGatedRoom(entry.room, me));

export async function openTokenRoom(entry: TokenRoomEntry, deps: RoomOpenDeps): Promise<RoomOpenResult> {
  const { prove, startRoom, me, ownToken, proveWaitMs = PROVE_WAIT_MS } = deps;
  const proving = Promise.resolve()
    .then(() => prove(entry.key))
    .catch(() => undefined);
  if (entry.room && opensAtOnce(entry, me, ownToken)) return { kind: 'open', room: entry.room };
  // A slow or stuck wallet never holds the row: after the wait, bit-sign's gate decides.
  await withTimeout(proving, proveWaitMs, 'Proving holdings').catch(() => undefined);
  try {
    if (entry.room) return { kind: 'open', room: entry.room };
    const ticker = await startRoom(entry.key);
    return { kind: 'open', room: { id: ticker, ticker, name: null, party_count: 1 } };
  } catch (e) {
    if (isNotYetIndexed(e, { ownToken })) return { kind: 'indexing' };
    return { kind: 'error', error: e };
  }
}
