/**
 * A business refund, from the owner's own wallet or the room's agent account (bit-sign PR 907, lib/order-money.ts).
 *
 * ⚠ The server's record is what stops money going out twice. The wallet:
 *   1. RESERVES the refund on the server first (refund_reserve). No reservation, no send. The server allows one open
 *      refund per order, so a second device, a retry or a double tap is refused there.
 *   2. Sends EXACTLY what the reservation returned (address, sats, OP_RETURN), re-checked here first.
 *   3. Reports what happened: the txid (refund_submitted), then refund_confirmed a few times (the server checks the
 *      chain; it's fine if it stays submitted). Nothing went out → refund_cancel. Can't tell → refund_unknown, and no
 *      second send is ever offered for it.
 * The device note (sentOnce.ts) stays as a local cache: it holds the txid until the server has it.
 * An older server (no refund records) gets today's one-step flow: send, then record the txid.
 */
import type { BchatClient } from './api';
import {
  type OrderRefund,
  type OrderRow,
  type RefundPay,
  type ReserveReply,
  isOldServerRefusal,
  recordRefund,
  recordWithRetry,
  refundCancel,
  refundConfirmed,
  refundData,
  refundSubmitted,
  refundUnknown,
  reserveRefund,
} from './businessAgent';
import { sentKey, sentLedger } from './sentOnce';

/** What a send did. `notSent`: provably nothing went out. `unknown`: it may have reached the network. */
export type RefundSendOutcome = { sent: string } | { notSent: string } | { unknown: string; txid?: string };
export type RefundSender = (pay: RefundPay) => Promise<RefundSendOutcome>;

export type RefundResult =
  | { state: 'confirmed'; txid: string }
  /** Sent and saved; the network hasn't shown it yet. */
  | { state: 'submitted'; txid: string }
  /** Sent, but the server didn't take the txid: the device keeps it, a later tap retries saving (never resends). */
  | { state: 'unsaved'; txid: string }
  /** It may have gone out. The server keeps the refund open, so no second refund can start. */
  | { state: 'unknown'; txid?: string }
  /** The old one-step refund (older server): sent and recorded, or sent and not yet recorded. */
  | { state: 'legacy'; txid: string; saved: boolean };

type Ledger = Pick<typeof sentLedger, 'held' | 'begin' | 'sent' | 'clear'>;

export interface RefundDeps {
  client: BchatClient;
  ticker: string;
  send: RefundSender;
  ledger?: Ledger;
  /** refund_confirmed tries (waits confirmWaitMs, 2×, …) and save retries. */
  confirmTries?: number;
  confirmWaitMs?: number;
  saveTries?: number;
  saveWaitMs?: number;
}

const P2PKH = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The wallet's outputs for a refund: the customer, then the refund reference. */
export const refundRequests = (p: Pick<RefundPay, 'address' | 'sats' | 'data'>) => [
  { address: p.address, satoshis: p.sats },
  { satoshis: 0, data: p.data },
];

/**
 * Defence in depth: send only a reservation that is exactly what was asked. The amount is the one requested, the
 * address is the reserved one (and the payer's, for the order's own refund), the data is this order's refund reference.
 */
export const checkRefundPay = (
  r: ReserveReply | null | undefined,
  orderId: string,
  sats: number,
  payer?: string | null,
): { ok: true; pay: RefundPay; refundId: string } | { ok: false; why: string; refundId?: string } => {
  const refundId = r?.refund && UUID.test(String(r.refund.id)) ? String(r.refund.id) : undefined;
  if (!r?.refund || !refundId || !r.pay) return { ok: false, why: 'The server did not reserve the refund', refundId };
  const p = r.pay;
  if (!P2PKH.test(p.address) || p.address !== r.refund.refund_to || (payer && p.address !== payer))
    return { ok: false, why: 'The refund address looks wrong; not refunding', refundId };
  if (!Number.isSafeInteger(p.sats) || p.sats <= 0 || p.sats !== sats || Number(r.refund.sats) !== sats)
    return { ok: false, why: 'The refund amount does not match; not refunding', refundId };
  const want = refundData(orderId);
  if (!Array.isArray(p.data) || p.data.length !== 1 || p.data[0] !== want[0])
    return { ok: false, why: 'The refund reference is wrong; not refunding', refundId };
  return { ok: true, pay: { address: p.address, sats: p.sats, data: want, reference: p.reference }, refundId };
};

/** A server call that should land: a few tries. */
const settle = (d: RefundDeps, fn: () => Promise<unknown>) =>
  recordWithRetry(fn, d.saveTries ?? 4, d.saveWaitMs ?? 1500);

/** refund_confirmed a few times; false while the network hasn't shown it (the refund stays submitted). */
const confirm = async (d: RefundDeps, orderId: string, refundId: string, txid?: string) => {
  const tries = d.confirmTries ?? 3;
  const wait = d.confirmWaitMs ?? 2000;
  for (let i = 0; i < tries; i++) {
    try {
      await refundConfirmed(d.client, d.ticker, orderId, refundId, txid);
      return true;
    } catch {
      if (i < tries - 1) await sleep(wait * (i + 1));
    }
  }
  return false;
};

/** After the txid is known: save it, then ask the server to check the chain. */
const afterSent = async (d: RefundDeps, orderId: string, refundId: string, txid: string): Promise<RefundResult> => {
  const ledger = d.ledger ?? sentLedger;
  const key = sentKey('refund', d.ticker, orderId);
  ledger.sent(key, txid);
  if (!(await settle(d, () => refundSubmitted(d.client, d.ticker, orderId, refundId, txid))))
    return { state: 'unsaved', txid };
  ledger.clear(key); // the server has the txid now
  return (await confirm(d, orderId, refundId)) ? { state: 'confirmed', txid } : { state: 'submitted', txid };
};

