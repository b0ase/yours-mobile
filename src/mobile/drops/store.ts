/**
 * Per-account drops state (contract §5, §6), in localStorage under `bwx.drops.<identityAddress>`. Pure helpers plus a
 * small load/save pair; nothing here signs or sends.
 *
 * - grants: the standing "pay pickups from this drop without asking" allowance, one per drop. Count-based and tied to
 *   one token and one per-pickup amount, so it is its own small store rather than a sats envelope (envelopes.ts).
 * - paid: voucherId → txid for every voucher this wallet has paid, so a voucher is never paid twice even when the
 *   game hasn't recorded the payment yet.
 * - reports: paid reports the game hasn't confirmed yet; retried on every run until it answers 200 (contract §5).
 * - uncertain: batches whose send threw (it may have been broadcast). Their vouchers are held until the user looks.
 * - blocked: picker keys the user blocked on a sheet; their pickups are never paid or shown again.
 */
import type { Batch, Drop } from './voucher';
import { isNotSentProof, type NotSentProof } from '../../services/notSent';

export type DropGrant = {
  dropId: string;
  name: string;
  tokenId: string;
  sym: string;
  dec: number;
  perPickupRaw: string;
  remainingCount: number;
  expiresAt: number;
  grantedAt: number;
};
export type PendingReport = { txid: string; voucherIds: string[]; tries: number; lastTry: number };
export type Uncertain = {
  at: number;
  dropId: string;
  name: string;
  voucherIds: string[];
  error: string;
  paying?: true;
};

export type DropsState = {
  v: 1;
  grants: DropGrant[];
  paid: Record<string, string>;
  reports: PendingReport[];
  uncertain: Uncertain[];
  blocked: string[];
};

export const emptyState = (): DropsState => ({ v: 1, grants: [], paid: {}, reports: [], uncertain: [], blocked: [] });

const key = (account: string) => `bwx.drops.${account}`;
/** Paid entries older than this many are dropped from the front (vouchers expire after 7 days anyway). */
const MAX_PAID = 2000;

export const loadDrops = (account: string): DropsState => {
  try {
    const raw = localStorage.getItem(key(account));
    const s = raw ? (JSON.parse(raw) as Partial<DropsState>) : null;
    if (!s || s.v !== 1) return emptyState();
    return {
      v: 1,
      grants: Array.isArray(s.grants) ? s.grants : [],
      paid: s.paid && typeof s.paid === 'object' ? s.paid : {},
      reports: Array.isArray(s.reports) ? s.reports : [],
      uncertain: Array.isArray(s.uncertain) ? s.uncertain : [],
      blocked: Array.isArray(s.blocked) ? s.blocked : [],
    };
  } catch {
    return emptyState();
  }
};

export const saveDrops = (account: string, s: DropsState) => {
  const ids = Object.keys(s.paid);
  const paid = ids.length > MAX_PAID ? Object.fromEntries(ids.slice(-MAX_PAID).map((k) => [k, s.paid[k]])) : s.paid;
  try {
    localStorage.setItem(key(account), JSON.stringify({ ...s, paid }));
  } catch {
    /* storage full or blocked: the game's own paid record still stops a second payment */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('bwx-drops-changed'));
};

/** Read-modify-write the account's state. */
export const updateDrops = (account: string, fn: (s: DropsState) => DropsState) => {
  const next = fn(loadDrops(account));
  saveDrops(account, next);
  return next;
};

/** A live grant for this drop, or null (expired or used up). */
export const liveGrant = (s: DropsState, dropId: string, now: number) =>
  s.grants.find((g) => g.dropId === dropId && g.remainingCount > 0 && g.expiresAt > now) ?? null;

/**
 * Whether a grant covers a whole batch with no sheet (contract §6): same drop, same token, same per-pickup amount on
 * the drop and every voucher, enough count left, not expired. Anything else shows the sheet.
 */
export const grantFits = (grant: DropGrant | null, batch: Batch, now: number) =>
  !!grant &&
  grant.dropId === batch.drop.dropId &&
  grant.expiresAt > now &&
  grant.tokenId === batch.drop.tokenId &&
  grant.perPickupRaw === batch.drop.perPickupRaw &&
  batch.vouchers.length > 0 &&
  batch.vouchers.length <= grant.remainingCount &&
  batch.vouchers.every((v) => v.tokenId === grant.tokenId && v.amountRaw === grant.perPickupRaw);

/**
 * The grant ticked on a first sheet: up to the drop's cap, less what is already paid and what this sheet pays.
 * null when nothing would be left.
 */
export const makeGrant = (drop: Drop, payingNow: number, now: number): DropGrant | null => {
  const remainingCount = drop.cap - drop.paidCount - payingNow;
  if (remainingCount <= 0 || drop.expiresAt <= now) return null;
  return {
    dropId: drop.dropId,
    name: drop.name,
    tokenId: drop.tokenId,
    sym: drop.sym,
    dec: drop.dec,
    perPickupRaw: drop.perPickupRaw,
    remainingCount,
    expiresAt: drop.expiresAt,
    grantedAt: now,
  };
};

