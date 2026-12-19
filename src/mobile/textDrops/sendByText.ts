/**
 * Send by text, the money steps: check → pay a seed-derived one-time key → ask bit-sign to text the link → if the
 * server refuses after the payment, take the money straight back with the same key. Collect and take-back sweep with
 * the existing one-time-key sweep (chat/xInvites.ts sweepInvite).
 */
import { Utils } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { sendBsv } from '../../utils/guardedSendBsv';
import { sweepInvite } from '../chat/xInvites';
import {
  findDropKey,
  keyMatches,
  loadNextIndex,
  mayTakeBack,
  nextDropKey,
  saveNextIndex,
  sendBody,
  type MyDrop,
  type PublicDrop,
  type TextDropsApi,
} from './textDrops';

export type SendResult =
  | { ok: true; code: string; to: string }
  | { ok: false; message: string; tookBack: boolean; stuck?: { address: string; txid: string } };

export async function sendByText(
  ctx: OneSatContext,
  api: TextDropsApi,
  identity: string,
  to: string,
  amountSats: number,
  onStep: (s: string) => void = () => undefined,
): Promise<SendResult> {
  onStep('Checking…');
  await api.check(to, amountSats);
  // Fail closed: without the list of this sender's texts we can't rule out reusing a key, so nothing is paid.
  const mine = await api.mine();
  const used = new Set(mine.drops.map((d) => d.funded_address));
  const start = Math.max(loadNextIndex(identity), 0);
  // Skips addresses in that list AND any with history on chain; throws (nothing paid) if the chain can't be asked.
  const { n, key, address } = await nextDropKey(ctx.wallet, start, used);
  // The server has the last word: it refuses an address any earlier text used (and a unique index backs that up).
  await api.check(to, amountSats, address);
  // Move the hint on before paying, so a crash after the payment never hands the same key to the next text.
  saveNextIndex(identity, n + 1);

  onStep('Paying…');
  const paid = await sendBsv.execute(ctx, { requests: [{ address, satoshis: amountSats }] });
  if (paid.error || !paid.txid || !paid.tx) throw new Error(String(paid.error ?? 'Payment failed'));
  const txid = paid.txid;
  const wif = key.toWif();

  onStep('Sending the text…');
  try {
    const body = sendBody({
      to,
      fundedAddress: address,
      fundingTxid: txid,
      beef: Utils.toHex(paid.tx),
      amountSats,
      wif,
    });
    const r = (await api.send(body)) as { code?: unknown; to?: unknown };
    return { ok: true, code: String(r.code ?? ''), to: String(r.to ?? '') };
  } catch (e) {
    const message = (e as { data?: { message?: unknown } })?.data?.message;
    const text = typeof message === 'string' && message ? message : e instanceof Error ? e.message : String(e);
    // The text did not go out (the server answers reclaim_now: true). Take the money back now. A network error
    // means we can't tell, so we take it back too: if a text did go out, its link then says "already collected".
    onStep('Taking the money back…');
    try {
      await sweepInvite(ctx, wif, txid);
      return { ok: false, message: text, tookBack: true };
    } catch {
      return { ok: false, message: text, tookBack: false, stuck: { address, txid } };
    }
  }
}

/** Take back one of this wallet's texts: re-derive its key from the seed and sweep it home. */
export async function takeBack(ctx: OneSatContext, api: TextDropsApi, identity: string, d: MyDrop): Promise<string> {
  if (!mayTakeBack(d)) throw new Error('This text can be taken back once it expires.');
  const upto = Math.max(loadNextIndex(identity) + 50, 200);
  const key = await findDropKey(ctx.wallet, d.funded_address, upto);
  if (!key) throw new Error('This wallet did not send that text.');
  const r = await sweepInvite(ctx, key.toWif(), d.funding_txid);
  const sweep = r.satsTxid ?? r.tokenTxid ?? '';
  if (sweep) await api.reclaimed(d.code, sweep).catch(() => undefined);
  return sweep;
}

/** Collect a text into this wallet. The key is checked against the recorded address before anything is swept. */
export async function collect(ctx: OneSatContext, api: TextDropsApi, code: string, wif: string, drop: PublicDrop) {
  if (!keyMatches(wif, drop.funded_address))
    throw new Error('This link does not match its payment. Ask the sender to send it again.');
  const r = await sweepInvite(ctx, wif, drop.funding_txid);
  const sweep = r.satsTxid ?? r.tokenTxid ?? '';
  if (sweep) await api.claimed(code, sweep).catch(() => undefined);
  return sweep;
}
