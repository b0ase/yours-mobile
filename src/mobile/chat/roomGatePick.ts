/**
 * "Who can enter" for a room you own (RB, 6 Dec 2026: "Rooms are FREE to create. THEN you specify which token you
 * want to gate it from INSIDE the room"). The pure part of chat/RoomGatePicker.tsx: which tokens to offer, and
 * reading a pasted token id. bit-sign (`set_gate`, lib/open-room-gate-rules.ts) checks everything again: the token
 * comes from the chain, and a token that already has a room is refused. PURE (roomGatePick.test.ts).
 */
import { normOutpoint, parseTokenKey, type Holding } from './tokenRooms';

export interface GateChoice {
  /** bsv21:<txid>_<vout> or coll:<txid>_<vout>. */
  key: string;
  /** "$FILM", or a collection's name. */
  label: string;
}

/**
 * The user's tokens to pick from: what the wallet holds (BSV-21 tokens and 1Sat collections), then tokens this
 * wallet minted that it may not see yet (a token 1Sat hasn't listed). One entry per token.
 */
export function gateChoices(
  holdings: readonly Pick<Holding, 'kind' | 'id' | 'symbol'>[] | null | undefined,
  own: readonly { tokenId: string; ticker: string }[] = [],
): GateChoice[] {
  const out: GateChoice[] = [];
  const seen = new Set<string>();
  const add = (kind: 'bsv21' | 'coll', id: string, symbol: string) => {
    const o = normOutpoint(id);
    const key = o ? `${kind}:${o}` : null;
    if (!key || seen.has(key)) return;
    seen.add(key);
    const s = (symbol || '').trim().replace(/^\$+/, '') || 'TOKEN';
    out.push({ key, label: kind === 'coll' ? s : `$${s}` });
  };
  for (const h of holdings ?? []) add(h.kind, h.id, h.symbol);
  for (const t of own) add('bsv21', t.tokenId, t.ticker);
  return out;
}

/** A pasted token: a BSV-21 id (<txid>_<vout> or <txid>.<vout>) or a full bsv21: / coll: key. Null if neither. */
export function parseGateInput(text: string): string | null {
  const t = (text || '').trim();
  if (!t) return null;
  const bare = normOutpoint(t);
  if (bare) return `bsv21:${bare}`;
  const k = parseTokenKey(t);
  return k ? `${k.kind}:${k.id}` : null;
}

/** A plain minimum ("1", "0.5"), or null when it isn't a positive amount. Blank = one whole token (null too). */
export function gateMinInput(text: string): string | null {
  const t = (text || '').trim();
  return /^\d+(\.\d+)?$/.test(t) && /[1-9]/.test(t) ? t : null;
}
