// bShares wallet actions, all through the BRC-100 wallet (keys never leave it; nothing custodial).
// Nothing here runs without the person tapping a button and approving in the wallet. Tests never broadcast.
import type { OneSatContext } from '@1sat/actions';
import { SHARE_LOCK_PROTOCOL, shareLockKeyId, type Company, type PlacementOffer } from './placement';
import type { PlacementQuote } from './api';
import { serverOutputsProblem } from '../../utils/paymentLimits';
import { shareTokenScript, type ShareCertificate } from './token';

/** The seed-derived key this wallet uses for one tranche's share lock (investor or director side). */
export async function shareLockKey(ctx: OneSatContext, offerId: string): Promise<string> {
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: SHARE_LOCK_PROTOCOL,
    keyID: shareLockKeyId(offerId),
    counterparty: 'self',
  });
  return publicKey;
}

/** Time left on a quote below which we don't start paying: the wallet approval and broadcast take a while. */
export const QUOTE_MARGIN_MS = 30_000;

/** Checks a bit-sign quote is live, pays exactly this offer's treasury amount and carries a data-only memo. */
export function checkQuote(
  company: Company,
  offer: PlacementOffer,
  q: PlacementQuote,
  now = Date.now(),
): string | null {
  if (!q.quote_id) return 'The quote has no reference';
  const expires = Date.parse(q.expires_at);
  if (!(expires > now + QUOTE_MARGIN_MS)) return 'The quote has expired. Tap Pay again';
  if (!company.treasury) return 'The treasury multisig is not set up yet';
  if (q.outputs.length !== 1) return 'The quote must have exactly one treasury output';
  const [o] = q.outputs;
  if (o.lockingScript.toLowerCase() !== company.treasury.lockingScriptHex.toLowerCase())
    return 'The quote does not pay the company treasury';
  if (o.satoshis !== offer.sats) return 'The quote amount does not match the offer';
  const m = q.memo_script.toLowerCase();
  if (!/^(00)?6a([0-9a-f]{2})+$/.test(m)) return 'The quote memo is not a data output';
  if (serverOutputsProblem([{ lockingScript: m }], offer.sats)) return 'The quote memo is too large';
  return null;
}

/**
 * Investor pays the tranche to the treasury multisig script with the quote's OP_RETURN memo, which is
 * what binds this payment to this investor's claim (bit-sign offers/[id]/claim). Returns the txid.
 */
/**
 * Build and sign the treasury payment WITHOUT broadcasting it (noSend). The wallet keeps the signed transaction and
 * holds its inputs as its own action, so a retry can send exactly this transaction again instead of a new one
 * (payClaim.ts). Returns its txid; nothing has left the device yet.
 */
export async function buildTreasuryPayment(
  ctx: OneSatContext,
  company: Company,
  offer: PlacementOffer,
  q: PlacementQuote,
): Promise<string> {
  if (offer.status !== 'accepted' && offer.status !== 'offered') throw new Error('Accept the offer first');
  const bad = checkQuote(company, offer, q);
  if (bad) throw new Error(bad);
  const r = await ctx.wallet.createAction({
    description: `bShares: ${offer.shares} ${company.ticker} shares`,
    outputs: [
      {
        lockingScript: q.outputs[0].lockingScript,
        satoshis: q.outputs[0].satoshis,
        outputDescription: `${company.name} treasury ${company.treasury!.m}-of-${company.treasury!.n}`,
      },
      { lockingScript: q.memo_script, satoshis: 0, outputDescription: 'bShares payment memo' },
    ],
    labels: ['bshares'],
    options: { randomizeOutputs: false, noSend: true, acceptDelayedBroadcast: false },
  });
  if (!r.txid) throw new Error('The wallet did not return a transaction');
  return r.txid;
}

export type SendOutcome = 'sent' | 'failed';

/**
 * Broadcast the payment the wallet already holds for `txid` (built by buildTreasuryPayment). Sending the same signed
 * transaction again is idempotent: its inputs can only be spent once, so a resend can never pay twice. 'failed' is the
 * wallet's broadcaster refusing it; a throw means the answer is unknown (it may be out).
 */
export async function sendTreasuryPayment(ctx: OneSatContext, txid: string): Promise<SendOutcome> {
  const s = await ctx.wallet.createAction({
    description: 'bShares: send payment',
    options: { sendWith: [txid], acceptDelayedBroadcast: false },
  });
  const mine = s.sendWithResults?.find((x) => x.txid === txid);
  return mine && mine.status !== 'failed' ? 'sent' : 'failed';
}

/** Director issues the locked $403 token for exactly the allotted shares into the investor's control. */
export async function issueShareToken(
  ctx: OneSatContext,
  offer: PlacementOffer,
  cert: ShareCertificate,
): Promise<{ outpoint: string; lockingScriptHex: string }> {
  if (offer.status !== 'approved') throw new Error('Approve the allotment first');
  if (!offer.investorPubKey || !offer.directorPubKey || !offer.unlockHeight)
    throw new Error('The offer is missing its lock keys');
  if (cert.shares !== offer.shares) throw new Error('Token must carry exactly the allotted shares');
  const script = shareTokenScript(cert, {
    directorPubKey: offer.directorPubKey,
    investorPubKey: offer.investorPubKey,
    unlockHeight: offer.unlockHeight,
  });
  const lockingScriptHex = script.toHex();
  const r = await ctx.wallet.createAction({
    description: `bShares: issue ${offer.shares} ${offer.ticker} shares to ${offer.investorHandle}`,
    outputs: [{ lockingScript: lockingScriptHex, satoshis: 1, outputDescription: '$403 share token (locked 2-of-2)' }],
    labels: ['bshares'],
    options: { randomizeOutputs: false },
  });
  if (!r.txid) throw new Error('The wallet did not return a transaction');
  return { outpoint: `${r.txid}.0`, lockingScriptHex };
}
