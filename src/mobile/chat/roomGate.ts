import { GAMES_ENABLED } from '../storeBuild';
import type { TokenGate } from './tokenRooms';

/**
 * Open rooms that also carry a token gate (metadata.tokenGate, e.g. a game's room: ASSAULT gated on 1 $TERRORNODE).
 *
 * Owner, 25 Oct 2026: a token-gated room the user doesn't qualify for must not sit in "Your rooms" and must not
 * open; it may show only in discovery as a locked card ("Hold 1 $TERRORNODE to join · Play to earn"). bit-sign lets
 * a room's creator in without the token (token-room-gate.ts), so the wallet checks the holding itself, using
 * bit-sign's own count (GET /rooms/token-gated?key= → held_raw).
 */
export function roomTokenGate(metadata: unknown): TokenGate | null {
  const g = (metadata as { tokenGate?: unknown } | null | undefined)?.tokenGate as
    | { key?: unknown; symbol?: unknown; dec?: unknown; minAmountRaw?: unknown }
    | null
    | undefined;
  if (!g || typeof g.key !== 'string' || !/^[a-z0-9]+:[^\s]{1,200}$/i.test(g.key)) return null;
  const symbol = typeof g.symbol === 'string' && g.symbol.trim() ? g.symbol.trim().slice(0, 32) : 'TOKEN';
  const dec = Number.isInteger(g.dec) && (g.dec as number) >= 0 && (g.dec as number) <= 18 ? (g.dec as number) : 0;
  const minRaw = typeof g.minAmountRaw === 'string' && /^\d{1,40}$/.test(g.minAmountRaw) ? g.minAmountRaw : '1';
  return { key: g.key, symbol, dec, minRaw: BigInt(minRaw) > 0n ? minRaw : '1' };
}

/**
 * The BSV-21 token a room is about, for its "List on 1Sat" card (chat/RoomIndexCard.tsx): the token row's holding
 * when the room was opened from one, else the gate its owner chose in Room settings. Collections and ungated rooms
 * have none. One room, one card (RB, 6 Dec 2026).
 */
export function roomBsv21Token(
  holding: { kind: string; id: string; symbol: string } | null | undefined,
  metadata: unknown,
): { id: string; symbol: string } | null {
  if (holding) return holding.kind === 'bsv21' ? { id: holding.id, symbol: holding.symbol } : null;
  const g = roomTokenGate(metadata);
  return g && g.key.startsWith('bsv21:') ? { id: g.key.slice('bsv21:'.length), symbol: g.symbol } : null;
}

/**
 * A room's metadata with the gate its owner just saved (bit-sign `set_gate`'s answer), so the room shows it before
 * the next fetch. Null takes the gate off. Same key: the stored gate's other fields (spend rule) stay.
 */
export function withSavedGate(
  metadata: unknown,
  gate: { key: string; symbol: string; dec: number; minAmountRaw: string } | null,
): Record<string, unknown> {
  const meta: Record<string, unknown> = { ...((metadata as Record<string, unknown> | null | undefined) ?? {}) };
  const current = meta.tokenGate as { key?: unknown } | undefined;
  if (!gate) delete meta.tokenGate;
  else meta.tokenGate = current && current.key === gate.key ? { ...current, ...gate } : { ...gate };
  return meta;
}

/**
 * True only when bit-sign's count is known and below the minimum. Unknown (no answer yet, outage) keeps the room,
 * so a slow indexer never hides a room the user holds.
 */
export function lacksGate(gate: TokenGate | null, heldRaw: string | null | undefined): boolean {
  if (!gate || typeof heldRaw !== 'string' || !/^\d{1,40}$/.test(heldRaw)) return false;
  return BigInt(heldRaw) < BigInt(gate.minRaw);
}

const norm = (h: unknown) => (typeof h === 'string' ? h.trim().replace(/^[$@]/, '').toLowerCase() : '');

const tick = (t: unknown) => (typeof t === 'string' ? t.trim().replace(/^\$/, '').toUpperCase() : '');
/** The lookup is about this room (or names no room, the older shape). */
const sameRoom = (room: { ticker?: unknown } | null | undefined, lookup: { room?: { ticker: string } | null }) =>
  !lookup.room || !tick(room?.ticker) || tick(lookup.room.ticker) === tick(room?.ticker);

/**
 * Owner, 25 Oct 2026 ("keep the exemption"): a room's creator, or its token's claimed issuer, always sees and enters
 * their own gated room even holding 0. Creator = the room row's created_by_handle; issuer = bit-sign's
 * `you_are_issuer`, or the claimed issuer handle, from GET /rooms/token-gated.
 */
export function ownsGatedRoom(
  room: { created_by_handle?: unknown; ticker?: unknown } | null | undefined,
  me: string | null | undefined,
  lookup?: {
    youAreIssuer?: boolean;
    issuer?: { handle: string | null; claimed: boolean } | null;
    room?: { ticker: string } | null;
  } | null,
): boolean {
  // Any number of rooms may be gated on one token (rooms are not tokens), and the lookup describes the one bit-sign
  // picks for the token. Its issuer facts only count for that room: in somebody else's room, its owner sets the rules.
  const look = lookup && sameRoom(room, lookup) ? lookup : null;
  if (look?.youAreIssuer) return true;
  const mine = norm(me);
  if (!mine) return false;
  if (norm(room?.created_by_handle) === mine) return true;
  return !!look?.issuer?.claimed && norm(look.issuer.handle) === mine;
}

/** Locked for me: the gate is known unmet and I'm not the room's creator or issuer. */
export function lockedForMe(
  room: { metadata?: unknown; created_by_handle?: unknown; ticker?: unknown },
  me: string | null | undefined,
  heldRaw: string | null | undefined,
  lookup?: Parameters<typeof ownsGatedRoom>[2],
): TokenGate | null {
  const gate = roomTokenGate(room.metadata);
  if (!gate || !lacksGate(gate, heldRaw) || ownsGatedRoom(room, me, lookup)) return null;
  return gate;
}

/** "1", "2.5": a raw amount in whole tokens for the lock line. */
function whole(raw: string, dec: number): string {
  if (!dec) return raw;
  const s = raw.padStart(dec + 1, '0');
  const frac = s.slice(-dec).replace(/0+$/, '');
  return frac ? `${s.slice(0, -dec)}.${frac}` : s.slice(0, -dec);
}

/**
 * "Hold 1 $TERRORNODE to join · Play to earn" (the play line only for a room with its own site). Games are bWalletX
 * only, so a store build never adds the play line (round A8, S5).
 */
export function lockedLine(gate: TokenGate, hasSite: boolean): string {
  return `Hold ${whole(gate.minRaw, gate.dec)} $${gate.symbol} to join${GAMES_ENABLED && hasSite ? ' · Play to earn' : ''}`;
}

/** The token's on-chain icon for a BSV-21 gate: its deploy outpoint's _0 output on ORDFS. Null for anything else. */
export function gateIconUrl(gate: TokenGate | null): string | null {
  const m = gate?.key.match(/^bsv21:([0-9a-f]{64})_\d+$/i);
  return m ? `https://ordfs.network/content/${m[1]!.toLowerCase()}_0` : null;
}
