/**
 * Pay one drop's pickups (contract §4): one transaction, one BSV-21 output of `amountRaw` per voucher to the picker's
 * owner-signed ordinals address. It is the holder-drop / Send token path (HolderDropSheet sendAll): the token's
 * overlay fee is checked against the token's own fee address and capped (cappedOverlayFee), the wallet is wrapped so
 * no output other than the confirmed fee can pay sats (withTokenSendGuard), and guardedSendBsv21 sends.
 */
import { P2PKH } from '@bsv/sdk';
import type { Bsv21Balance, OneSatContext } from '@1sat/actions';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';
import { bsv21ErrorMessage } from '../../utils/bsv21SendErrors';
import { getErrorMessage } from '../../utils/tools';
import { provenNotSent, watchSend, type NotSentProof } from '../../services/notSent';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { normTokenId } from '../holderDrop/holderDrop';
import { cappedOverlayFee, withTokenSendGuard } from '../wallet/send/tokenFee';
import { batchTotal, type Batch } from './voucher';

export type PayResult =
  /** Sent: report it. */
  | { kind: 'paid'; txid: string }
  /** Not sent, with the proof: nothing to report, the vouchers stay pending. */
  | { kind: 'refused'; message: string; proof: NotSentProof }
  /** The send threw or failed in a way that may come after the broadcast: hold the vouchers, check History. */
  | { kind: 'uncertain'; message: string };

export const cantFund = (sym: string) =>
  `Not enough ${sym || 'tokens'} in this wallet to pay these pickups. Nothing was sent.`;

/** sendBsv21 answers that mean nothing was signed or broadcast. */
const NOT_SENT = new Set([
  'no-recipients',
  'amount-must-be-positive',
  'recipient-missing-destination',
  'services-required',
  'token-not-found',
  'token-not-active',
  'overlay-validation-failed',
  'insufficient-tokens',
  'insufficient-valid-tokens',
  'tokens-queued',
  'no-beef-available',
]);
const INSUFFICIENT = new Set(['insufficient-tokens', 'insufficient-valid-tokens']);

/** Whether a returned send error reads as "nothing went out". Only picks the words: payBatch needs the proof too. */
export const sendErrorNotSent = (error: string) => NOT_SENT.has(error) || /nothing was sent/i.test(error);

export type PayDeps = {
  balances: () => Promise<Pick<Bsv21Balance, 'id' | 'all'>[]>;
  feeDetails: (tokenId: string) => Promise<{ fee_address?: unknown; fee_per_output?: unknown }>;
  send: (
    wallet: OneSatContext['wallet'],
    input: { tokenId: string; recipients: { amount: bigint; destination: { address: string } }[] },
  ) => Promise<{ txid?: string; error?: string }>;
  wallet: OneSatContext['wallet'];
};

/** The real dependencies for a wallet context. */
export const payDepsFor = (ctx: OneSatContext): PayDeps => ({
  balances: () => heldBsv21Balances(ctx),
  feeDetails: async (tokenId) => {
    const bsv21 = ctx.services?.bsv21;
    if (!bsv21) throw new Error('Token details are unavailable.');
    const d = await bsv21.getTokenDetails(tokenId, { fresh: true });
    return { fee_address: d.status?.fee_address, fee_per_output: d.status?.fee_per_output };
  },
  send: (wallet, input) => guardedSendBsv21.execute({ ...ctx, wallet }, input),
  wallet: ctx.wallet,
});

/** Raw units of `tokenId` this wallet holds (confirmed + pending), Quarantine excluded. */
export const heldRaw = (balances: Pick<Bsv21Balance, 'id' | 'all'>[], tokenId: string) => {
  const b = balances.find((x) => normTokenId(x.id) === tokenId);
  return b ? b.all.confirmed + b.all.pending : 0n;
};

/** The most this batch can pay the token indexer, or null when it charges nothing. Throws on a wrong fee. */
export const batchFee = (tokenId: string, d: { fee_address?: unknown; fee_per_output?: unknown }, outputs: number) =>
  // One charge per picker output plus one for token change (maxOverlayFee).
  cappedOverlayFee(tokenId, d.fee_address, d.fee_per_output, outputs + 1);

const notSent = (m: string) => (/nothing was sent/i.test(m) ? m : `${m.replace(/\.?\s*$/, '.')} Nothing was sent.`);

export const payBatch = async (deps: PayDeps, batch: Batch): Promise<PayResult> => {
  const { drop, vouchers } = batch;
  const watched = watchSend({ wallet: deps.wallet });
  /** `message` when it is proven that nothing went out, else held as uncertain. */
  const refused = (message: string): PayResult => {
    const proof = provenNotSent({ by: 'watch', watch: watched.watch });
    return proof ? { kind: 'refused', message, proof } : { kind: 'uncertain', message };
  };
  if (!vouchers.length) return refused('No pickups to pay.');
  let fee;
  try {
    if (heldRaw(await deps.balances(), drop.tokenId) < batchTotal(vouchers)) return refused(cantFund(drop.sym));
    fee = batchFee(drop.tokenId, await deps.feeDetails(drop.tokenId), vouchers.length);
  } catch (e) {
    return refused(notSent(getErrorMessage(e)));
  }
  const wallet = withTokenSendGuard(
    watched.ctx.wallet,
    fee ? { feeScript: new P2PKH().lock(fee.address).toHex(), maxSats: fee.sats } : null,
    drop.tokenId,
  );
  try {
    const res = await deps.send(wallet, {
      tokenId: drop.tokenId,
      recipients: vouchers.map((v) => ({ amount: BigInt(v.amountRaw), destination: { address: v.pickerAddress } })),
    });
    if (res.txid && !res.error) return { kind: 'paid', txid: res.txid };
    const error = res.error ?? 'unknown-error';
    if (INSUFFICIENT.has(error)) return refused(cantFund(drop.sym));
    if (sendErrorNotSent(error)) return refused(notSent(bsv21ErrorMessage(error, drop.sym) ?? getErrorMessage(error)));
    return { kind: 'uncertain', message: getErrorMessage(error) };
  } catch (e) {
    return { kind: 'uncertain', message: getErrorMessage(e) };
  }
};
