/**
 * Offer swap (seller) and Accept swap (buyer): the wallet halves of the contract-tied atomic swap (swap.ts).
 *
 * Offer: check the token is indexed, find (or split off, with one token send to ourselves) an output holding
 * exactly the contract amount, then sign ONLY that input with SIGHASH_SINGLE|ANYONECANPAY against "price → me".
 * Nothing is broadcast; the signed half goes back to the room, which relays it to the named buyer only.
 *
 * Accept: verify the offer (swap.ts verifyOffer), check with the indexer that the token is funded and the input
 * is a valid unspent token output, show the approval sheet, then ONE createAction (checked again by
 * verifyAcceptArgs) that the wallet funds, signs and broadcasts now. Save-before-commit: the ref is marked
 * "signing" before createAction and the txid is kept before the room is told, so a spend is never re-sent.
 *
 * Withdraw (seller, withdrawSwap): spend the held token output back to ourselves, so the signed half is dead.
 */
import {
  BSV21_BASKET,
  P1SAT_PROTOCOL,
  bsv21FilterTags,
  buildBsv21CustomInstructions,
  defaultPayAddress,
  ensurePlaintextCi,
  signP2PKHInput,
  type OneSatContext,
} from '@1sat/actions';
import { Beef, P2PKH, PublicKey, Transaction, Utils, type WalletProtocol } from '@bsv/sdk';
import { FeaturePausedError, assertNotPaused } from '../../config/killSwitch';
import { withBroadcastNow } from '../../../services/bigDelayed';
import { guardedSendBsv21 } from '../../../services/tokenSpendGuard';
import {
  MAX_OVERLAY_FEE_PER_OUTPUT,
  cappedOverlayFee,
  checkedServedFeeAddress,
  withOverlayFeeAddressCheck,
} from '../../wallet/send/tokenFee';
import { checkedContext } from '../checkedWallet';
import {
  PAYEE_PROTOCOL,
  SwapError,
  assertNotExpired,
  assertSatsPrice,
  assertUsdPrice,
  buildSellerPartial,
  payeeMessage,
  swapOpReturn,
  tokenAmountOf,
  termsPriceSats,
  tokenReceiveScript,
  validTerms,
  verifyAcceptArgs,
  verifyOffer,
  verifyPayee,
  type AcceptArgs,
  type SwapOffer,
  type SwapTerms,
} from './swap';
import { APP_NAME } from '../../storeBuild';
import {
  WITHDRAW_SIGN_KEY_ID,
  WITHDRAW_SIGN_PROTOCOL,
  withdrawProofMessage,
  type WithdrawResult,
} from '../../../services/swapAction';
export { WITHDRAW_OFFER_LABEL } from '../../../services/swapAction';

const normId = (id: string) => id.trim().toLowerCase().replace('.', '_');

/**
 * The indexer's fee for `outputs` token outputs of a swap: its served address only if it is the token's own (review of
 * b-Aware row 123), and its per-output fee refused above MAX_OVERLAY_FEE_PER_OUTPUT (b-Aware 878/881). Throws before
 * any sheet shows.
 */
export const swapOverlayFee = (
  tokenId: string,
  info: { status?: Status },
  outputs: number,
): { address: string | null; sats: number } => {
  const address = checkedServedFeeAddress(tokenId, info.status?.fee_address);
  const fee = cappedOverlayFee(tokenId, address, info.status?.fee_per_output, outputs);
  return fee ? { address: fee.address, sats: fee.sats } : { address, sats: 0 };
};
const dotted = (op: string) => normId(op).replace('_', '.');

type Status = { is_active?: boolean; fee_address?: string; fee_per_output?: number };
type TokenInfo = { status?: Status; token?: { sym?: string; dec?: string | number } };
type Bsv21Svc = {
  getTokenDetails(id: string, o?: { fresh?: boolean }): Promise<unknown>;
  getOutputStatus(id: string, outpoints: string[]): Promise<{ outpoint: string; state: string }[]>;
};
type OverlaySvc = { submitBsv21(tx: number[], id: string): Promise<unknown> };
const svc = (ctx: OneSatContext) => {
  const s = ctx.services as unknown as { bsv21?: Bsv21Svc; overlay?: OverlaySvc } | undefined;
  if (!s?.bsv21) throw new SwapError('the token indexer is not reachable');
  return { bsv21: s.bsv21, overlay: s.overlay };
};

/** The token must be funded and validating on the 1Sat indexer, or the buyer's tokens would never index. */
export async function indexedToken(ctx: OneSatContext, tokenId: string): Promise<TokenInfo> {
  const info = (await svc(ctx)
    .bsv21.getTokenDetails(normId(tokenId), { fresh: true })
    .catch(() => null)) as TokenInfo | null;
  if (!info) throw new SwapError('the 1Sat indexer does not know this token');
  if (!info.status?.is_active)
    throw new SwapError('the 1Sat indexer is not validating this token (its indexing fee is unfunded). Fund it first');
  return info;
}

