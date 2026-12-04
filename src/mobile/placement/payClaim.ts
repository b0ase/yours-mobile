// The investor's Pay step: quote → pay → claim, and never pay the same offer twice from this device.
// Pure of React so every path is unit-tested (payClaim.test.ts). No network or keys of its own.
import type { OneSatContext } from '@1sat/actions';
import { payTreasury, shareLockKey } from './actions';
import type { BsharesApi } from './api';
import type { ExcessChoice } from './minute';
import type { Company, PlacementOffer } from './placement';

export type ClaimStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** bit-sign claim codes worth retrying with the same payment (bshares-invest-rules InvestErrorCode). */
export const RETRYABLE_CLAIM = new Set([
  'not_seen',
  'not_confirmed',
  'rate_limited',
  'internal',
  'excess_choice',
  'unauthenticated',
]);

export const paidButUnclaimed = (txid: string, reason: string) =>
  `Your payment was sent but could not be matched to this offer (${reason}). Don't pay again: ask the company's directors to refund transaction ${txid}.`;

const UNREADABLE =
  "This device has a payment record for this offer that can't be read. Don't pay again: check your history and ask the company's directors.";
const NO_STORAGE = "This device can't save a payment record, so nothing was paid. Free some space and try again.";

type Pending = { quote_id: string; txid: string };

/** Offers being paid right now: a second card (the page re-opened mid-payment) must not pay again. */
const inFlight = new Set<string>();
/** Records the storage refused to take after the money had gone; good until the app closes. */
const unsaved = new Map<string, string>();

function read<T extends { txid: string }>(store: ClaimStore, key: string, field: keyof T): T | null {
  const raw = unsaved.get(key) ?? store.getItem(key);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as T;
    if (typeof v?.txid === 'string' && v.txid && typeof v[field] === 'string') return v;
  } catch {
    /* falls through */
  }
  // A record we can't read may stand for money already sent.
  throw new Error(UNREADABLE);
}

function save(store: ClaimStore, key: string, value: object): boolean {
  const raw = JSON.stringify(value);
  try {
    store.setItem(key, raw);
    unsaved.delete(key);
    return true;
  } catch {
    unsaved.set(key, raw);
    return false;
  }
}

function drop(store: ClaimStore, key: string) {
  unsaved.delete(key);
  try {
    store.removeItem(key);
  } catch {
    /* a stale record only blocks or re-claims; it never pays */
  }
}

/** Throws before any money moves if a payment record couldn't be kept. */
function assertWritable(store: ClaimStore) {
  const probe = 'bshares-claim-probe';
  try {
    store.setItem(probe, '1');
    store.removeItem(probe);
  } catch {
    throw new Error(NO_STORAGE);
  }
}

export async function payAndClaim(d: {
  ctx: OneSatContext;
  api: Pick<BsharesApi, 'quote' | 'claim' | 'me'>;
  company: Company;
  offer: PlacementOffer;
  excessChoice: ExcessChoice;
  store: ClaimStore;
}): Promise<void> {
  const { ctx, api, company, offer, excessChoice, store } = d;
  if (inFlight.has(offer.id)) throw new Error('This payment is already in progress');
  inFlight.add(offer.id);
  try {
    // A paid-but-unconfirmed claim is kept so a retry re-claims instead of paying twice.
    const key = `bshares-claim:${offer.id}`;
    const failedKey = `bshares-claim-failed:${offer.id}`;
    // A payment the server refused for good: never pay a second time from here.
    const failed = read<{ txid: string; reason: string }>(store, failedKey, 'reason');
    if (failed) throw new Error(paidButUnclaimed(failed.txid, failed.reason));
    let pending = read<Pending>(store, key, 'quote_id');
    if (!pending) {
      assertWritable(store);
      const q = await api.quote(offer.id, await shareLockKey(ctx, offer.id));
      const txid = await payTreasury(ctx, company, offer, q);
      pending = { quote_id: q.quote_id, txid };
      save(store, key, pending);
    }
    try {
      await api.claim(offer.id, { ...pending, excessChoice });
    } catch (e) {
      const code = (e as { data?: { code?: string } | null }).data?.code;
      // Retryable (or no answer at all): keep the claim so the next tap re-claims the same payment.
      if (!code || RETRYABLE_CLAIM.has(code)) throw e;
      // An earlier claim may have landed with its answer lost: then the register already shows this payment.
      const me = await api.me().catch(() => null);
      const now = me?.offers.find((o) => o.id === offer.id);
      if (now?.paymentTxid === pending.txid && now.status !== 'accepted') {
        drop(store, key);
        return;
      }
      // Refused for good: stop replaying a dead claim, and keep the txid so the user can ask for a refund.
      const reason = e instanceof Error ? e.message : code;
      if (save(store, failedKey, { txid: pending.txid, reason })) drop(store, key);
      throw new Error(paidButUnclaimed(pending.txid, reason));
    }
    drop(store, key);
  } finally {
    inFlight.delete(offer.id);
  }
}
