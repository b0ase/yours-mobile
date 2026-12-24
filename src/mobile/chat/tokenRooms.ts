/**
 * Token rooms — the pure part (unit-tested in tokenRooms.test.ts).
 *
 * Owner's model: chatrooms are TOKEN ROOMS ONLY. One room per BSV-21 token or 1Sat collection
 * the wallet holds; it appears when you hold ≥ the room minimum and goes when you don't. "You buy
 * a token, it adds to your chatrooms, you chat." An invite is the room token, sent.
 *
 * The server (bit-sign) is the system of record and enforces the gate on every read/post; the
 * wallet's view here only decides what to SHOW. See docs/TOKEN-ROOMS.md.
 */
import type { ChatRoom } from './messages';
import { ownsGatedRoom } from './roomGate';
import { parseSpendCharge, type SpendCharge } from './roomSpend';

export type TokenKind = 'bsv21' | 'coll';

/** A token the wallet holds, as the Chat list needs it. */
export interface Holding {
  kind: TokenKind;
  /** txid_vout (token origin / collection origin). */
  id: string;
  symbol: string;
  dec: number;
  /** Raw (unscaled) amount held; for a collection, the item count. */
  amountRaw: string;
  icon?: string | null;
}

/** The gate as bit-sign describes it (room metadata.tokenGate, or a 403 body's `gate`). */
export interface TokenGate {
  key: string;
  symbol: string;
  dec: number;
  minRaw: string;
}

/** Server's answer to GET /rooms/token-gated?key= */
export interface TokenRoomLookup {
  key: string;
  room: { ticker: string; name: string | null; members: number } | null;
  gate?: TokenGate;
  heldRaw?: string | null;
  member?: boolean;
  /** Present when the room is someone's personal-token room. */
  personal?: { name: string; by: string; tokenId: string | null } | null;
  /** Issuer-set spend rule. Per message: enforced by bit-sign. Minute / hour / day: shown only. */
  spend?: RoomSpendRule | null;
  /** What a message costs me here (bit-sign `spend_charge`); absent on older servers. */
  spendCharge?: SpendCharge | null;
  /** Who administers the room: the token's issuer, once claimed. */
  issuer?: { address: string | null; handle: string | null; claimed: boolean } | null;
  youAreIssuer?: boolean;
  /** Who may start the room's Space (bit-sign `space_start`); `text` is shown as-is. */
  spaceStart?: SpaceStartRule | null;
}

/** bit-sign `space_start`: the room's rule for starting a Space, with the plain line to show. */
export interface SpaceStartRule {
  mode: string;
  value: string | number | null;
  text: string;
  needRaw: string | null;
}

export const parseSpaceStart = (v: unknown): SpaceStartRule | null => {
  if (!v || typeof v !== 'object') return null;
  const d = v as { mode?: unknown; value?: unknown; text?: unknown; need_raw?: unknown };
  const text = typeof d.text === 'string' ? d.text.trim() : '';
  if (!text) return null;
  return {
    mode: typeof d.mode === 'string' ? d.mode : '',
    value: typeof d.value === 'string' || typeof d.value === 'number' ? d.value : null,
    text,
    needRaw: typeof d.need_raw === 'string' ? d.need_raw : null,
  };
};

/** The line a room's rules sheet shows for its Space rule, or null when the server sent none. */
export const spaceStartLine = (r: SpaceStartRule | null | undefined): string | null =>
  r?.text ? `Starting a Space: ${r.text}` : null;

/**
 * A holding the wallet's own index can't see (MNEE is cosigned and not in the 1Sat index), taken
 * from the server's lookup: bit-sign checked the balance itself. Null when the lookup shows neither
 * membership nor a balance at the gate's minimum.
 */
export const holdingFromLookup = (look: TokenRoomLookup | null | undefined): Holding | null => {
  const g = look?.gate;
  const k = g ? parseTokenKey(g.key) : null;
  if (!look || !g || !k) return null;
  const held = look.heldRaw ?? null;
  const enough = held !== null && /^\d+$/.test(held) && /^\d+$/.test(g.minRaw) && BigInt(held) >= BigInt(g.minRaw);
  if (!enough && !look.member) return null;
  return { kind: k.kind, id: k.id, symbol: g.symbol, dec: g.dec, amountRaw: enough ? held : g.minRaw };
};