const STATE_TEXT: Record<string, string> = {
  spent: 'the offered tokens have already been spent',
  queued: 'the offered tokens are still waiting to be indexed. Try again in a minute',
  unknown: 'the indexer does not recognise the offered tokens as valid',
};
async function assertValidOutput(ctx: OneSatContext, tokenId: string, outpoint: string) {
  const r = await svc(ctx)
    .bsv21.getOutputStatus(normId(tokenId), [normId(outpoint)])
    .catch(() => null);
  const state = r?.[0]?.state ?? 'unknown';
  if (state !== 'valid') throw new SwapError(STATE_TEXT[state] ?? STATE_TEXT.unknown);
}

type Ci = { protocolID: WalletProtocol; keyID: string; counterparty?: string };
const parseCi = (raw: string | undefined): Ci | null => {
  try {
    const o = JSON.parse(raw ?? '');
    return o?.protocolID && o.keyID ? (o as Ci) : null;
  } catch {
    return null;
  }
};

type Candidate = { outpoint: string; tx: Transaction; vout: number; ci: Ci; ciRaw: string; beef: Beef };

/** Our own token outputs holding exactly `amount` of the token, with their spend keys. */
async function exactOutputs(ctx: OneSatContext, tokenId: string, amount: bigint): Promise<Candidate[]> {
  const r = await ctx.wallet.listOutputs({
    basket: BSV21_BASKET,
    include: 'entire transactions',
    includeCustomInstructions: true,
    limit: 10000,
  });
  if (!r.BEEF) return [];
  const beef = Beef.fromBinary(Array.from(r.BEEF));
  const out: Candidate[] = [];
  for (const o of r.outputs) {
    const [txid, v] = dotted(o.outpoint).split('.');
    const tx = beef.findTxid(txid)?.tx;
    const vout = Number(v);
    const lock = tx?.outputs[vout]?.lockingScript;
    if (!tx || !lock) continue;
    const tok = tokenAmountOf(lock, `${txid}_${vout}`);
    if (!tok || tok.id !== normId(tokenId) || tok.amount !== amount) continue;
    const ciRaw = (await ensurePlaintextCi(ctx.wallet, o.customInstructions)) ?? '';
    const ci = parseCi(ciRaw);
    if (ci) out.push({ outpoint: `${txid}.${vout}`, tx, vout, ci, ciRaw, beef });
  }
  return out;
}

export type SwapSheet = {
  side: 'offer' | 'accept';
  terms: SwapTerms;
  symbol: string;
  /** Whole tokens for display. */
  tokens: string;
  priceSats: number;
  usdAtRate: number;
  rate: number;
  rateSource: string;
  overlayFeeSats: number;
  /** Seller only: a token send to ourselves comes first, to make an output of exactly the amount. */
  split: boolean;
  /** The other party's $handle as the room names it (shown on the sheet with the private-agreement line). */
  counterparty?: string;
};
/** true = allowed; false = declined; 'expired' = the sheet timed out unanswered (nothing was signed). */
export type Ask = (sheet: SwapSheet) => Promise<boolean | 'expired'>;

export const SWAP_DECLINED = 'you declined';
export const SWAP_TIMED_OUT = 'Timed out: nothing was signed. Try again';
function refused(ok: boolean | 'expired'): asserts ok is true {
  if (ok === 'expired') throw new SwapError(SWAP_TIMED_OUT);
  if (ok !== true) throw new SwapError(SWAP_DECLINED);
}

const display = (raw: string, dec: number) =>
  dec > 0 ? (Number(BigInt(raw)) / 10 ** dec).toLocaleString('en-US', { maximumFractionDigits: dec }) : raw;
const decOf = (info: TokenInfo) => {
  const d = Number(info.token?.dec ?? 0);
  return Number.isInteger(d) && d >= 0 && d <= 18 ? d : 0;
};

export type RateQuote = { rate: number; source: string };

/**
 * A token output held for an open offer (owner, 28 Oct 2026: "reserve the token UTXO while the offer is open").
 * The output is RELINQUISHED from the token basket, so no other send can pick it; release puts it back
 * (internalizeAction, basket insertion, same instructions). Kept per account by the host (background.ts).
 */
export type SwapReservation = {
  ref: string;
  outpoint: string;
  tokenId: string;
  /** Atomic BEEF hex of the token output's transaction. */
  beef: string;
  /** The output's plaintext custom instructions (its spend key), restored on release. */
  ci: string;
  expiresAt: number;
  at: number;
};
export type ReservationStore = {
  list(): Promise<SwapReservation[]>;
  put(r: SwapReservation): Promise<void>;
  drop(ref: string): Promise<void>;
};

/** Default hold for an offer without an expiry: 24 hours. */
export const DEFAULT_OFFER_MS = 24 * 60 * 60 * 1000;

