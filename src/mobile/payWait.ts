/**
 * No payment sheet waits for ever (RB, 6 Dec 2026, web 5.2.67: "I sent the money to index my token. It is still
 * 'sending'. That needs to be as near to 'instant' as we can get it and certainly not 'forever'").
 *
 * A pay sheet waits PAY_WAIT_MS for the wallet's createAction. Past that it never claims failure, since the payment may
 * still go out: it looks in the wallet for this attempt (its own label) and on the chain for its txid, and answers
 *  - 'sent': it is out (or the wallet holds it as going out);
 *  - 'none': nothing was sent (the wallet refused it, or it never built anything and can't now);
 *  - 'pending': "Still sending: we'll tell you when it lands." The answer comes later (onSettled), and until then
 *    the same thing can't be paid for again: the attempt is kept in this device's storage, so a reload keeps the
 *    block, and resolvePending settles it from the wallet and the chain.
 */
import { withTimeout } from './withTimeout';

/** How long a pay sheet waits for the wallet before it says "Still sending" (RB: "e.g. 20 s"). */
export const PAY_WAIT_MS = 20_000;
/**
 * An attempt with no answer, nothing in the wallet and nothing on the chain after this long never built a transaction:
 * the wallet refuses or builds within about 20 s (services/localFirst.ts paymentHold), and once built the attempt is in
 * the wallet's list. Long enough for a slow broadcast; short enough to pay again the same day.
 */
export const PENDING_GIVE_UP_MS = 5 * 60_000;
const LOOK_MS = 8_000;

export const STILL_SENDING_CODE = 'BWX_STILL_SENDING';
export const STILL_SENDING_TEXT = "Still sending: we'll tell you when it lands.";

/** The wallet hasn't answered yet; the payment may still go out. Never "failed", never paid again meanwhile. */
export class StillSendingError extends Error {
  readonly code = STILL_SENDING_CODE;
  constructor(message = STILL_SENDING_TEXT) {
    super(message);
    this.name = STILL_SENDING_CODE;
  }
}
export const isStillSending = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === STILL_SENDING_CODE || e instanceof StillSendingError;

/** One unresolved attempt: its own wallet label (so the wallet's list finds exactly it), what it pays, when. */
export type PendingPay = {
  label: string;
  sats: number;
  at: number;
  txid?: string;
  /** The address it pays (the chain check after a reload looks there for exactly `sats`). */
  to?: string;
  /** The receiver had not listed it before this payment: its listing now is this payment's mark. */
  activates?: boolean;
};

const KEY = (key: string) => `bwallet.payPending.${key}`;
export const SETTLED_EVENT = 'bwallet-pay-settled';
export type Settled = { key: string; outcome: 'sent' | 'none'; txid?: string; error?: string };

export const getPending = (key: string): PendingPay | null => {
  try {
    const v = localStorage.getItem(KEY(key));
    const p = v ? (JSON.parse(v) as PendingPay) : null;
    return p && typeof p.label === 'string' && typeof p.at === 'number' ? p : null;
  } catch {
    return null;
  }
};
export const setPending = (key: string, p: PendingPay) => {
  try {
    localStorage.setItem(KEY(key), JSON.stringify(p));
  } catch {
    /* storage unavailable: the in-memory block below still holds for this page */
  }
};
export const clearPending = (key: string) => {
  try {
    localStorage.removeItem(KEY(key));
  } catch {
    /* storage unavailable */
  }
};

/** Attempts this page is still waiting on (their createAction has not answered). */
const inFlight = new Set<string>();
export const inFlightNow = (key: string) => inFlight.has(key);

/** A wallet label naming just this attempt (BRC-100 labels: lowercase, short). */
export const attemptLabel = (rand: () => number = Math.random) =>
  `bwx-pay-${Date.now().toString(36)}-${Math.floor(rand() * 2 ** 32).toString(36)}`;

/** Wallet states that mean the payment was handed to the network (or is being): it is out, never pay again. */
const OUT = new Set(['sending', 'unproven', 'completed']);
/** Signed and queued for the wallet's own sender: it may still go out, however long it takes. */
const QUEUED = new Set(['unprocessed']);
/** Built, never handed over: the start-up heal aborts these (tokens/indexFundHeal.ts), so they can't go out once old. */
const BUILT = new Set(['unsigned', 'nosend', 'nonfinal']);

type ListActions = (args: { labels: string[]; limit?: number }) => Promise<{
  actions: { txid?: string; status?: string }[];
}>;