export interface RoomSpendRule {
  amountRaw: string;
  per: 'message' | 'minute' | 'hour' | 'day';
  to: 'issuer' | 'burn';
  /** Default: the room token. 'sats': per message, to the issuer. */
  unit?: 'token' | 'sats';
  /** Rule version (ISO), set by bit-sign when saved. */
  since?: string;
}

/** Only per-message rules are enforced (phase 2: per minute / hour / day). */
export const spendEnforced = (s: RoomSpendRule | null | undefined): boolean => s?.per === 'message';
export const SPEND_ENFORCED_NOTE = 'Enforced: every message carries its payment.';
export const SPEND_COMING_NOTE = 'Shown to members; enforcement coming.';

const PERS = ['message', 'minute', 'hour', 'day'] as const;

export const parseSpend = (v: unknown): RoomSpendRule | null => {
  if (!v || typeof v !== 'object') return null;
  const o = v as { amountRaw?: unknown; per?: unknown; to?: unknown; unit?: unknown; since?: unknown };
  if (typeof o.amountRaw !== 'string' || !/^\d+$/.test(o.amountRaw) || /^0+$/.test(o.amountRaw)) return null;
  if (!PERS.includes(o.per as RoomSpendRule['per'])) return null;
  if (o.to !== 'issuer' && o.to !== 'burn') return null;
  return {
    amountRaw: o.amountRaw,
    per: o.per as RoomSpendRule['per'],
    to: o.to,
    ...(o.unit === 'sats' ? { unit: 'sats' as const } : {}),
    ...(typeof o.since === 'string' ? { since: o.since } : {}),
  };
};

/** "Spend 5 $ACME per message, burned" — a member-facing summary of the rule. */
export const spendLabel = (s: RoomSpendRule | null | undefined, symbol: string, dec: number): string => {
  if (!s) return 'No spend to chat';
  const where = s.to === 'burn' ? 'burned' : 'to the issuer';
  const amt = s.unit === 'sats' ? `${s.amountRaw} sats` : `${formatRaw(s.amountRaw, dec)} $${symbol}`;
  return `Spend ${amt} per ${s.per}, ${where}`;
};

export type EntryStatus =
  /** You're in: open the conversation. */
  | 'member'
  /** A room exists and you hold enough; opening it joins you (the server admits holders). */
  | 'join'
  /** No room for this token yet: opening it creates it. */
  | 'start';

export interface TokenRoomEntry {
  key: string;
  holding: Holding;
  status: EntryStatus;
  /** Present for member / join. */
  room: ChatRoom | null;
  gate: TokenGate;
  members: number | null;
}

const OUTPOINT = /^([0-9a-f]{64})[._](\d{1,6})$/i;

export const normOutpoint = (s: string): string | null => {
  const m = (s || '').trim().match(OUTPOINT);
  // One spelling per token, as bit-sign keeps it: the output is a plain number ("_00" is output 0).
  return m ? `${m[1].toLowerCase()}_${Number(m[2])}` : null;
};

export const tokenKey = (kind: TokenKind, id: string): string | null => {
  const o = normOutpoint(id);
  return o ? `${kind}:${o}` : null;
};

export const parseTokenKey = (key: string): { kind: TokenKind; id: string } | null => {
  const i = (key || '').indexOf(':');
  const kind = key.slice(0, i);
  if (i <= 0 || (kind !== 'bsv21' && kind !== 'coll')) return null;
  const id = normOutpoint(key.slice(i + 1));
  return id ? { kind, id } : null;
};

// ── amounts (raw strings, BigInt) ──
export const atLeast = (raw: string | null | undefined, min: string): boolean => {
  try {
    return BigInt(raw || '0') >= BigInt(min || '1');
  } catch {
    return false;
  }
};