/** Put a reserved output back in the token basket and forget the reservation. */
export async function releaseReservation(
  ctx: OneSatContext,
  store: ReservationStore,
  r: SwapReservation,
): Promise<void> {
  const vout = Number(dotted(r.outpoint).split('.')[1]);
  await ctx.wallet
    .internalizeAction({
      tx: Utils.toArray(r.beef, 'hex'),
      outputs: [
        {
          outputIndex: vout,
          protocol: 'basket insertion',
          insertionRemittance: {
            basket: BSV21_BASKET,
            customInstructions: r.ci,
            tags: bsv21FilterTags({ tokenId: normId(r.tokenId) }),
          },
        },
      ],
      description: 'Swap offer closed: tokens back',
    })
    .catch((e: unknown) => {
      // Already spent (the buyer completed the swap) is not an error: the reservation is simply over.
      if (!/spent|double/i.test(e instanceof Error ? e.message : String(e))) throw e;
    });
  await store.drop(r.ref);
}

/**
 * Close one offer the room voided (rejected or countered) by spending its held output back to this wallet, the same
 * transaction as Withdraw (b-Aware 933; owner 16 Dec 2026: "spend it back, a tiny fee each time"). Putting the output
 * back in the basket was not enough: the seller's signed half stayed good until the tokens moved, so the buyer could
 * still complete an offer the seller had turned down. Cost: the network fee plus the token indexer's fee, capped at
 * MAX_OVERLAY_FEE_PER_OUTPUT. Any failure (offline, fee above the cap, spending paused) keeps the offer held so the
 * room's Withdraw and the expiry sweep can try again; true once nothing is held any more.
 */
export async function releaseSwap(ctx: OneSatContext, store: ReservationStore, ref: string): Promise<boolean> {
  const r = (await store.list()).find((x) => x.ref === ref);
  if (!r) return false;
  try {
    const w = await withdrawSwap(ctx, store, ref, MAX_OVERLAY_FEE_PER_OUTPUT);
    return w.withdrawn || w.alreadyCompleted;
  } catch (e) {
    console.warn('[swap] closing a voided offer failed; it stays held for Withdraw or expiry', e);
    return false;
  }
}

/**
 * Close every reservation past its expiry: spend it back like Withdraw (b-Aware 933), and only if that fails put the
 * output back in the basket so the tokens are usable again (any later spend of them also ends the old signature).
 * Never throws (one stuck release must not block an offer).
 */
export async function releaseExpired(ctx: OneSatContext, store: ReservationStore, now: number): Promise<void> {
  for (const r of await store.list().catch(() => [] as SwapReservation[])) {
    if (now < r.expiresAt) continue;
    const w = await withdrawSwap(ctx, store, r.ref, MAX_OVERLAY_FEE_PER_OUTPUT).catch(() => null);
    if (w?.withdrawn || w?.alreadyCompleted) continue;
    await releaseReservation(ctx, store, r).catch(() => undefined);
  }
}

/**
 * The set-aside key for a contract: deterministic per (token, ref), so a retry re-derives the SAME key and the
 * output's spend record can always be rebuilt. Passed as an explicit lockingScript + customInstructions with
 * counterparty 'self': sendBsv21 only puts a recipient output in the token basket (with its spend instructions)
 * when the destination says counterparty 'self'. A bare `destination: {}` derives a random self key but omits
 * counterparty, so the output was recorded nowhere (no basket, no instructions) and never found again.
 */
export async function setAsideDestination(ctx: OneSatContext, tokenId: string, ref: string) {
  const keyID = `${normId(tokenId)}-setaside-${ref}`.slice(0, 800);
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID,
    counterparty: 'self',
    forSelf: true,
  });
  const lockingScript = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex();
  return { keyID, lockingScript, customInstructions: { protocolID: P1SAT_PROTOCOL, keyID, counterparty: 'self' } };
}

/** Set-aside outputs made in this session, per contract: a retry reuses one instead of sending to itself again. */
const SET_ASIDE_TTL_MS = 30 * 60 * 1000;
const setAsides = new Map<string, { c: Candidate; at: number }>();
const setAsideKey = (tokenId: string, ref: string, amount: bigint) => `${normId(tokenId)}|${ref}|${amount}`;
function recentSetAside(tokenId: string, ref: string, amount: bigint, now: number): Candidate | undefined {
  const k = setAsideKey(tokenId, ref, amount);
  const hit = setAsides.get(k);
  if (hit && now - hit.at < SET_ASIDE_TTL_MS) return hit.c;
  setAsides.delete(k);
  return undefined;
}
/** Tests only. */
export const _resetSetAsides = () => setAsides.clear();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const setAsideTiming = { polls: 5, pollMs: 1000 };

