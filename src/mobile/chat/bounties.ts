/**
 * Bounties in a token room — pure state for the Chat tab's Bounties sheet.
 *
 * Server: bit-sign feat/bounty-payouts. Lifecycle open → claimed (PR URL) → merged (GitHub
 * webhook) → paid (the payer's wallet sends, then posts the txid). The server never holds keys:
 * "Pay" fetches a transfer spec and this wallet performs it with its normal approval.
 */
import { wordsKey } from '../account/paidParts';

export type BountyStatus = 'open' | 'claimed' | 'merged' | 'paid' | string;

export interface Bounty {
  bounty_no: number;
  title: string;
  status: BountyStatus;
  created_by: string;
  claimed_by: string | null;
  agent_label: string | null;
  payout_kind: 'room_token' | 'bsv' | 'share_class' | null;
  reward: string | null;
  reward_token_raw: string | null;
  reward_sats: number | null;
  github_pr_url: string | null;
  paid_txid: string | null;
}

export type Transfer =
  | { type: 'bsv21'; tokenId: string; amountRaw: string; address: string }
  | { type: 'bsv'; sats: number; address: string };

export interface PayoutSpec {
  ticker: string;
  bountyNo: number;
  claimant: string;
  transfers: Transfer[];
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const num = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null;

/** Server rows → Bounty. Only paid-on-merge bounties (payout_kind set) are shown. */
export function parseBounties(data: unknown): Bounty[] {
  const rows = (data && typeof data === 'object' ? (data as { bounties?: unknown }).bounties : null) ?? [];
  if (!Array.isArray(rows)) return [];
  const out: Bounty[] = [];
  for (const r of rows as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') continue;
    const no = num(r.bounty_no);
    const kind = r.payout_kind;
    if (!no || (kind !== 'room_token' && kind !== 'bsv')) continue;
    if (r.status === 'cancelled') continue;
    out.push({
      bounty_no: no,
      title: str(r.title) ?? `Bounty #${no}`,
      status: str(r.status) ?? 'open',
      created_by: str(r.created_by) ?? '',
      claimed_by: str(r.claimed_by_handle) ?? str(r.claimed_by),
      agent_label: str(r.agent_label),
      payout_kind: kind,
      reward: str(r.reward),
      reward_token_raw: r.reward_token_raw == null ? null : String(r.reward_token_raw),
      reward_sats: num(r.reward_sats),
      github_pr_url: str(r.github_pr_url),
      paid_txid: str(r.paid_txid),
    });
  }
  return out;
}

const ORDER: Record<string, number> = { open: 0, claimed: 1, merged: 2, paid: 3 };
export const sortBounties = (bs: Bounty[]) =>
  [...bs].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || a.bounty_no - b.bounty_no);