export const defaultMinRaw = (dec: number): string =>
  (BigInt(10) ** BigInt(Number.isInteger(dec) && dec > 0 && dec <= 18 ? dec : 0)).toString();

export function formatRaw(raw: string, dec: number): string {
  let n: bigint;
  try {
    n = BigInt(raw || '0');
  } catch {
    return '0';
  }
  if (dec <= 0) return n.toString();
  const s = n.toString().padStart(dec + 1, '0');
  const frac = s.slice(-dec).replace(/0+$/, '');
  return frac ? `${s.slice(0, -dec)}.${frac}` : s.slice(0, -dec);
}

/** "1.5" at 2 decimals → "150"; null if not a positive amount with at most `dec` decimals. */
export function toRawAmount(human: string, dec: number): string | null {
  const m = (human || '').trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > Math.max(0, dec)) return null;
  const raw = BigInt(m[1] + frac.padEnd(Math.max(0, dec), '0'));
  return raw > BigInt(0) ? raw.toString() : null;
}

/** "1 $FILM" / "2 items" */
export const amountLabel = (raw: string, gate: Pick<TokenGate, 'key' | 'symbol' | 'dec'>): string => {
  if (gate.key.startsWith('coll:')) {
    const n = formatRaw(raw, 0);
    return `${n} ${n === '1' ? 'item' : 'items'}`;
  }
  return `${formatRaw(raw, gate.dec)} $${gate.symbol}`;
};

/** Digits grouped for reading: "1000000" → "1,000,000" (decimals untouched). */
const grouped = (n: string): string => {
  const [whole = '', frac] = n.split('.');
  const g = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac === undefined ? g : `${g}.${frac}`;
};

/**
 * The token room header's line under the title: "1 holder · you hold 1,000,000". The title is already the ticker,
 * so the line doesn't say it again. A collection keeps its word: "3 holders · you hold 2 items".
 */
export const roomHoldLine = (members: number, raw: string, gate: Pick<TokenGate, 'key' | 'symbol' | 'dec'>): string => {
  const held = gate.key.startsWith('coll:') ? amountLabel(raw, gate) : grouped(formatRaw(raw, gate.dec));
  const holders = `${grouped(String(members))} holder${members === 1 ? '' : 's'}`;
  // '0' is the creator's row on a device that can't see the tokens yet (buildTokenRoomList).
  return raw === '0' ? `${holders} · your room` : `${holders} · you hold ${held}`;
};

/** The locked-room line: "Hold 1 $FILM to join". */
export const holdLine = (gate: TokenGate): string =>
  gate.key.startsWith('coll:')
    ? `Hold ${amountLabel(gate.minRaw, gate)} from ${gate.symbol} to join`
    : `Hold ${amountLabel(gate.minRaw, gate)} to join`;

/** Room settings' read-only line for members (RB, 6 Dec 2026): "Who can enter: holders of 1 $FILM". */
export const whoCanEnterLine = (gate: TokenGate | null): string =>
  !gate
    ? 'Who can enter: anyone with the link'
    : gate.key.startsWith('coll:')
      ? `Who can enter: holders of ${amountLabel(gate.minRaw, gate)} from ${gate.symbol}`
      : `Who can enter: holders of ${amountLabel(gate.minRaw, gate)}`;

// ── reading server shapes ──
type RawGate = { key?: unknown; symbol?: unknown; dec?: unknown; minAmountRaw?: unknown; min_raw?: unknown };

const asGate = (g: RawGate | null | undefined): TokenGate | null => {
  if (!g || typeof g.key !== 'string' || !parseTokenKey(g.key)) return null;
  const minRaw = typeof g.minAmountRaw === 'string' ? g.minAmountRaw : typeof g.min_raw === 'string' ? g.min_raw : '1';
  return {
    key: g.key,
    symbol: typeof g.symbol === 'string' && g.symbol ? g.symbol : 'TOKEN',
    dec: Number(g.dec) || 0,
    minRaw: /^\d+$/.test(minRaw) ? minRaw : '1',
  };
};

