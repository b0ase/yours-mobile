import type { OneSatContext } from '@1sat/actions';
import { ChatApiError } from './api';
import { parseOverlayStatus, type OverlayStatus } from '../tokens/indexFund';
import { withTimeout } from '../withTimeout';

/**
 * A token room opened right after its token was minted: bit-sign checks the holding through the
 * 1Sat indexer, which has not caught up yet. That is a wait, not an error (owner, 8 Oct 2026):
 * the Chat tab shows "Indexing your token…" and retries until the room opens.
 *
 * What bit-sign actually returns before the indexer has the token (rooms/token-gated POST,
 * resolveOneSatGate): 404 "That is not a BSV-21 token." / "That is not a 1Sat collection.",
 * 502 "…the 1Sat indexer did not answer.", or — token known, balance not yet — a 403 without a
 * structured `token_gated` refusal. The 403 is only treated as indexing for a token this wallet
 * minted itself (anyone else's 403 means they really don't hold enough).
 */
export function isNotYetIndexed(e: unknown, opts: { ownToken?: boolean } = {}): boolean {
  if (!(e instanceof ChatApiError)) return false;
  if (e.status === 404) return true;
  if (e.status === 502 && /indexer/i.test(e.message)) return true;
  if (e.status === 403 && opts.ownToken) {
    const d = e.data as { token_gated?: unknown } | null;
    return !(d && typeof d === 'object' && d.token_gated === true);
  }
  return false;
}

/** Fast retries for the first few minutes, then a slow poll for as long as the screen is open. */
export const INDEXING_FAST_MS = 5_000;
export const INDEXING_FAST_WINDOW_MS = 3 * 60_000;
export const INDEXING_SLOW_MS = 30_000;

/** Delay before the next attempt, given how long we have been waiting. */
export const indexingRetryDelay = (elapsedMs: number): number =>
  elapsedMs < INDEXING_FAST_WINDOW_MS ? INDEXING_FAST_MS : INDEXING_SLOW_MS;

export const indexingMessage = (elapsedMs: number): string =>
  elapsedMs < INDEXING_FAST_WINDOW_MS
    ? 'Indexing your token… your room opens shortly'
    : "Still indexing — this can take a few minutes. We'll keep checking.";

/** Is `key` (bsv21:<id> / coll:<id>) one of the wallet's own minted tokens? */
export const isOwnTokenKey = (key: string, own: readonly { tokenId: string }[]): boolean => {
  const id = key.replace(/^(bsv21|coll):/, '').replace('.', '_');
  return own.some((t) => t.tokenId.replace('.', '_') === id);
};

// ── The open room's indexing card (RB, 5 Dec 2026) ──

/**
 * Inside an open BSV-21 room, until 1Sat lists the token (`status.is_active`), the first thing shown is its
 * indexing card (chat/RoomIndexCard.tsx). 1Sat only indexes a token once its fee address is funded, and minting
 * doesn't pay that, so until then other wallets can't see it and holders can't prove their holdings.
 *  - active: 1Sat lists it: show nothing.
 *  - needs: 1Sat knows it, not active: the issuer gets the card with the price, anyone else a short line.
 *  - missing: 1Sat answered that it doesn't know the token (404): the same line, nothing to pay yet.
 *  - unknown: 1Sat didn't answer: show nothing (never ask for money on a guess).
 */
export type RoomIndexState =
  | { kind: 'active' }
  | { kind: 'needs'; status: OverlayStatus }
  | { kind: 'missing' }
  | { kind: 'unknown' };

/** Classify one 1Sat answer (`details`) or its failure (`error`, an HttpError carries `status`). */
export const classifyRoomIndex = (details: unknown, error?: unknown): RoomIndexState => {
  if (error !== undefined) {
    const status = (error as { status?: unknown } | null)?.status;
    return status === 404 ? { kind: 'missing' } : { kind: 'unknown' };
  }
  const s = parseOverlayStatus(details);
  if (!s) return { kind: 'unknown' };
  return s.isActive ? { kind: 'active' } : { kind: 'needs', status: s };
};

/** Is the card (or the members' line) shown for this state? */
export const roomIndexPending = (s: RoomIndexState | null | undefined): boolean =>
  s?.kind === 'needs' || s?.kind === 'missing';

/** Ask 1Sat again this often while the room is open and the token isn't listed. */
export const ROOM_INDEX_POLL_MS = 30_000;
const ROOM_INDEX_TIMEOUT_MS = 8_000;

type FreshDetails = { getTokenDetails(id: string, o?: { fresh?: boolean }): Promise<unknown> };

/**
 * Read 1Sat's status for an open room. Always fresh: the 1Sat client caches token details per session, and a
 * cached "inactive" would keep the card up after the token is listed. A fresh answer also refreshes that cache,
 * so the pay flow (useRoomSetup) prices from the same answer.
 */
export async function readRoomIndex(
  ctx: OneSatContext,
  tokenId: string,
  timeoutMs = ROOM_INDEX_TIMEOUT_MS,
): Promise<RoomIndexState> {
  const c = (ctx.services as unknown as { bsv21?: FreshDetails } | undefined)?.bsv21;
  if (!c) return { kind: 'unknown' };
  try {
    const details = await withTimeout(
      c.getTokenDetails(tokenId.replace('.', '_'), { fresh: true }),
      timeoutMs,
      'Indexer status',
    );
    return classifyRoomIndex(details);
  } catch (e) {
    return classifyRoomIndex(undefined, e);
  }
}

/** Members who aren't the issuer: why the token isn't visible elsewhere yet. */
export const notIndexedLine = (symbol: string): string =>
  `$${symbol} isn't indexed yet: other wallets can't see it until the issuer pays its indexing deposit`;