export const setGrant = (s: DropsState, g: DropGrant): DropsState => ({
  ...s,
  grants: [...s.grants.filter((x) => x.dropId !== g.dropId), g],
});

/** Count a batch against the grant before it is paid. A grant at zero stays until the payment settles. */
export const holdGrant = (s: DropsState, g: DropGrant, count: number): DropsState => ({
  ...s,
  grants: s.grants.map((x) => (sameGrant(x, g) ? { ...x, remainingCount: x.remainingCount - count } : x)),
});

/** Give a held batch back, with the proof it never went out: only to the grant it was held on, if that still stands. */
export const giveBackGrant = (s: DropsState, g: DropGrant, count: number, proof: NotSentProof | null): DropsState =>
  isNotSentProof(proof) ? holdGrant(s, g, -count) : s;

const sameGrant = (a: DropGrant, b: DropGrant) => a.dropId === b.dropId && a.grantedAt === b.grantedAt;

/** Kept on a batch from before it is paid until its result is in, so a crash in between leaves it held. */
export const PAYING_NOTE = 'This payment was started and has not finished.';

/** Hold a batch's vouchers as being paid: no other run or sheet can pay them. */
export const startPaying = (s: DropsState, b: Batch, at: number): DropsState => ({
  ...s,
  uncertain: [
    ...s.uncertain,
    {
      at,
      dropId: b.drop.dropId,
      name: b.drop.name,
      voucherIds: b.vouchers.map((v) => v.voucherId),
      error: PAYING_NOTE,
      paying: true,
    },
  ],
});
export const donePaying = (s: DropsState, b: Batch, at: number): DropsState => ({
  ...s,
  uncertain: s.uncertain.filter(
    (u) =>
      !(u.paying && u.at === at && u.dropId === b.drop.dropId && u.voucherIds.includes(b.vouchers[0]?.voucherId ?? '')),
  ),
});

/** The batch without pickups already paid or held, and without pickers blocked, as stored now. null: none left. */
export const stillPayable = (s: DropsState, b: Batch): Batch | null => {
  const held = heldVoucherIds(s);
  const vouchers = b.vouchers.filter((v) => !held.has(v.voucherId) && !s.blocked.includes(v.pickerKey));
  return vouchers.length ? { drop: b.drop, vouchers } : null;
};

/**
 * May a standing grant pay this batch without asking? Check and hold in one step on the state as stored now (run inside
 * updateDrops): the grant seen when the run began still stands, and still fits what is left of the batch. Then the
 * grant is counted down and the vouchers are held. `grant` null: not held, ask with `batch` (null: nothing left).
 */
export const claimBatch = (
  s: DropsState,
  b: Batch,
  seen: DropGrant | null,
  now: number,
): { state: DropsState; batch: Batch | null; grant: DropGrant | null } => {
  const batch = stillPayable(s, b);
  const grant = liveGrant(s, b.drop.dropId, now);
  if (!batch || !seen || !grant || !sameGrant(grant, seen) || !grantFits(grant, batch, now))
    return { state: s, batch, grant: null };
  return { state: holdGrant(startPaying(s, batch, now), grant, batch.vouchers.length), batch, grant };
};

export const revokeGrant = (s: DropsState, dropId: string): DropsState => ({
  ...s,
  grants: s.grants.filter((g) => g.dropId !== dropId),
});

/** Drop expired grants (contract §6: it ends at expiry). */
export const pruneGrants = (s: DropsState, now: number): DropsState => ({
  ...s,
  grants: s.grants.filter((g) => g.expiresAt > now && g.remainingCount > 0),
});

/** Record a paid batch: mark its vouchers paid and queue the report. */
export const recordPaid = (s: DropsState, txid: string, voucherIds: string[]): DropsState => ({
  ...s,
  paid: { ...s.paid, ...Object.fromEntries(voucherIds.map((id) => [id, txid])) },
  reports: [...s.reports.filter((r) => r.txid !== txid), { txid, voucherIds, tries: 0, lastTry: 0 }],
});

/** Vouchers held back from payment: already paid by this wallet, or in a batch whose send may have gone out. */
export const heldVoucherIds = (s: DropsState) =>
  new Set([...Object.keys(s.paid), ...s.uncertain.flatMap((u) => u.voucherIds)]);

/** The user checked History: release a held batch so its pickups can be paid again. */
export const dismissUncertain = (s: DropsState, dropId: string, at: number): DropsState => ({
  ...s,
  uncertain: s.uncertain.filter((u) => !(u.dropId === dropId && u.at === at)),
});

export const block = (s: DropsState, pickerKey: string): DropsState =>
  s.blocked.includes(pickerKey) ? s : { ...s, blocked: [...s.blocked, pickerKey] };
export const unblock = (s: DropsState, pickerKey: string): DropsState => ({
  ...s,
  blocked: s.blocked.filter((k) => k !== pickerKey),
});