/**
 * Reserve, send exactly the reservation, report. Throws (with nothing sent) when the reservation is refused or the
 * send provably did not go out. null = an older server: nothing reserved or sent, run the old flow.
 */
export async function reservedRefund(
  d: RefundDeps,
  order: Pick<OrderRow, 'id' | 'refund_to'>,
  sats: number,
  surplusTxid?: string,
): Promise<RefundResult | null> {
  const ledger = d.ledger ?? sentLedger;
  const key = sentKey('refund', d.ticker, order.id);
  ledger.begin(key); // refuses while this device already has a refund going out for the order
  let reply: ReserveReply;
  try {
    reply = await reserveRefund(d.client, d.ticker, order.id, sats, surplusTxid);
  } catch (e) {
    ledger.clear(key); // nothing reserved, nothing sent
    if (isOldServerRefusal(e)) return null;
    throw e;
  }
  const c = checkRefundPay(reply, order.id, sats, surplusTxid ? null : order.refund_to);
  if (!c.ok) {
    ledger.clear(key);
    if (c.refundId) {
      const id = c.refundId;
      await settle(d, () => refundCancel(d.client, d.ticker, order.id, id));
    }
    throw new Error(c.why);
  }
  let out: RefundSendOutcome;
  try {
    out = await d.send(c.pay);
  } catch (e) {
    out = { unknown: errText(e) }; // a throw can't tell whether it was broadcast
  }
  if ('sent' in out) return afterSent(d, order.id, c.refundId, out.sent);
  if ('notSent' in out) {
    ledger.clear(key);
    await settle(d, () => refundCancel(d.client, d.ticker, order.id, c.refundId));
    throw new Error(out.notSent || 'Refund failed');
  }
  // It may have gone out: the refund stays open on the server (no second refund), the device keeps any txid.
  if (out.txid) ledger.sent(key, out.txid);
  await settle(d, () => refundUnknown(d.client, d.ticker, order.id, c.refundId));
  if (out.txid && (await confirm(d, order.id, c.refundId, out.txid))) {
    ledger.clear(key);
    return { state: 'confirmed', txid: out.txid };
  }
  return { state: 'unknown', txid: out.txid };
}

/**
 * A refund already open on the server (this device or another): never sends. Saves a txid this device kept, or asks
 * the server to check the chain again.
 */
export async function resumeRefund(
  d: RefundDeps,
  orderId: string,
  open: OrderRefund,
): Promise<RefundResult | { state: 'reserved' }> {
  const ledger = d.ledger ?? sentLedger;
  const key = sentKey('refund', d.ticker, orderId);
  const held = ledger.held(key);
  const local = held && 'txid' in held ? held.txid : undefined;
  if (open.status === 'reserved') {
    // Sent here but the txid didn't reach the server: save it now. Otherwise it may be going out elsewhere.
    return local ? afterSent(d, orderId, open.id, local) : { state: 'reserved' };
  }
  const txid = open.txid || local;
  if (!txid) return { state: 'unknown' };
  if (await confirm(d, orderId, open.id, open.txid ? undefined : txid)) {
    ledger.clear(key);
    return { state: 'confirmed', txid };
  }
  return open.status === 'unknown' ? { state: 'unknown', txid } : { state: 'submitted', txid };
}

/** The old one-step refund (older servers): send, then record the txid. The device note stops a second send. */
export async function legacyRefund(
  d: RefundDeps,
  orderId: string,
  spec: { address: string; data: string[]; sats: number },
): Promise<RefundResult> {
  const ledger = d.ledger ?? sentLedger;
  const key = sentKey('refund', d.ticker, orderId);
  ledger.begin(key);
  let out: RefundSendOutcome;
  try {
    out = await d.send({ address: spec.address, sats: spec.sats, data: spec.data });
  } catch (e) {
    out = { unknown: errText(e) };
  }
  if ('notSent' in out) {
    ledger.clear(key);
    throw new Error(out.notSent || 'Refund failed');
  }
  if ('unknown' in out) {
    if (out.txid) ledger.sent(key, out.txid); // else the in-flight note holds a second send off for a while
    return { state: 'unknown', txid: out.txid };
  }
  return legacySave(d, orderId, out.sent);
}

/** Record an old-style refund txid (a send that went out before its record landed). */
export async function legacySave(d: RefundDeps, orderId: string, txid: string): Promise<RefundResult> {
  const ledger = d.ledger ?? sentLedger;
  const key = sentKey('refund', d.ticker, orderId);
  ledger.sent(key, txid);
  const saved = await settle(d, () => recordRefund(d.client, d.ticker, orderId, txid));
  if (saved) ledger.clear(key);
  return { state: 'legacy', txid, saved };
}

/** One line for the owner after a refund step. */
export const refundResultText = (r: RefundResult | { state: 'reserved' }, who: string) => {
  switch (r.state) {
    case 'confirmed':
      return `Refunded $${who}`;
    case 'submitted':
      return 'Refund sent, waiting for the network';
    case 'unsaved':
      return 'Refund sent; saving it failed. Tap Retry saving on the order.';
    case 'unknown':
      return 'Refund may have gone out — checking';
    case 'reserved':
      return 'A refund for this order is already in progress.';
    case 'legacy':
      return r.saved ? `Refunded $${who}` : 'Refund sent; saving it failed. Tap Retry saving on the order.';
  }
};
export const refundResultOk = (r: RefundResult | { state: 'reserved' }) =>
  r.state === 'confirmed' || r.state === 'submitted' || (r.state === 'legacy' && r.saved);