export type ChainCheck = (txid: string) => Promise<boolean | null>;

/** WhatsOnChain's word on a txid: true known (mempool or mined), false unknown, null no answer. */
export const txOnChain =
  (fetchFn: typeof fetch = (...a) => fetch(...a), ms = LOOK_MS): ChainCheck =>
  async (txid) => {
    if (!/^[0-9a-f]{64}$/i.test(txid)) return null;
    try {
      const r = await withTimeout(
        fetchFn(`https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`, { credentials: 'omit' }),
        ms,
        'WhatsOnChain',
      );
      if (r.status === 404) return false;
      return r.ok ? true : null;
    } catch {
      return null;
    }
  };

/**
 * The payment's own mark on the world, looked at without the wallet: a txid that pays the address, or true when the
 * receiver says it is paid (1Sat lists the token as active) without naming the transaction. Null: not seen.
 */
export type LandedCheck = () => Promise<string | true | null>;

const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
/** How far back a mined payment may be and still count as this attempt's (block times are rough). */
const MINED_SLACK_MS = 15 * 60_000;

/**
 * A transaction paying exactly `sats` to `to`, unconfirmed or mined since `since` (WhatsOnChain address history, then
 * each candidate's outputs): its txid, else null. RB, 6 Dec 2026: his indexing payment dba9333f… went out and was
 * mined while the sheet still said "Sending"; this finds it whatever the wallet answers.
 */
export const paidOnChain =
  (fetchFn: typeof fetch = (...a) => fetch(...a), ms = LOOK_MS) =>
  async (to: string, sats: number, since: number): Promise<string | null> => {
    const get = async (path: string): Promise<unknown> => {
      const r = await withTimeout(fetchFn(`${WOC}${path}`, { credentials: 'omit' }), ms, 'WhatsOnChain');
      return r.ok ? r.json() : null;
    };
    const hashes = (j: unknown): { tx_hash?: string; height?: number }[] => {
      const list = Array.isArray(j) ? j : (j as { result?: unknown } | null)?.result;
      return Array.isArray(list) ? (list as { tx_hash?: string; height?: number }[]) : [];
    };
    try {
      const [unconf, conf] = await Promise.all([
        get(`/address/${to}/unconfirmed/history`).catch(() => null),
        get(`/address/${to}/confirmed/history`).catch(() => null),
      ]);
      const mined = hashes(conf).sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
      const candidates = [...hashes(unconf), ...mined]
        .map((h) => h.tx_hash)
        .filter((t): t is string => typeof t === 'string' && /^[0-9a-f]{64}$/i.test(t))
        .slice(0, 6);
      for (const txid of candidates) {
        const tx = (await get(`/tx/hash/${txid}`).catch(() => null)) as {
          blocktime?: number;
          vout?: { value?: number; scriptPubKey?: { addresses?: string[] } }[];
        } | null;
        if (!tx?.vout) continue;
        if (tx.blocktime && tx.blocktime * 1000 < since - MINED_SLACK_MS) continue;
        const pays = tx.vout.some(
          (v) => Math.round((v.value ?? 0) * 1e8) === sats && (v.scriptPubKey?.addresses ?? []).includes(to),
        );
        if (pays) return txid;
      }
      return null;
    } catch {
      return null;
    }
  };

/**
 * Did a payment of exactly `sats` reach `to` since `since`? Unlike paidOnChain, "couldn't look" is its own answer:
 * 'none' only when the whole history was read. For amounts nobody else pays (bAd orders).
 */
export type Look = { txid: string } | 'none' | 'unknown';
export const lookForPayment =
  (fetchFn: typeof fetch = (...a) => fetch(...a), ms = LOOK_MS) =>
  async (to: string, sats: number, since: number): Promise<Look> => {
    const get = async <T>(path: string): Promise<T> => {
      const r = await withTimeout(fetchFn(`${WOC}${path}`, { credentials: 'omit' }), ms, 'WhatsOnChain');
      if (!r.ok) throw new Error(`WhatsOnChain ${r.status}`);
      return (await r.json()) as T;
    };
    type History = { result?: { tx_hash: string; height?: number }[]; nextPageToken?: string };
    type Tx = { blocktime?: number; vout?: { value?: number; scriptPubKey?: { addresses?: string[] } }[] };
    try {
      const fresh = await get<History>(`/address/${to}/unconfirmed/history`);
      const mined = await get<History>(`/address/${to}/confirmed/history?limit=1000`);
      if (!Array.isArray(fresh.result) || !Array.isArray(mined.result) || mined.nextPageToken) return 'unknown';
      const ids = [...fresh.result, ...mined.result.sort((a, b) => (b.height ?? 0) - (a.height ?? 0))];
      for (const [i, { tx_hash: txid }] of ids.entries()) {
        if (i >= 40) return 'unknown';
        const tx = await get<Tx>(`/tx/hash/${txid}`);
        if (!tx.vout) return 'unknown';
        if (tx.blocktime && tx.blocktime * 1000 < since - LOOK_BACK_MS) return 'none';
        if (tx.vout.some((v) => Math.round((v.value ?? 0) * 1e8) === sats && v.scriptPubKey?.addresses?.includes(to)))
          return { txid };
      }
      return 'none';
    } catch {
      return 'unknown';
    }
  };