/** One token send to ourselves: `amount` to the contract's set-aside key, the rest back as change. */
async function setAside(
  ctx: OneSatContext,
  terms: SwapTerms,
  info: TokenInfo,
  amount: bigint,
  now: number,
  send: Pick<typeof guardedSendBsv21, 'execute'>,
): Promise<Candidate> {
  const dest = await setAsideDestination(ctx, terms.tokenId, terms.ref);
  const res = await send.execute(ctx, {
    tokenId: terms.tokenId,
    recipients: [
      {
        amount: terms.amount,
        destination: { lockingScript: dest.lockingScript, customInstructions: dest.customInstructions },
      },
    ],
  } as unknown as Parameters<typeof guardedSendBsv21.execute>[1]);
  if (!res.txid || res.error)
    throw new SwapError(`could not set aside ${terms.amount} tokens: ${res.error ?? 'not sent'}`);
  const txid = res.txid.toLowerCase();
  const ci = { protocolID: P1SAT_PROTOCOL as WalletProtocol, keyID: dest.keyID, counterparty: 'self' };
  const ciRaw = buildBsv21CustomInstructions({
    token: { id: terms.tokenId, amt: terms.amount, op: 'transfer', sym: info.token?.sym, dec: decOf(info) },
    protocolID: P1SAT_PROTOCOL,
    keyID: dest.keyID,
    counterparty: 'self',
  });
  // Straight from the send result: no wait on the wallet's listing.
  let found = fromSendResult(res.tx, txid, terms.tokenId, amount, dest.lockingScript, ci, ciRaw);
  // Fallback: the wallet's own listing (short poll).
  for (let i = 0; !found && i < setAsideTiming.polls; i++) {
    if (i) await sleep(setAsideTiming.pollMs);
    found = (await exactOutputs(ctx, terms.tokenId, amount)).find((c) => c.outpoint.startsWith(txid));
  }
  if (!found) throw new SwapError('the set-aside tokens are not in the wallet yet. Try again in a moment');
  setAsides.set(setAsideKey(terms.tokenId, terms.ref, amount), { c: found, at: now });
  return found;
}

function fromSendResult(
  raw: number[] | Uint8Array | undefined,
  txid: string,
  tokenId: string,
  amount: bigint,
  p2pkhHex: string,
  ci: Ci,
  ciRaw: string,
): Candidate | undefined {
  if (!raw?.length) return undefined;
  try {
    const beef = Beef.fromBinary(Array.from(raw));
    const tx = beef.findTxid(txid)?.tx;
    if (!tx) return undefined;
    const vout = tx.outputs.findIndex((o, i) => {
      const hex = o.lockingScript.toHex();
      const tok = tokenAmountOf(o.lockingScript, `${txid}_${i}`);
      return hex.endsWith(p2pkhHex) && tok?.id === normId(tokenId) && tok.amount === amount;
    });
    return vout < 0 ? undefined : { outpoint: `${txid}.${vout}`, tx, vout, ci, ciRaw, beef };
  } catch {
    return undefined;
  }
}

export async function offerSwap(
  ctx: OneSatContext,
  a: {
    terms: SwapTerms;
    quote: RateQuote;
    ask: Ask;
    reservations?: ReservationStore;
    now?: () => number;
    /** The token send for the set-aside. Tests hand in a stub; the default is the guarded send. */
    send?: Pick<typeof guardedSendBsv21, 'execute'>;
    /** The buyer's $handle, for the sheet only. */
    counterparty?: string;
  },
): Promise<SwapOffer> {
  if (!validTerms(a.terms)) throw new SwapError('the contract terms are incomplete');
  const now = (a.now ?? Date.now)();
  const terms = { ...a.terms, tokenId: normId(a.terms.tokenId) };
  assertNotExpired(terms, now);
  const priceSats = termsPriceSats(terms, a.quote.rate);
  if (terms.priceSats !== undefined) assertSatsPrice(priceSats);
  else assertUsdPrice(terms.priceUsd!, priceSats, a.quote.rate);
  if (terms.sellerKey) {
    const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
    if (publicKey.toLowerCase() !== terms.sellerKey.toLowerCase())
      throw new SwapError(`the contract names a different seller wallet. Open ${APP_NAME} on the seller account`);
  }
  if (a.reservations) {
    await releaseExpired(ctx, a.reservations, now);
    if ((await a.reservations.list()).some((r) => r.ref === terms.ref))
      throw new SwapError('this wallet already has an open offer on this contract');
  }
  const info = await indexedToken(ctx, terms.tokenId);
  const amount = BigInt(terms.amount);
  let found: Candidate | undefined =
    (await exactOutputs(ctx, terms.tokenId, amount))[0] ?? recentSetAside(terms.tokenId, terms.ref, amount, now);
  const ok = await a.ask({
    side: 'offer',
    terms,
    symbol: info.token?.sym ?? '',
    tokens: display(terms.amount, decOf(info)),
    priceSats,
    usdAtRate: (priceSats * a.quote.rate) / 1e8,
    rate: a.quote.rate,
    rateSource: a.quote.source,
    // Setting the tokens aside pays the indexer for 2 outputs (offer + change); capped like every fee (b-Aware 881).
    overlayFeeSats: found ? 0 : swapOverlayFee(terms.tokenId, info, 2).sats,
    split: !found,
    ...(a.counterparty ? { counterparty: a.counterparty } : {}),
  });
  refused(ok);
  await assertNotPaused('spending');

  if (!found) found = await setAside(ctx, terms, info, amount, now, a.send ?? guardedSendBsv21);

  const payScript = new P2PKH().lock(await defaultPayAddress(ctx));
  const { ci } = found;
  let payeeSig: string | undefined;
  if (terms.sellerKey) {
    const { signature } = await ctx.wallet.createSignature({
      data: payeeMessage(terms.ref, payScript.toHex(), priceSats),
      protocolID: PAYEE_PROTOCOL,
      keyID: terms.ref,
      counterparty: 'anyone',
    });
    payeeSig = Utils.toHex(signature);
  }
  const counterparty = ci.counterparty ?? 'self';
  const partial = await buildSellerPartial({
    sourceTx: found.tx,
    vout: found.vout,
    terms,
    priceSats,
    payScript,
    sign: async (hash) => {
      const { signature } = await ctx.wallet.createSignature({
        protocolID: ci.protocolID,
        keyID: ci.keyID,
        counterparty,
        hashToDirectlySign: hash,
      });
      const { publicKey } = await ctx.wallet.getPublicKey({
        protocolID: ci.protocolID,
        keyID: ci.keyID,
        counterparty,
        forSelf: true,
      });
      return { signature, publicKey };
    },
  });
  const tokenBeef = Utils.toHex(found.beef.toBinaryAtomic(found.tx.id('hex')));
  if (a.reservations) {
    // Hold the output for this offer: record first (so it can always be released), then take it out of the basket.
    await a.reservations.put({
      ref: terms.ref,
      outpoint: found.outpoint,
      tokenId: terms.tokenId,
      beef: tokenBeef,
      ci: found.ciRaw,
      expiresAt: terms.expiresAt ?? now + DEFAULT_OFFER_MS,
      at: now,
    });
    await ctx.wallet.relinquishOutput({ basket: BSV21_BASKET, output: found.outpoint });
  }
  return {
    k: 'bwx-swap',
    v: 1,
    terms,
    priceSats,
    rate: a.quote.rate,
    rateSource: a.quote.source,
    partialTx: partial.toHex(),
    tokenBeef,
    ...(payeeSig ? { payeeSig } : {}),
  };
}

