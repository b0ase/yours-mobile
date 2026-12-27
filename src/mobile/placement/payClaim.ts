// The investor's Pay step: quote → build → intent → send → claim, and never pay the same offer twice from this device.
// Pure of React so every path is unit-tested (payClaim.test.ts). No network or keys of its own.
//
// THE INTENT (CTO, 4 Dec 2026). The payment is built noSend first: the wallet keeps the signed transaction (and holds
// its inputs) as its own action. Before anything is broadcast an intent record is saved here, keyed by the offer: txid,
// quote id, amount, payee script, quote expiry. No raw transaction is stored here; the wallet has it. A retry with an
// intent never builds a new payment while the old one could still land:
//   - known (the wallet holds it as sent, or the chain has it): claim with that txid, pay nothing;
//   - still held unsent ('nosend'): send the SAME transaction again (idempotent: its inputs spend once);
//   - provably dead (the wallet failed or dropped it AND every chain lookup says missing over ~30 s): the intent is
//     cleared and the user is told nothing was paid; their next tap makes a new payment;
//   - anything unclear: stop, pay nothing, ask them to try again shortly.
import type { OneSatContext } from '@1sat/actions';
import { buildTreasuryPayment, sendTreasuryPayment, shareLockKey } from './actions';
import { actionStatusOf } from '../themeOrder/api';
import { chainVerdict, type Sighting } from '../../services/unsentGuard';
import type { BsharesApi } from './api';
import type { ExcessChoice } from './minute';
import { pounds, type Company, type PlacementOffer } from './placement';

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
/** Saved before broadcast. Secret-free: the signed transaction itself stays in the wallet. */
export type PayIntent = Pending & { sats: number; payee: string; expires_at: string };

/** Wallet statuses that mean the transaction has gone to the network (or is going). */
const OUT = new Set(['unproven', 'completed', 'sending']);

export const DEAD_PAYMENT =
  'Your earlier payment never reached the network, so nothing was paid and its coins are free again. Tap Pay to make a new payment.';
export const UNCLEAR_PAYMENT =
  "We can't confirm your earlier payment yet. Nothing new was paid. Try again in a minute; don't pay from another device.";
export const SEND_REFUSED =
  'The network did not accept the payment yet. Nothing new was paid. Tap Pay to try sending it again.';

export type PayDeps = {
  /** The wallet's status for a txid ('nosend', 'unproven', 'failed'…; undefined: no such action). */
  actionStatus?: (txid: string) => Promise<string | undefined>;
  /** The chain's verdict over ~30 s of retries (unsentGuard.chainVerdict). */
  chain?: (txid: string) => Promise<Sighting>;
};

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

const treasuryKey = (c: Company) => `bshares-treasury:${c.id ?? c.ticker.toLowerCase()}`;
export const TREASURY_CHANGED =
  "The company's treasury is not the one you last paid. Nothing was paid. Check the new keys with a director first, then tick the box and pay again.";
/** Has the company's treasury changed since this device last paid it? Nothing kept: first time. */
export const treasuryChanged = (store: ClaimStore, c: Company): boolean => {
  try {
    const was = store.getItem(treasuryKey(c));
    return !!was && !!c.treasury && was !== c.treasury.lockingScriptHex.toLowerCase();
  } catch {
    return false;
  }
};
/** Has this device paid this company's treasury, as it is now, before? */
const treasuryKnown = (store: ClaimStore, c: Company): boolean => {
  try {
    return !!c.treasury && store.getItem(treasuryKey(c)) === c.treasury.lockingScriptHex.toLowerCase();
  } catch {
    return false;
  }
};

/** How far the offer's BSV price may be below the market before the person must agree to it. */
export const RATE_TOLERANCE = 0.1;

/**
 * What only the person can check before they pay, in plain words; empty when there is nothing. The treasury and the
 * offer's BSV price both come from the company's server. `marketPence`: £ per BSV in pence from the wallet's own price
 * sources, null when it couldn't be had.
 */
export function payChecks(
  store: ClaimStore,
  company: Company,
  offer: Pick<PlacementOffer, 'gbpPerBsvPence'>,
  marketPence: number | null,
): string[] {
  const lines: string[] = [];
  if (treasuryChanged(store, company)) lines.push('These keys are not the ones you paid last time.');
  else if (!treasuryKnown(store, company))
    lines.push('You haven’t paid this company from this device before, and we can’t check these keys for you.');
  if (lines.length) lines.push('Ask a director, by phone or in person, to read you the keys. They must match.');
  const offered = pounds(offer.gbpPerBsvPence);
  if (!marketPence)
    lines.push(`We couldn’t get today’s BSV price. This offer counts 1 BSV as ${offered}: check that’s about right.`);
  else if (offer.gbpPerBsvPence < marketPence * (1 - RATE_TOLERANCE))
    lines.push(
      `This offer counts 1 BSV as ${offered}, but it is worth about ${pounds(Math.round(marketPence))} today. You would pay about ${Math.round((marketPence / offer.gbpPerBsvPence - 1) * 100)}% too much.`,
    );
  return lines;
}
/** What a tick stands for: these lines, for this treasury. Anything else shown later needs a new tick. */
export const payChecksKey = (company: Company, lines: string[]): string =>
  [company.treasury?.lockingScriptHex.toLowerCase() ?? '', ...lines].join('\n');
