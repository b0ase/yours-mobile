/**
 * MNEE sends: what MNEE's server says is checked before anything is signed.
 *
 * sendMnee (@1sat/actions) and the old-address sweep take the token id, the co-signer, the fee, the coins and their
 * source transactions from MNEE's API at that moment. What can be checked here is: the token id is fixed; a source
 * transaction's id is the hash of its bytes, so the coins being spent say for themselves whose they are, how much they
 * hold and which co-signer locks them. What can't be checked is who MNEE wants its fee paid to: the amount is capped,
 * and shown (with the address) on the send sheet.
 */
import { sendMnee, type OneSatContext } from '@1sat/actions';
import { Cosign, Inscription } from '@1sat/templates';
import { MneeClient, type MneeConfig, type MneeUtxo } from '@1sat/client';
import { Transaction, Utils } from '@bsv/sdk';
import { MNEE_TOKEN_ID } from '../mobile/wallet/holdersRoom';

/** MNEE's co-signing key and fee address as published (@mnee/ts-sdk). MNEE may change them, so they are not fixed. */
export const MNEE_APPROVER = '020a177d6a5e6f3a8689acd2e313bd1cf0dcf5a243d1cc67b7218602aee9e04b2f';
export const MNEE_FEE_ADDRESS = '19Vq2TV8aVhFNLQkhDMdnEQ7zT96x6F3PK';

/** Atomic units (5 decimals): 100_000 = 1 MNEE. No fee is ever paid above this, shown or not. */
export const MAX_MNEE_FEE_ATOMIC = 100_000;
/** A fee nobody was shown: at most the larger of 0.01 MNEE and 1% of the amount, and never above 1 MNEE. */
export const mneeFeeOk = (amount: number, fee: number): boolean =>
  Number.isSafeInteger(fee) &&
  fee >= 0 &&
  fee <= MAX_MNEE_FEE_ATOMIC &&
  fee <= Math.max(1_000, Math.floor(amount / 100));

export const MNEE_WRONG_TOKEN = "MNEE's server named a different token. Nothing was sent.";
export const MNEE_WRONG_COIN =
  "MNEE's server gave details of a coin that don't match the coin itself. Nothing was sent.";
export const MNEE_NEW_COSIGNER =
  "MNEE's server named a different MNEE key from the one your coins use. Nothing was sent.";
export const MNEE_FEE_CHANGED = "MNEE's fee changed since you confirmed. Nothing was sent. Review and try again.";
export const MNEE_FEE_NOT_SHOWN = 'MNEE’s fee wasn’t shown. Nothing was sent.';
export const mneeFeeTooHigh = (fee: number) =>
  `MNEE asked for a fee of ${fee / 100_000} MNEE, which is too high. Nothing was sent.`;

/** The config, only if it is for MNEE itself. */
export function checkedMneeConfig(config: MneeConfig): MneeConfig {
  if (config?.tokenId !== MNEE_TOKEN_ID) throw new Error(MNEE_WRONG_TOKEN);
  return config;
}

const feeFor = (config: MneeConfig, atomic: number): number | undefined =>
  config.fees.find((f) => atomic >= f.min && atomic <= f.max)?.fee;

/** What the person sees and agrees to on the send sheet. */
export type MneeFee = { fee: number; feeAddress: string; approver: string };

/** The fee MNEE asks for this amount (MNEE, decimal), for the sheet. Throws when it can't be right. */
export async function mneeFeeQuote(client: Pick<MneeClient, 'getConfig'>, amount: number): Promise<MneeFee> {
  const config = checkedMneeConfig(await client.getConfig());
  const fee = feeFor(config, MneeClient.toAtomicAmount(amount));
  if (fee === undefined) throw new Error('MNEE gave no fee for this amount. Try again later.');
  if (!Number.isSafeInteger(fee) || fee < 0 || fee > MAX_MNEE_FEE_ATOMIC) throw new Error(mneeFeeTooHigh(fee));
  return { fee, feeAddress: config.feeAddress, approver: config.approver };
}

/** The sheet's lines for it, plain: the fee and who gets it, and anything we don't recognise. */
export function mneeFeeLines(q: MneeFee): { address: string; amount: string }[] {
  const lines: { address: string; amount: string }[] = [];
  if (q.fee > 0)
    lines.push({
      address:
        q.feeAddress === MNEE_FEE_ADDRESS
          ? 'MNEE’s fee'
          : `MNEE’s fee, to an address we don’t know: ${q.feeAddress.slice(0, 8)}…${q.feeAddress.slice(-6)}`,
      amount: `$${q.fee / 100_000} MNEE`,
    });
  if (q.approver !== MNEE_APPROVER)
    lines.push({
      address:
        'MNEE approves every payment with its own key, and its server now names a key we don’t know. The money you send, and your change, could only move again with that key. If MNEE hasn’t announced a change, press Cancel.',
      amount: 'Check',
    });
  return lines;
}