/** The token gate on a room from GET /rooms (metadata.tokenGate), if it is a token room. */
export const gateOfRoom = (room: ChatRoom): TokenGate | null =>
  asGate((room.metadata as { tokenGate?: RawGate } | null | undefined)?.tokenGate);

export interface GateRefusal {
  message: string;
  gate: TokenGate;
  heldRaw: string | null;
  room: { ticker: string; name: string | null; members: number } | null;
}

/** A 403 body from a gated room (`token_gated: true`), or null for any other error. */
export const parseGateRefusal = (data: unknown): GateRefusal | null => {
  if (!data || typeof data !== 'object') return null;
  const d = data as { token_gated?: unknown; gate?: RawGate; error?: unknown; held_raw?: unknown; room?: unknown };
  if (d.token_gated !== true) return null;
  const gate = asGate(d.gate);
  if (!gate) return null;
  const r = d.room as { ticker?: unknown; name?: unknown; members?: unknown } | undefined;
  return {
    message: typeof d.error === 'string' ? d.error : holdLine(gate),
    gate,
    heldRaw: typeof d.held_raw === 'string' ? d.held_raw : null,
    room:
      r && typeof r.ticker === 'string'
        ? { ticker: r.ticker, name: typeof r.name === 'string' ? r.name : null, members: Number(r.members) || 0 }
        : null,
  };
};

export const parseLookup = (data: unknown): TokenRoomLookup | null => {
  if (!data || typeof data !== 'object') return null;
  const d = data as {
    key?: unknown;
    room?: unknown;
    gate?: RawGate;
    held_raw?: unknown;
    member?: unknown;
    personal?: unknown;
    spend?: unknown;
    spend_charge?: unknown;
    issuer?: { address?: unknown; handle?: unknown; claimed?: unknown } | null;
    you_are_issuer?: unknown;
    space_start?: unknown;
  };
  if (typeof d.key !== 'string') return null;
  const r = d.room as { ticker?: unknown; name?: unknown; members?: unknown } | null | undefined;
  return {
    key: d.key,
    room:
      r && typeof r.ticker === 'string'
        ? { ticker: r.ticker, name: typeof r.name === 'string' ? r.name : null, members: Number(r.members) || 0 }
        : null,
    gate: asGate(d.gate) ?? undefined,
    heldRaw: typeof d.held_raw === 'string' ? d.held_raw : null,
    member: d.member === true,
    personal: asPersonal(d.personal),
    spend: parseSpend(d.spend),
    spendCharge: parseSpendCharge(d.spend_charge),
    issuer: d.issuer
      ? {
          address: typeof d.issuer.address === 'string' ? d.issuer.address : null,
          handle: typeof d.issuer.handle === 'string' ? d.issuer.handle : null,
          claimed: d.issuer.claimed === true,
        }
      : null,
    youAreIssuer: d.you_are_issuer === true,
    spaceStart: parseSpaceStart(d.space_start),
  };
};

type RawPersonal = { name?: unknown; by?: unknown; tokenId?: unknown; token_id?: unknown };
const asPersonal = (p: unknown): TokenRoomLookup['personal'] => {
  const r = p as RawPersonal | null | undefined;
  if (!r || typeof r.name !== 'string' || !r.name) return null;
  const id = typeof r.tokenId === 'string' ? r.tokenId : typeof r.token_id === 'string' ? r.token_id : null;
  return { name: r.name, by: typeof r.by === 'string' ? r.by : r.name, tokenId: id ? normOutpoint(id) : null };
};

/** A member room's personal-token binding (metadata.personal), if any. */
export const personalOfRoom = (room: ChatRoom): TokenRoomLookup['personal'] =>
  asPersonal((room.metadata as { personal?: unknown } | null | undefined)?.personal);

/**
 * The lookup (GET token-gated?key=) as it applies to one room. It describes the room bit-sign picks for the token, and
 * several rooms may be gated on the same token: for any other room only the token facts hold (your balance); that
 * room's rules, spend charge and issuer are not these, so they are dropped rather than borrowed.
 */