export const PAY_NOT_CHECKED = 'Nothing was paid. Read “Check first”, tick the box, then pay again.';

const investorKeyOf = (offerId: string) => `bshares-investor-key:${offerId}`;
/** The investor's share key the director was shown when approving; issuing later must use the same one. */
export function rememberInvestorKey(store: ClaimStore, offer: Pick<PlacementOffer, 'id' | 'investorPubKey'>) {
  try {
    if (offer.investorPubKey) store.setItem(investorKeyOf(offer.id), offer.investorPubKey.toLowerCase());
  } catch {
    /* then the director is asked again when issuing */
  }
}
export const investorKeySeen = (store: ClaimStore, offerId: string): string | null => {
  try {
    return store.getItem(investorKeyOf(offerId));
  } catch {
    return null;
  }
};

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
  /** £ per BSV today, in pence, from the wallet's own price sources; null when unknown. */
  marketPence?: number | null;
  /** payChecksKey of what the person was shown and ticked. */
  agreed?: string | null;
  deps?: PayDeps;
}): Promise<void> {
  const { ctx, api, company, offer, excessChoice, store } = d;
  const actionStatus =
    d.deps?.actionStatus ??
    ((t: string) => actionStatusOf(ctx.wallet as unknown as Parameters<typeof actionStatusOf>[0], t));
  const chain = d.deps?.chain ?? ((t: string) => chainVerdict(t));
  if (inFlight.has(offer.id)) throw new Error('This payment is already in progress');
  inFlight.add(offer.id);
  try {
    // A paid-but-unconfirmed claim is kept so a retry re-claims instead of paying twice.
    const key = `bshares-claim:${offer.id}`;
    const failedKey = `bshares-claim-failed:${offer.id}`;
    const intentKey = `bshares-intent:${offer.id}`;
    // A payment the server refused for good: never pay a second time from here.
    const failed = read<{ txid: string; reason: string }>(store, failedKey, 'reason');
    if (failed) throw new Error(paidButUnclaimed(failed.txid, failed.reason));
    let pending = read<Pending>(store, key, 'quote_id');
    if (!pending) {
      const intent = read<PayIntent>(store, intentKey, 'quote_id');
      if (intent) {
        // A payment for this offer was built here before: never build another while it could still land.
        const status = await actionStatus(intent.txid).catch(() => 'unknown');
        if (status !== undefined && OUT.has(status)) {
          pending = { quote_id: intent.quote_id, txid: intent.txid };
        } else if (status === 'nosend') {
          const sent = await sendTreasuryPayment(ctx, intent.txid);
          if (sent !== 'sent') throw new Error(SEND_REFUSED);
          pending = { quote_id: intent.quote_id, txid: intent.txid };
        } else {
          // Failed, gone, or unreadable in the wallet: only the chain can say whether it went out.
          const seen = await chain(intent.txid).catch((): Sighting => 'unclear');
          if (seen === 'seen') pending = { quote_id: intent.quote_id, txid: intent.txid };
          else if (seen === 'missing' && (status === undefined || status === 'failed')) {
            drop(store, intentKey);
            throw new Error(DEAD_PAYMENT);
          } else throw new Error(UNCLEAR_PAYMENT);
        }
        save(store, key, pending);
      } else {
        assertWritable(store);
        const checks = payChecks(store, company, offer, d.marketPence ?? null);
        if (checks.length && d.agreed !== payChecksKey(company, checks))
          throw new Error(treasuryChanged(store, company) ? TREASURY_CHANGED : PAY_NOT_CHECKED);
        const q = await api.quote(offer.id, await shareLockKey(ctx, offer.id));
        const txid = await buildTreasuryPayment(ctx, company, offer, q);
        const rec: PayIntent = {
          quote_id: q.quote_id,
          txid,
          sats: q.outputs[0].satoshis,
          payee: q.outputs[0].lockingScript,
          expires_at: q.expires_at,
        };
        // The intent must be on disk before anything is broadcast; if it can't be, nothing is sent.
        if (!save(store, intentKey, rec)) {
          unsaved.delete(intentKey);
          await ctx.wallet.abortAction({ reference: txid }).catch(() => undefined);
          throw new Error(NO_STORAGE);
        }
        const sent = await sendTreasuryPayment(ctx, txid);
        if (sent !== 'sent') throw new Error(SEND_REFUSED);
        pending = { quote_id: q.quote_id, txid };
        save(store, key, pending);
        try {
          store.setItem(treasuryKey(company), q.outputs[0].lockingScript.toLowerCase());
        } catch {
          /* only the "has it changed" note */
        }
      }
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
        drop(store, intentKey);
        return;
      }
      // Refused for good: stop replaying a dead claim, and keep the txid so the user can ask for a refund.
      const reason = e instanceof Error ? e.message : code;
      if (save(store, failedKey, { txid: pending.txid, reason })) {
        drop(store, key);
        drop(store, intentKey);
      }
      throw new Error(paidButUnclaimed(pending.txid, reason));
    }
    drop(store, key);
    drop(store, intentKey);
  } finally {
    inFlight.delete(offer.id);
  }
}