/** Local record per contract ref: written BEFORE the spend and again with the txid before the room is told. */
export type SwapRecord = { ref: string; state: 'signing' | 'sent'; txid?: string; beef?: string; at: number };
export type SwapStore = {
  get(ref: string): Promise<SwapRecord | undefined>;
  put(r: SwapRecord): Promise<void>;
  /** Forget a ref: only for a 'signing' record whose spend provably never happened. */
  drop(ref: string): Promise<void>;
};

/** A 'signing' record with no txid older than this is checked against the chain on the next accept. */
export const STALE_SIGNING_MS = 2 * 60 * 1000;
export const SWAP_ALREADY_STARTED =
  'this swap was already started on this device and may have been sent. Check your activity before trying again';
export const SWAP_ALREADY_DONE = 'This swap already completed — check History';

/** The seller's held token outpoint (`txid_vout`) from the offer's partial tx, or null if unreadable. */
export const heldOutpoint = (offer: SwapOffer): string | null => {
  try {
    const inp = Transaction.fromHex(offer.partialTx).inputs[0];
    const txid = inp?.sourceTXID ?? inp?.sourceTransaction?.id('hex');
    return txid && inp.sourceOutputIndex !== undefined ? `${txid.toLowerCase()}_${inp.sourceOutputIndex}` : null;
  } catch {
    return null;
  }
};

/** Which tx spent an outpoint, from WhatsOnChain. Best effort: null when unknown. */
export type SpentBy = (outpoint: string) => Promise<string | null>;
export const wocSpentBy: SpentBy = async (outpoint) => {
  const [txid, vout] = normId(outpoint).split('_');
  try {
    const r = await fetch(`https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/${vout}/spent`);
    if (!r.ok) return null;
    const j = (await r.json()) as { txid?: string } | null;
    return typeof j?.txid === 'string' && /^[0-9a-f]{64}$/i.test(j.txid) ? j.txid.toLowerCase() : null;
  } catch {
    return null;
  }
};

/**
 * createAction failed before anything was signed or broadcast: the user declined or the sheet expired, the
 * trade check or kill switch refused, or the wallet rejected the arguments / had no funds. Only then may the
 * 'signing' record go straight away; any other failure (it may have been broadcast) keeps it for the chain check.
 */
export const failedBeforeSigning = (e: unknown): boolean => {
  if (e instanceof SwapError || e instanceof FeaturePausedError) return true;
  const o = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  const text = `${String(o?.code ?? '')} ${String(o?.name ?? '')} ${String(o?.message ?? e ?? '')}`;
  if (/broadcast|sent|network|timeout|timed out/i.test(text)) return false;
  return /WERR_INVALID_PARAMETER|WERR_INSUFFICIENT_FUNDS|WERR_UNAUTHORIZED|WERR_NOT_ACTIVE|denied|declined|refused|rejected|cancel|expired|closed/i.test(
    text,
  );
};