export function formatRaw(raw: string, dec: number): string {
  if (!/^\d+$/.test(raw)) return raw;
  if (!dec) return raw;
  const s = raw.padStart(dec + 1, '0');
  const whole = s.slice(0, -dec);
  const frac = s.slice(-dec).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

export function rewardLabel(b: Bounty, token: { symbol: string; dec: number } | null): string {
  const parts: string[] = [];
  if (b.reward_token_raw)
    parts.push(token ? `${formatRaw(b.reward_token_raw, token.dec)} $${token.symbol}` : `${b.reward_token_raw} tokens`);
  if (b.reward_sats) parts.push(`${b.reward_sats.toLocaleString('en-US')} sats`);
  return parts.join(' + ') || b.reward || '—';
}

export const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/pull\/\d{1,7}\/?$/;

/** Client-side precheck; the server re-checks (and also that the PR is in the room's repo). */
export function claimCheck(b: Bounty, me: string, prUrl: string): string | null {
  if (b.status !== 'open') return `Already ${b.status}`;
  if (b.created_by === me) return 'You created this bounty';
  if (!PR_URL.test(prUrl.trim())) return 'Paste a github.com/owner/repo/pull/N link';
  return null;
}

/** Show "Pay" on a merged bounty to someone who might be the payer (server decides). */
export const showPay = (b: Bounty, me: string, isAdmin: boolean) =>
  b.status === 'merged' && !b.paid_txid && b.claimed_by !== me && (isAdmin || b.created_by === me);

export function parseSpec(data: unknown): PayoutSpec | null {
  const s = data && typeof data === 'object' ? (data as { spec?: unknown }).spec : null;
  if (!s || typeof s !== 'object') return null;
  const o = s as Record<string, unknown>;
  const transfers: Transfer[] = [];
  for (const t of (Array.isArray(o.transfers) ? o.transfers : []) as Record<string, unknown>[]) {
    const address = str(t?.address);
    if (!address) return null;
    if (t.type === 'bsv21' && str(t.tokenId) && /^[1-9]\d*$/.test(String(t.amountRaw))) {
      transfers.push({
        type: 'bsv21',
        tokenId: String(t.tokenId),
        amountRaw: String(t.amountRaw),
        address,
      });
    } else if (t.type === 'bsv' && (num(t.sats) ?? 0) > 0) {
      transfers.push({ type: 'bsv', sats: num(t.sats)!, address });
    } else return null;
  }
  // Everything goes to the claimant's one receive address, and the sheet shows one: never a second it doesn't name.
  if (transfers.some((t) => t.address !== transfers[0].address)) return null;
  const bountyNo = num(o.bountyNo);
  if (!transfers.length || !bountyNo || !str(o.claimant)) return null;
  return { ticker: str(o.ticker) ?? '', bountyNo, claimant: String(o.claimant), transfers };
}

export const ROOM_TOKEN_UNKNOWN = "Couldn't check this room's token. Try again.";
/** A room's token as its own deploy names it. */
export type RoomToken = { id: string; symbol: string; dec: number };
const tokenIdOf = (x: string) => x.toLowerCase().replace('.', '_');

/** The room's token from the token indexer's record of its deploy (getTokenDetails), or null when it isn't that token's. */
export const roomTokenFrom = (id: string, details: unknown): RoomToken | null => {
  const d = (details ?? {}) as { tokenId?: unknown; token?: { sym?: unknown; dec?: unknown } };
  const dec = Number(d.token?.dec ?? 0);
  if (typeof d.tokenId !== 'string' || tokenIdOf(d.tokenId) !== tokenIdOf(id) || !d.token) return null;
  if (!Number.isInteger(dec) || dec < 0 || dec > 18) return null;
  return { id: tokenIdOf(id), symbol: str(d.token.sym) ?? 'TOKEN', dec };
};

/** A room's ticker, however it is written. */
const tickerOf = (t: string) => t.trim().toUpperCase().replace(/^\$/, '');

/** A handle, however the server spells it: "$Dev", "@dev" and "dev" are one person. */
const name = (h: string | null) => (h ?? '').toLowerCase().replace(/^[@$]/, '');

/**
 * What each transfer of a payout is remembered as, so it is paid once (account/payOnce.ts): the bounty, the person, and
 * what is sent, never where the server happened to list it or how it spelled the name. Its amount isn't in the name
 * either (that moves with the price); two of the same kind are told apart by which is the larger.
 */
export const payoutKeys = (ticker: string, s: PayoutSpec): string[] => {
  const kind = (t: Transfer) => (t.type === 'bsv' ? 'bsv' : `bsv21:${tokenIdOf(t.tokenId)}`);
  const amount = (t: Transfer) => (t.type === 'bsv' ? BigInt(t.sats) : BigInt(t.amountRaw));
  const all = s.transfers.map((t, i) => ({ i, kind: kind(t), amount: amount(t) }));
  return all.map((t) => {
    const before = all.filter(
      (o) => o.kind === t.kind && (o.amount > t.amount || (o.amount === t.amount && o.i < t.i)),
    ).length;
    return wordsKey(seenKey(ticker, s.bountyNo), name(s.claimant), t.kind, `${before}`);
  });
};

/**
 * What the payer pressed Pay on, against what the server says to send: the same bounty and claimant, and no more than
 * the reward the list showed, in the room's own token, from `room`. Null when they match. `roomTokenId` null: the room has no token, or
 * it isn't known, so nothing in tokens is paid.
 */
export function payoutProblem(b: Bounty, s: PayoutSpec, roomTokenId: string | null, room: string): string | null {
  const wrong = (what: string) => `This payout ${what}. Nothing was sent; refresh and look again.`;
  if (!room || tickerOf(s.ticker) !== tickerOf(room)) return wrong('is not for this room');
  if (s.bountyNo !== b.bounty_no || !name(b.claimed_by) || name(s.claimant) !== name(b.claimed_by))
    return wrong('is not for the bounty and person shown');
  const sats = s.transfers.reduce((n, t) => n + (t.type === 'bsv' ? t.sats : 0), 0);
  const tokens = s.transfers.filter((t): t is Extract<Transfer, { type: 'bsv21' }> => t.type === 'bsv21');
  const raw = tokens.reduce((n, t) => n + BigInt(t.amountRaw), 0n);
  const promised = b.reward_token_raw && /^\d+$/.test(b.reward_token_raw) ? BigInt(b.reward_token_raw) : 0n;
  if (sats > (b.reward_sats ?? 0) || raw > promised) return wrong('is more than the amount shown');
  if (tokens.length && !roomTokenId) return ROOM_TOKEN_UNKNOWN;
  if (tokens.some((t) => tokenIdOf(t.tokenId) !== tokenIdOf(roomTokenId!))) return wrong("is not in this room's token");
  return null;
}

/** A payout ready to show: the room and bounty as they were when Pay was tapped, what is sent, and the token's own name. */
export type Payout = { room: string; bounty: Bounty; spec: PayoutSpec; token: RoomToken | null };

/**
 * Why this payout can't be sent: held to the room and bounty that were tapped, whatever the list says since. Null: it can.
 * `room`: the room on show now.
 */
export const payoutBlocked = (p: Payout, room: string): string | null =>
  tickerOf(p.room) !== tickerOf(room)
    ? 'This payment was made ready in another room. Nothing was sent; open it there.'
    : payoutProblem(p.bounty, p.spec, p.token?.id ?? null, p.room);

/** Get a payout ready for the bounty the person tapped. Throws, in words, when it isn't that bounty's. */
export const preparePayout = async (
  room: string,
  tapped: Bounty,
  roomTokenId: string | null,
  ask: { spec: () => Promise<unknown>; token: (id: string) => Promise<unknown> },
): Promise<Payout> => {
  const bounty = { ...tapped };
  const spec = parseSpec(await ask.spec());
  if (!spec) throw new Error('The server returned no payable transfer');
  const wrong = payoutProblem(bounty, spec, roomTokenId, room);
  if (wrong) throw new Error(wrong);
  let token: RoomToken | null = null;
  if (roomTokenId && spec.transfers.some((t) => t.type === 'bsv21')) {
    token = roomTokenFrom(roomTokenId, await ask.token(roomTokenId).catch(() => null));
    if (!token) throw new Error(ROOM_TOKEN_UNKNOWN);
  }
  return { room, bounty, spec, token };
};

/** What one transfer sends. A token's name and decimals are the room token's own, never what the payout says of them. */
export const transferLabel = (t: Transfer, token: RoomToken | null) => {
  if (t.type === 'bsv') return `${t.sats.toLocaleString('en-US')} sats`;
  if (!token || tokenIdOf(token.id) !== tokenIdOf(t.tokenId)) throw new Error(ROOM_TOKEN_UNKNOWN);
  return `${formatRaw(t.amountRaw, token.dec)} $${token.symbol}`;
};

// ── Notifications: my bounties that became merged / paid since I last looked ──

export type Seen = Record<string, string>; // `${ticker}#${no}` → last status seen

export const seenKey = (ticker: string, no: number) => `${ticker.toUpperCase()}#${no}`;

export function unseenForMe(ticker: string, bs: Bounty[], me: string, seen: Seen): Bounty[] {
  return bs.filter(
    (b) =>
      b.claimed_by === me &&
      (b.status === 'merged' || b.status === 'paid') &&
      seen[seenKey(ticker, b.bounty_no)] !== b.status,
  );
}

export function markSeen(ticker: string, bs: Bounty[], seen: Seen): Seen {
  const next = { ...seen };
  for (const b of bs) next[seenKey(ticker, b.bounty_no)] = b.status;
  return next;
}

const SEEN_KEY = 'bwallet.bchat.bountySeen';
export const loadSeen = (): Seen => {
  try {
    return (JSON.parse(localStorage.getItem(SEEN_KEY) || '{}') as Seen) || {};
  } catch {
    return {};
  }
};
export const saveSeen = (s: Seen) => {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
};