/** Blocks are listed by height and their times are rough, so look a little further back before saying "none". */
const LOOK_BACK_MS = 2 * 3_600_000;

export type Resolution = { state: 'sent'; txid: string } | { state: 'pending' } | { state: 'none' } | { state: 'free' };

/**
 * Where an unresolved attempt stands, from the wallet (its own label) and the chain (its txid). Settles the stored
 * record: 'sent' and 'none' clear it ('sent' is the caller's to record as paid). Never throws.
 */
export async function resolvePending(
  key: string,
  wallet: { listActions: ListActions },
  o: { onChain?: ChainCheck; landed?: LandedCheck; now?: number; giveUpMs?: number } = {},
): Promise<Resolution> {
  const p = getPending(key);
  if (!p) return { state: 'free' };
  /** Seen without the wallet (the chain, or the receiver's word): sent, whatever the wallet says. */
  const seen = async (): Promise<Resolution | null> => {
    const l = o.landed ? await o.landed().catch(() => null) : null;
    if (!l) return null;
    inFlight.delete(key);
    clearPending(key);
    return { state: 'sent', txid: l === true ? '' : l };
  };
  if (inFlight.has(key)) return (await seen()) ?? { state: 'pending' };
  const now = o.now ?? Date.now();
  const old = now - p.at > (o.giveUpMs ?? PENDING_GIVE_UP_MS);
  const listed = await withTimeout(wallet.listActions({ labels: [p.label], limit: 5 }), LOOK_MS, 'listActions')
    .then((r) => r.actions)
    .catch(() => null);
  // The wallet didn't answer: only the chain can tell. Otherwise keep the block.
  if (!listed) return (await seen()) ?? { state: 'pending' };
  const a = listed.find((x) => x.status && OUT.has(x.status) && x.txid) ?? listed.find((x) => x.txid) ?? listed[0];
  const txid = a?.txid ?? p.txid;
  if (a?.status && OUT.has(a.status) && txid) {
    clearPending(key);
    return { state: 'sent', txid };
  }
  if (txid) {
    const known = await (o.onChain ?? txOnChain())(txid);
    if (known) {
      clearPending(key);
      return { state: 'sent', txid };
    }
  }
  const landed = await seen();
  if (landed) return landed;
  // Signed and queued: the wallet's sender settles it. Built and not handed over: it may still go until it is old.
  if (a?.status && QUEUED.has(a.status)) return { state: 'pending' };
  if (a?.status && BUILT.has(a.status) && !old) return { state: 'pending' };
  // Nothing in the wallet (or only a failed or abandoned build), nothing on the chain, and long enough that nothing
  // can still be building: nothing was sent.
  if (old) {
    clearPending(key);
    return { state: 'none' };
  }
  return { state: 'pending' };
}

/** Late answers go out here (one page, one realm: every sheet listening for its key hears it). */
const bus = new EventTarget();
const settle = (s: Settled) => void bus.dispatchEvent(new CustomEvent<Settled>(SETTLED_EVENT, { detail: s }));

/** Listen for late answers ("we'll tell you when it lands"). Returns the unsubscribe. */
export const onSettled = (f: (s: Settled) => void): (() => void) => {
  const h = (e: Event) => f((e as CustomEvent<Settled>).detail);
  bus.addEventListener(SETTLED_EVENT, h);
  return () => bus.removeEventListener(SETTLED_EVENT, h);
};

/**
 * Run one payment with the sheet's time limit. `start` is the createAction, given the attempt's label to add to its
 * labels. Answers in time: its result (or its error; the pending record is cleared unless `stillOut` finds it out).
 * Not in time: `quickLook` (the wallet's own list) may find it out at once; otherwise StillSendingError, with the late
 * answer delivered through onSettled and the record settled. Refuses at once while an earlier attempt for `key` is
 * unresolved.
 */