/**
 * A prior record for this ref. 'sent' → the earlier result. 'signing' without a txid → the earlier attempt may
 * never have reached createAction (approval window closed, worker died): once it is older than STALE_SIGNING_MS
 * ask the indexer whether the seller's held outpoint is still unspent. Unspent → forget the record and allow the
 * retry; spent → it already completed (txid from WhatsOnChain when findable). Anything unsure → refuse as before.
 */
async function resolvePrior(
  ctx: OneSatContext,
  a: { offer: SwapOffer; terms: SwapTerms; store: SwapStore; spentBy?: SpentBy },
  prior: SwapRecord,
  at: number,
): Promise<{ txid: string; recovered: true } | null> {
  if (prior.state === 'sent' && prior.txid) return { txid: prior.txid, recovered: true };
  if (prior.state !== 'signing' || prior.txid || at - prior.at < STALE_SIGNING_MS)
    throw new SwapError(SWAP_ALREADY_STARTED);
  const outpoint = heldOutpoint(a.offer);
  if (!outpoint) throw new SwapError(SWAP_ALREADY_STARTED);
  const r = await svc(ctx)
    .bsv21.getOutputStatus(normId(a.terms.tokenId), [outpoint])
    .catch(() => null);
  const state = r?.[0]?.state;
  if (state === 'valid') {
    await a.store.drop(a.terms.ref);
    return null;
  }
  if (state === 'spent') {
    const by = await (a.spentBy ?? wocSpentBy)(outpoint).catch(() => null);
    throw new SwapError(by ? `${SWAP_ALREADY_DONE} (transaction ${by})` : SWAP_ALREADY_DONE);
  }
  throw new SwapError(SWAP_ALREADY_STARTED);
}

export async function acceptSwap(
  ctx: OneSatContext,
  a: {
    offer: SwapOffer;
    terms: SwapTerms;
    quote: RateQuote;
    ask: Ask;
    store: SwapStore;
    now?: () => number;
    spentBy?: SpentBy;
    /** The seller's $handle, for the sheet only. */
    counterparty?: string;
  },
): Promise<{ txid: string; recovered?: boolean }> {
  const now = a.now ?? Date.now;
  const prior = await a.store.get(a.terms.ref);
  if (prior) {
    const done = await resolvePrior(ctx, a, prior, now());
    if (done) return done;
  }

  const v = verifyOffer(a.offer, a.terms, a.quote.rate, now());
  await verifyPayee(a.offer, a.terms, v.sellerPayScript);
  const tokenId = normId(a.terms.tokenId);
  const info = await indexedToken(ctx, tokenId);
  await assertValidOutput(ctx, tokenId, v.outpoint);

  const keyID = `${tokenId}-swap-${a.terms.ref}`;
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID,
    counterparty: 'self',
    forSelf: true,
  });
  const amount = BigInt(a.terms.amount);
  const receiveScript = tokenReceiveScript(tokenId, amount, PublicKey.fromString(publicKey).toAddress()).toHex();
  // The indexer's fee address only if it is the token's own (review of b-Aware row 123): refused before the sheet.
  const { address: feeAddress, sats: feeSats } = swapOverlayFee(tokenId, info, 1);

  const ok = await a.ask({
    side: 'accept',
    terms: a.terms,
    symbol: info.token?.sym ?? '',
    tokens: display(a.terms.amount, decOf(info)),
    priceSats: v.priceSats,
    usdAtRate: (v.priceSats * a.quote.rate) / 1e8,
    rate: a.quote.rate,
    rateSource: a.quote.source,
    overlayFeeSats: feeSats,
    split: false,
    ...(a.counterparty ? { counterparty: a.counterparty } : {}),
  });
  refused(ok);

  const outputs = [
    { lockingScript: v.sellerPayScript, satoshis: v.priceSats, outputDescription: 'Swap: price to seller' },
    {
      lockingScript: swapOpReturn(a.terms.ref, a.terms.docHash).toHex(),
      satoshis: 0,
      outputDescription: 'Swap: contract reference',
    },
    {
      lockingScript: receiveScript,
      satoshis: 1,
      outputDescription: 'Swap: tokens to you',
      basket: BSV21_BASKET,
      tags: bsv21FilterTags({ tokenId }),
      customInstructions: buildBsv21CustomInstructions({
        token: { id: tokenId, amt: a.terms.amount, op: 'transfer', sym: info.token?.sym, dec: decOf(info) },
        protocolID: P1SAT_PROTOCOL,
        keyID,
        counterparty: 'self',
      }),
    },
    ...(feeSats && feeAddress
      ? [
          {
            lockingScript: new P2PKH().lock(feeAddress).toHex(),
            satoshis: feeSats,
            outputDescription: 'Overlay processing fee',
            tags: ['fee:overlay'],
          },
        ]
      : []),
  ];
  const checked = checkedContext(ctx, (args) =>
    verifyAcceptArgs(args as AcceptArgs, { v, terms: a.terms, receiveScript, feeAddress, maxOverlayFee: feeSats }),
  );
  // Save before commit: from here on this ref is never spent again from this device.
  await a.store.put({ ref: a.terms.ref, state: 'signing', at: now() });
  let r: Awaited<ReturnType<typeof checked.wallet.createAction>>;
  try {
    r = await checked.wallet.createAction(
      withBroadcastNow({
        description: `Swap ${a.terms.ref}`.slice(0, 50),
        inputBEEF: v.beef,
        inputs: [
          { outpoint: dotted(v.outpoint), unlockingScript: v.unlockingScript, inputDescription: 'Seller tokens' },
        ],
        outputs,
        options: { randomizeOutputs: false, acceptDelayedBroadcast: false },
      }),
    );
  } catch (e) {
    // Nothing signed or sent: the ref is free again. Otherwise keep 'signing'; the next accept checks the chain.
    if (failedBeforeSigning(e)) await a.store.drop(a.terms.ref).catch(() => undefined);
    throw e;
  }
  if (!r?.txid) {
    await a.store.drop(a.terms.ref).catch(() => undefined);
    throw new SwapError('the wallet did not return a transaction, so nothing was sent');
  }
  const txid = r.txid.toLowerCase();
  await a.store.put({ ref: a.terms.ref, state: 'sent', txid, beef: r.tx ? Utils.toHex(r.tx) : undefined, at: now() });
  if (r.tx)
    await svc(ctx)
      .overlay?.submitBsv21(Array.from(r.tx), tokenId)
      .catch(() => undefined);
  return { txid };
}