export function lookupForRoom(
  look: TokenRoomLookup | null | undefined,
  ticker: string | null | undefined,
): TokenRoomLookup | null {
  if (!look) return null;
  const t = (x: string | null | undefined) => (x ?? '').trim().replace(/^\$/, '').toUpperCase();
  if (!look.room || !t(ticker) || t(look.room.ticker) === t(ticker)) return look;
  return { key: look.key, room: null, heldRaw: look.heldRaw ?? null };
}

type RoomMeta = { kind?: unknown; personal?: unknown; issuer?: { handle?: unknown } | null };
const handleOf = (h: unknown) => (typeof h === 'string' ? h.trim().replace(/^[$@]/, '').toLowerCase() : '');

/**
 * Which of several rooms gated on one token stands for the token (bit-sign's token-room-pick.ts, same order).
 * Any number of rooms may let in a token's holders (rooms are not tokens), so the pick must never crown a stranger's
 * room: first the room bit-sign's lookup names, then a room the token's proven issuer owns, then the token's own room,
 * then the oldest; ties by ticker.
 */
export function pickRoomForToken(rooms: ChatRoom[], preferTicker?: string | null): ChatRoom | null {
  if (!rooms.length) return null;
  const want = (preferTicker ?? '').toUpperCase();
  const tier = (r: ChatRoom): number => {
    if (want && r.ticker.toUpperCase() === want) return 0;
    const m = (r.metadata ?? {}) as RoomMeta;
    const own = m.kind !== 'open';
    if (m.personal) return 1;
    const issuer = handleOf(m.issuer?.handle);
    if (m.issuer && (own || (issuer && issuer === handleOf(r.created_by_handle)))) return 1;
    return own ? 2 : 3;
  };
  const at = (r: ChatRoom) => Date.parse(r.created_at ?? '') || Number.MAX_SAFE_INTEGER;
  return [...rooms].sort((a, b) => tier(a) - tier(b) || at(a) - at(b) || a.ticker.localeCompare(b.ticker))[0];
}

/**
 * The Chat list: one entry per held token, joined with bit-sign's token rooms.
 *
 * - Only TOKEN rooms; DMs and other bChat rooms are not shown (owner decision).
 * - A held token appears only if the holding meets the room minimum (the room's, when one
 *   exists; otherwise the default of one whole token / one item).
 * - Member rooms whose token the wallet no longer holds enough of disappear (the server
 *   revokes on the next request anyway).
 * - `lookups` (GET token-gated per key) fill in rooms you are not yet a member of.
 */