export async function payWithin<T extends { txid?: string }>(o: {
  key: string;
  sats: number;
  start: (label: string) => Promise<T>;
  /** After an error: is the payment out anyway (a broadcast with no verdict)? Its txid, else null. */
  stillOut?: (e: unknown) => Promise<string | null>;
  /** Called with the txid once it is known to be out (now or later). */
  onSent?: (txid: string) => void;
  wallet: { listActions: ListActions };
  waitMs?: number;
  onChain?: ChainCheck;
  /** The payment seen without the wallet (paidOnChain to its address, or the receiver's word). */
  landed?: LandedCheck;
  /** The address it pays, kept with the attempt for the check after a reload. */
  to?: string;
  /** The receiver had not listed it before (kept with the attempt: see PendingPay). */
  activates?: boolean;
  label?: string;
}): Promise<{ result: T } | { txid: string; late: true }> {
  // This page is still waiting on one: never a second payment beside it.
  if (inFlight.has(o.key)) throw new StillSendingError();
  if (getPending(o.key)) {
    const r = await resolvePending(o.key, o.wallet, { onChain: o.onChain, landed: o.landed });
    if (r.state === 'sent') {
      o.onSent?.(r.txid);
      return { txid: r.txid, late: true };
    }
    if (r.state === 'pending') throw new StillSendingError();
  }
  const label = o.label ?? attemptLabel();
  setPending(o.key, {
    label,
    sats: o.sats,
    at: Date.now(),
    ...(o.to ? { to: o.to } : {}),
    ...(o.activates ? { activates: true } : {}),
  });
  inFlight.add(o.key);
  const run = o.start(label).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  /** The answer, whenever it comes: settles the record. */
  const finish = async (r: Awaited<typeof run>): Promise<Settled> => {
    inFlight.delete(o.key);
    if (r.ok) {
      clearPending(o.key);
      if (r.result.txid) {
        o.onSent?.(r.result.txid);
        return { key: o.key, outcome: 'sent', txid: r.result.txid };
      }
      return { key: o.key, outcome: 'none', error: 'The wallet answered without a transaction. Nothing was sent.' };
    }
    const said = r.error instanceof Error ? r.error.message : String(r.error);
    // An error after the broadcast can hide a payment that went out: the wallet's list, then the chain. A refusal that
    // says "Nothing was sent" built nothing: no look.
    const nothing = /Nothing was (sent|paid)/i.test(said);
    let out = o.stillOut ? await o.stillOut(r.error).catch(() => null) : null;
    if (!out && !nothing && o.landed) {
      const l = await o.landed().catch(() => null);
      if (l) out = l === true ? '' : l;
    }
    clearPending(o.key);
    if (out !== null) {
      o.onSent?.(out);
      return { key: o.key, outcome: 'sent', txid: out };
    }
    return { key: o.key, outcome: 'none', error: said };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    run,
    new Promise<null>((res) => {
      timer = setTimeout(() => res(null), o.waitMs ?? PAY_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (first) {
    const s = await finish(first);
    if (first.ok) return { result: first.result };
    if (s.outcome === 'sent') return { txid: s.txid ?? '', late: true };
    throw first.error;
  }
  // No answer in time. The late answer settles the record and tells the sheet (onSettled).
  let told = false; // already answered "Sent" below: the late answer only refines the record, no second notice
  void run.then(finish).then((s) => (told && s.outcome === 'sent' ? undefined : settle(s)));
  // It may be out already (the answer lost on the way back): the wallet's own list says so.
  const look = await withTimeout(o.wallet.listActions({ labels: [label], limit: 5 }), LOOK_MS, 'listActions')
    .then((r) => r.actions.find((a) => a.status && OUT.has(a.status) && a.txid)?.txid ?? null)
    .catch(() => null);
  // Or it went out and the answer stalled after the broadcast (RB's dba9333f…): the chain, or the receiver, says so.
  const landed = look ?? (o.landed ? await o.landed().catch(() => null) : null);
  if (landed) {
    const txid = landed === true ? '' : landed;
    // Landed: settled, whatever the stalled call does later (its answer only refines the record's txid).
    told = true;
    inFlight.delete(o.key);
    clearPending(o.key);
    o.onSent?.(txid);
    return { txid, late: true };
  }
  throw new StillSendingError();
}