/** Unlocking a P2PKH input with a compressed key: up to 107 bytes; reserve 108. */
const P2PKH_UNLOCK_LEN = 108;

/**
 * Withdraw an open offer FOR REAL: spend the held token output back to ourselves (a new self key per contract), so
 * the seller half already handed to the room (signed over that exact outpoint) can never be completed. Putting the
 * output back in the basket is not enough: the signed half would still be good until the tokens moved.
 *
 * One transaction the wallet funds (the 1 sat token output plus the indexing fee), signed SIGHASH_ALL with the held
 * output's own key and broadcast now. The reservation is dropped only once the spend is in (or the indexer says the
 * buyer already took it); any failure keeps it, so the person can try again.
 */
/**
 * The indexer fee (sats) withdrawing `ref` pays, for the confirm step to show (b-Aware 881); null when this device
 * doesn't hold that offer. Throws when the indexer's fee is refused (swapOverlayFee), so the step can say so.
 */
export async function withdrawFee(ctx: OneSatContext, store: ReservationStore, ref: string): Promise<number | null> {
  const r = (await store.list()).find((x) => x.ref === ref);
  if (!r) return null;
  const tokenId = normId(r.tokenId);
  return swapOverlayFee(tokenId, await indexedToken(ctx, tokenId), 1).sats;
}

export const WITHDRAW_FEE_ROSE = "the token indexer's fee went up since you confirmed, so nothing was sent";
/** The withdraw asked without the fee the person confirmed (b-Aware 15 Dec 2026): refused, nothing signed. */
export const WITHDRAW_FEE_UNCONFIRMED = "the token indexer's fee wasn't confirmed, so nothing was sent";

/**
 * `maxFeeSats`: the indexer fee the confirm step showed (withdrawFee); a higher fee now is refused, nothing signed.
 * Required: a withdraw whose fee the person never saw pays no fee at all (0 refuses any fee).
 */