export function buildTokenRoomList(
  holdings: Holding[],
  myRooms: ChatRoom[],
  lookups: Record<string, TokenRoomLookup | undefined> = {},
  me?: string | null,
): TokenRoomEntry[] {
  const roomsByKey = new Map<string, ChatRoom[]>();
  for (const r of myRooms) {
    const g = gateOfRoom(r);
    if (g) roomsByKey.set(g.key, [...(roomsByKey.get(g.key) ?? []), r]);
  }
  const roomByKey = new Map<string, ChatRoom>();
  for (const [k, rs] of roomsByKey) {
    const r = pickRoomForToken(rs, lookups[k]?.room?.ticker);
    if (r) roomByKey.set(k, r);
  }
  const out: TokenRoomEntry[] = [];
  const seen = new Set<string>();
  for (const h of holdings) {
    const key = tokenKey(h.kind, h.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const mine = roomByKey.get(key) ?? null;
    const look = lookups[key];
    const gate: TokenGate = (mine && gateOfRoom(mine)) ||
      look?.gate || {
        key,
        symbol: h.symbol,
        dec: h.kind === 'coll' ? 0 : h.dec,
        minRaw: h.kind === 'coll' ? '1' : defaultMinRaw(h.dec),
      };
    if (!atLeast(h.amountRaw, gate.minRaw) && !ownsGatedRoom(mine, me)) continue;
    if (mine) {
      out.push({ key, holding: h, status: 'member', room: mine, gate, members: mine.party_count ?? null });
    } else if (look?.room) {
      const room: ChatRoom = {
        id: look.room.ticker,
        ticker: look.room.ticker,
        name: look.room.name,
        party_count: look.room.members,
      };
      out.push({ key, holding: h, status: look.member ? 'member' : 'join', room, gate, members: look.room.members });
    } else {
      out.push({ key, holding: h, status: 'start', room: null, gate, members: null });
    }
  }
  // The room's creator always sees their own room (roomGate.ts, owner 25 Oct 2026), even where this wallet
  // can't see the tokens yet: on another device, a token 1Sat doesn't index until its deposit is paid.
  for (const [key, rs] of roomsByKey) {
    if (seen.has(key)) continue;
    const r = pickRoomForToken(
      rs.filter((x) => ownsGatedRoom(x, me)),
      lookups[key]?.room?.ticker,
    );
    const g = r ? gateOfRoom(r) : null;
    const k = g ? parseTokenKey(g.key) : null;
    if (!r || !g || !k) continue;
    seen.add(g.key);
    const holding: Holding = { kind: k.kind, id: k.id, symbol: g.symbol, dec: g.dec, amountRaw: '0' };
    out.push({ key: g.key, holding, status: 'member', room: r, gate: g, members: r.party_count ?? null });
  }
  const t = (e: TokenRoomEntry) => Date.parse(e.room?.last_message?.created_at ?? e.room?.updated_at ?? '') || 0;
  return out.sort((a, b) => t(b) - t(a) || a.gate.symbol.localeCompare(b.gate.symbol));
}

// ── wallet keys to prove ──

export interface Derivation {
  protocolID: [0 | 1 | 2, string];
  keyID: string;
  counterparty: string;
}

/** The derivation a wallet output's customInstructions records, if any. */
export const derivationOf = (customInstructions: string | undefined): Derivation | null => {
  if (!customInstructions) return null;
  try {
    const o = JSON.parse(customInstructions) as Partial<Derivation>;
    if (!Array.isArray(o.protocolID) || typeof o.keyID !== 'string' || !o.keyID) return null;
    const [level, name] = o.protocolID as [number, string];
    if (![0, 1, 2].includes(level) || typeof name !== 'string') return null;
    return { protocolID: [level as 0 | 1 | 2, name], keyID: o.keyID, counterparty: o.counterparty || 'self' };
  } catch {
    return null;
  }
};

/** Distinct derivations, capped (each costs one signature). */
export const uniqueDerivations = (list: (Derivation | null)[], cap = 25): Derivation[] => {
  const seen = new Set<string>();
  const out: Derivation[] = [];
  for (const d of list) {
    if (!d) continue;
    const k = JSON.stringify([d.protocolID, d.keyID, d.counterparty]);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(d);
    if (out.length >= cap) break;
  }
  return out;
};

/** Must match bit-sign's addressProofMessage. */
export const addressProofMessage = (handle: string, ts: number) =>
  `bitcoinchat.online address proof: $${handle}: ${ts}`;

/** Invite input: "$alice" / "alice" → handle; a base58 address → address. */
export const parseInvitee = (input: string): { handle: string } | { address: string } | null => {
  const s = (input || '').trim();
  if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) return { address: s };
  const h = s.replace(/^\$/, '');
  return /^[\w.-]{1,64}$/.test(h) ? { handle: h.toLowerCase() } : null;
};

/**
 * Cold open before the wallet's holdings arrive: stand-in holdings for the token rooms the user is
 * already in (from the cached room list), at the gate minimum, so those rows render at once.
 * Replaced by the real holdings as soon as they load.
 */
export const holdingsFromRooms = (rooms: ChatRoom[]): Holding[] =>
  rooms.flatMap((r) => {
    const g = gateOfRoom(r);
    const k = g ? parseTokenKey(g.key) : null;
    return g && k ? [{ kind: k.kind, id: k.id, symbol: g.symbol, dec: g.dec, amountRaw: g.minRaw }] : [];
  });