/** The coin at `vout` of `tx`, read from its own script: owner, co-signer, token and amount. */
function readCoin(tx: Transaction, vout: number) {
  const script = tx.outputs[vout]?.lockingScript;
  const lock = script ? Cosign.decode(script) : null;
  const body = script ? Inscription.decode(script)?.file?.content : undefined;
  if (!lock || !body) return null;
  try {
    const j = JSON.parse(Utils.toUTF8(Array.from(body))) as { op?: string; id?: string; amt?: string };
    const id = j.op === 'deploy+mint' ? `${tx.id('hex')}_${vout}` : j.id;
    return { owner: lock.address, cosigner: lock.cosigner, id, amount: Number(j.amt) };
  } catch {
    return null;
  }
}

/**
 * Checks a source transaction MNEE's server returned for `coins` (all from that txid): it is the one asked for, and
 * each coin is MNEE of the stated amount and owner. Returns the co-signers the coins themselves are locked with.
 */
export function checkMneeSource(rawHex: string, txid: string, coins: Pick<MneeUtxo, 'vout' | 'owners' | 'data'>[]) {
  let tx: Transaction;
  try {
    tx = Transaction.fromHex(rawHex);
  } catch {
    throw new Error(MNEE_WRONG_COIN);
  }
  if (tx.id('hex') !== txid.toLowerCase()) throw new Error(MNEE_WRONG_COIN);
  return coins.map((c) => {
    const real = readCoin(tx, c.vout);
    if (
      !real ||
      real.id !== MNEE_TOKEN_ID ||
      real.owner !== c.owners?.[0] ||
      !Number.isSafeInteger(real.amount) ||
      real.amount !== c.data.bsv21?.amt
    )
      throw new Error(MNEE_WRONG_COIN);
    return real.cosigner;
  });
}

type SendInput = Parameters<typeof sendMnee.execute>[1];

/**
 * sendMnee with every answer from MNEE's server checked (above). `confirmed` is what the send sheet showed: nothing
 * else may be paid. `null` when nobody was shown one (a call paid by the minute): the fee must be ordinary (mneeFeeOk)
 * and the co-signer the published one or the one the coins already have. Refusals come back as { error }, like
 * sendMnee's own.
 */
export const guardedSendMnee = {
  async execute(ctx: OneSatContext, input: SendInput, confirmed: MneeFee | null) {
    if (confirmed === undefined) return { error: MNEE_FEE_NOT_SHOWN };
    const client = ctx.services?.mnee;
    if (!client) return sendMnee.execute(ctx, input);
    const total = MneeClient.toAtomicAmount(input.recipients.reduce((n, r) => n + r.amount, 0));
    let approver = '';
    const coins = new Map<string, MneeUtxo[]>();
    const checked: Pick<MneeClient, 'getConfig' | 'getAllUtxos' | 'fetchRawTx' | 'submitRawTx' | 'getTxStatus'> = {
      getConfig: async () => {
        const config = checkedMneeConfig(await client.getConfig());
        const fee = feeFor(config, total) ?? 0;
        if (confirmed) {
          if (
            fee > confirmed.fee ||
            (fee > 0 && config.feeAddress !== confirmed.feeAddress) ||
            config.approver !== confirmed.approver
          )
            throw new Error(MNEE_FEE_CHANGED);
        } else if (!mneeFeeOk(total, fee)) throw new Error(mneeFeeTooHigh(fee));
        approver = config.approver;
        return config;
      },
      getAllUtxos: async (addresses) => {
        const all = await client.getAllUtxos(addresses);
        for (const u of all) coins.set(u.txid, [...(coins.get(u.txid) ?? []), u]);
        return all;
      },
      fetchRawTx: async (txid) => {
        const raw = await client.fetchRawTx(txid);
        if (!raw) return raw;
        const cosigners = checkMneeSource(raw, txid, coins.get(txid) ?? []);
        if (approver !== MNEE_APPROVER && !confirmed && !cosigners.every((c) => c === approver))
          throw new Error(MNEE_NEW_COSIGNER);
        return raw;
      },
      submitRawTx: (...a) => client.submitRawTx(...a),
      getTxStatus: (id) => client.getTxStatus(id),
    };
    const services = { mnee: checked } as unknown as OneSatContext['services'];
    return sendMnee.execute({ ...ctx, services }, input);
  },
};