export async function withdrawSwap(
  ctx: OneSatContext,
  store: ReservationStore,
  ref: string,
  maxFeeSats: number,
): Promise<WithdrawResult> {
  if (!Number.isSafeInteger(maxFeeSats) || maxFeeSats < 0) throw new SwapError(WITHDRAW_FEE_UNCONFIRMED);
  const r = (await store.list()).find((x) => x.ref === ref);
  if (!r) return { withdrawn: false, alreadyCompleted: false };
  const tokenId = normId(r.tokenId);
  const [txid, v] = dotted(r.outpoint).split('.');
  const vout = Number(v);
  const outpoint = `${txid}_${vout}`;
  const status = await svc(ctx)
    .bsv21.getOutputStatus(tokenId, [outpoint])
    .catch(() => null);
  const state = status?.[0]?.state ?? 'unknown';
  if (state === 'spent') {
    // The buyer completed the offer (or an earlier withdraw got through): nothing is held any more.
    await store.drop(ref);
    return { withdrawn: false, alreadyCompleted: true };
  }
  if (state !== 'valid') throw new SwapError(STATE_TEXT[state] ?? STATE_TEXT.unknown);

  const beef = Utils.toArray(r.beef, 'hex');
  const source = Transaction.fromAtomicBEEF(beef);
  if (source.id('hex') !== txid) throw new SwapError('the held offer record does not match its tokens');
  const lock = source.outputs[vout]?.lockingScript;
  const tok = lock ? tokenAmountOf(lock, outpoint) : null;
  if (!tok || tok.id !== tokenId) throw new SwapError('the held offer record does not match its tokens');
  const ci = parseCi(r.ci);
  if (!ci) throw new SwapError('the held tokens have no spend key on this device');

  const info = await indexedToken(ctx, tokenId);
  const { address: feeAddress, sats: feeSats } = swapOverlayFee(tokenId, info, 1);
  if (feeSats > maxFeeSats) throw new SwapError(WITHDRAW_FEE_ROSE);
  const keyID = `${tokenId}-withdraw-${ref}`.slice(0, 800);
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID,
    counterparty: 'self',
    forSelf: true,
  });
  const backScript = tokenReceiveScript(tokenId, tok.amount, PublicKey.fromString(publicKey).toAddress()).toHex();
  await assertNotPaused('spending');

  // The fee output above is capped already; the wallet checks it once more as every token spend does (tokenSpendGuard).
  const created = await withOverlayFeeAddressCheck(ctx.wallet, tokenId).createAction({
    description: 'Withdraw offer: tokens back',
    inputBEEF: beef,
    inputs: [
      { outpoint: `${txid}.${vout}`, unlockingScriptLength: P2PKH_UNLOCK_LEN, inputDescription: 'Offered tokens' },
    ],
    outputs: [
      {
        lockingScript: backScript,
        satoshis: 1,
        outputDescription: 'Offer withdrawn: tokens back',
        basket: BSV21_BASKET,
        tags: bsv21FilterTags({ tokenId }),
        customInstructions: buildBsv21CustomInstructions({
          token: { id: tokenId, amt: tok.amount.toString(), op: 'transfer', sym: info.token?.sym, dec: decOf(info) },
          protocolID: P1SAT_PROTOCOL,
          keyID,
          counterparty: 'self',
        }),
      },
      ...(feeSats && feeAddress
        ? [
            {
              lockingScript: new P2PKH().lock(feeAddress).toHex(),
              satoshis: feeSats,
              outputDescription: 'Overlay processing fee',
              tags: ['fee:overlay'],
            },
          ]
        : []),
    ],
    options: { randomizeOutputs: false, signAndProcess: false },
  });
  const st = created.signableTransaction;
  if (!st) throw new SwapError("the wallet didn't return a transaction to sign, so nothing was sent");
  let out: Awaited<ReturnType<OneSatContext['wallet']['signAction']>>;
  let signing = false;
  try {
    const tx = Transaction.fromAtomicBEEF(st.tx);
    const i = tx.inputs.findIndex(
      (x) => (x.sourceTXID ?? x.sourceTransaction?.id('hex')) === txid && x.sourceOutputIndex === vout,
    );
    if (i < 0) throw new SwapError('the held tokens are not in the withdraw transaction');
    // The spend must move ALL of the held tokens back to us and nothing else of the token.
    const moved = tx.outputs.map((o, n) => tokenAmountOf(o.lockingScript, `${n}`)).filter((t) => t?.id === tokenId);
    if (moved.length !== 1 || tx.outputs[0]?.lockingScript.toHex() !== backScript)
      throw new SwapError('the withdraw transaction does not send the tokens back to you');
    const unlocking = await signP2PKHInput(ctx, tx, i, ci.protocolID, ci.keyID, (ci.counterparty ?? 'self') as never);
    if (typeof unlocking !== 'string') throw new SwapError(`could not sign the held tokens (${unlocking.error})`);
    signing = true;
    out = await ctx.wallet.signAction(
      withBroadcastNow({ reference: st.reference, spends: { [i]: { unlockingScript: unlocking } } }),
    );
  } catch (e) {
    // Free the wallet's coins only when nothing can have gone out; a signAction failure that may have broadcast
    // keeps the action (and the reservation), and the next tap asks the indexer first.
    if (!signing || failedBeforeSigning(e))
      await ctx.wallet.abortAction({ reference: st.reference }).catch(() => undefined);
    throw e;
  }
  if (!out?.txid)
    throw new SwapError('the wallet did not return a transaction, so check your activity before trying again');
  await store.drop(ref);
  if (out.tx)
    await svc(ctx)
      .overlay?.submitBsv21(Array.from(out.tx), tokenId)
      .catch(() => undefined);
  const done = out.txid.toLowerCase();
  // The room's proof (bit-sign lib/offer-withdraw.ts). The tokens are already back, so a failure here never fails the
  // withdraw: the room just keeps showing the offer until it expires, and the chain refuses it meanwhile.
  const signature = await withdrawProof(ctx, ref, done).catch((e) => {
    console.warn('[withdraw offer] could not sign the room notice', e);
    return undefined;
  });
  return { withdrawn: true, txid: done, ...(signature ? { signature } : {}) };
}

/** BRC-43 signature (DER hex) by this wallet's identity key over withdrawProofMessage(ref, txid). */
export async function withdrawProof(ctx: OneSatContext, ref: string, txid: string): Promise<string> {
  const { signature } = await ctx.wallet.createSignature({
    data: Utils.toArray(withdrawProofMessage(ref, txid), 'utf8'),
    protocolID: WITHDRAW_SIGN_PROTOCOL,
    keyID: WITHDRAW_SIGN_KEY_ID,
    counterparty: 'anyone',
  });
  return Utils.toHex(signature);
}
