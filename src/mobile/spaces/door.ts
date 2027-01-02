/**
 * Pay at the door (docs/BSPACES-PLAN.md Phase 3, the no-server version, 9 Oct 2026).
 *
 * A ticketed Space admits holders of its BSV-21 ticket. Listeners can't buy one in the Market (OrdLock listing is
 * off upstream), so they pay the door price straight to the host and the HOST'S OWN WALLET sends them a ticket:
 *
 *   listener: BRC-29 payment to the host's identity key (a fresh key only the host can derive, so never a
 *             platform address) + a `spacedoor` message to the host's message box carrying the payment's BEEF.
 *   host:     while hosting, reads `spacedoor`, checks the payment (txid, amount, paid to me, fresh, not seen),
 *             accepts it, sends `amount` ticket tokens to the listener's ordinals address, replies on
 *             `spacedoor_reply`. bit-sign then lets the listener in because they hold the ticket.
 *
 * No server custody and no new server secrets: the relay is the bMail message box. One admission per payment:
 * the wallet records what each payment was taken in for (bmail/client.ts verifyPostage: labels on the payment's
 * transaction, so every device of the host has the record once synced), and a ticket is sent only by the check that
 * took the payment in for this very request. This device's `DoorLedger` (by payment txid) keeps what it sent. A
 * payment the host was half-way through sending a ticket for when the app stopped, or that another device of the
 * host took in, is never sent a ticket automatically: it shows as "check by hand".
 *
 * Tickets are access passes (docs/TICKETS.md): the copy says "ticket" and "entry", never investment words.
 */
import type { WalletInterface } from '@bsv/sdk';
import { MessageBoxClient } from '@bsv/message-box-client';
import { trackOwnAuthFetch } from '../../services/ownBackendKeys';
import {
  bmailHost,
  noteStamp,
  payPostage,
  RECHECK_EVERY_MS,
  stampNet,
  verifyPostage,
  type StampCheck,
  type StampNet,
} from '../bmail/client';
import { newMessageId, parsePostage, type Envelope, type Postage } from '../bmail/envelope';

export const DOOR_BOX = 'spacedoor';
export const DOOR_REPLY_BOX = 'spacedoor_reply';
/** Default door price when the room sets none: one US cent. */
export const DOOR_DEFAULT_USD = 0.01;
/** Accept a payment down to this share of the price at the host's rate (the two phones' BSV rates differ a little). */
export const DOOR_RATE_SLACK = 0.8;
/** A door request older than this is refused (the listener asks again). */
export const DOOR_MAX_AGE_MS = 6 * 60 * 60_000;
const FUTURE_SKEW_MS = 10 * 60_000;

const KEY_RE = /^0[23][0-9a-f]{64}$/;
const ADDR_RE = /^1[1-9A-HJ-NP-Za-km-z]{24,40}$/;
const TICKER_RE = /^[A-Za-z0-9_-]{1,32}$/;

export type DoorRequest = {
  t: 'spacedoor';
  v: 1;
  id: string;
  /** Payer identity key (must equal the relay-authenticated sender). */
  from: string;
  /** Host identity key. */
  to: string;
  ticker: string;
  /** Where the ticket goes: the payer's ordinals address. */
  ordAddress: string;
  /** Price the payer was shown, in USD (informational; the host checks against its own price). */
  usd: number;
  at: number;
  payment: Postage;
};

export type DoorReply = {
  t: 'spacedoor_reply';
  v: 1;
  id: string;
  txid: string;
  ok: boolean;
  ticketTxid?: string;
  note?: string;
};

const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const fromJson = (raw: unknown): Record<string, unknown> | null => {
  if (typeof raw === 'string') {
    try {
      return obj(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return obj(raw);
};

export const parseDoorRequest = (raw: unknown): DoorRequest | null => {
  const r = fromJson(raw);
  if (!r || r.t !== 'spacedoor' || r.v !== 1) return null;
  const payment = parsePostage(r.payment);
  const from = typeof r.from === 'string' ? r.from.toLowerCase() : '';
  const to = typeof r.to === 'string' ? r.to.toLowerCase() : '';
  if (
    !payment ||
    typeof r.id !== 'string' ||
    !/^[0-9a-f]{32}$/.test(r.id) ||
    !KEY_RE.test(from) ||
    !KEY_RE.test(to) ||
    from === to ||
    typeof r.ticker !== 'string' ||
    !TICKER_RE.test(r.ticker) ||
    typeof r.ordAddress !== 'string' ||
    !ADDR_RE.test(r.ordAddress) ||
    typeof r.usd !== 'number' ||
    !Number.isFinite(r.usd) ||
    r.usd < 0 ||
    typeof r.at !== 'number' ||
    !Number.isFinite(r.at)
  )
    return null;
  return {
    t: 'spacedoor',
    v: 1,
    id: r.id,
    from,
    to,
    ticker: r.ticker.toUpperCase(),
    ordAddress: r.ordAddress,
    usd: r.usd,
    at: r.at,
    payment,
  };
};

export const parseDoorReply = (raw: unknown): DoorReply | null => {
  const r = fromJson(raw);
  if (!r || r.t !== 'spacedoor_reply' || typeof r.id !== 'string' || typeof r.txid !== 'string') return null;
  return {
    t: 'spacedoor_reply',
    v: 1,
    id: r.id,
    txid: r.txid,
    ok: r.ok === true,
    ticketTxid: typeof r.ticketTxid === 'string' && /^[0-9a-f]{64}$/i.test(r.ticketTxid) ? r.ticketTxid : undefined,
    note: typeof r.note === 'string' ? r.note.slice(0, 200) : undefined,
  };
};

/** The door price in USD: the room's ticket price when bit-sign gives one, else 1¢. */
export const doorPriceUsd = (entryUsd: number | null | undefined): number =>
  typeof entryUsd === 'number' && Number.isFinite(entryUsd) && entryUsd > 0 ? entryUsd : DOOR_DEFAULT_USD;

/** Fewest sats the host accepts for `priceSats` (price at the host's rate, less the rate slack). */
export const minAcceptSats = (priceSats: number) => Math.max(1, Math.floor(priceSats * DOOR_RATE_SLACK));

// ── the host's ledger: one admission per payment txid ──

export type LedgerEntry = {
  /** 'sending' is written BEFORE the ticket transfer, so a crash mid-send is never retried blindly. */
  status: 'sending' | 'sent' | 'refused';
  ticker: string;
  payer: string;
  at: number;
  ticketTxid?: string;
  note?: string;
  /** The payment was not in a block when the ticket went out: when it was last looked up (confirmPayments). */
  confirming?: number;
  /** When a look first found the network without the payment. */
  doubt?: number;
  /** The network dropped the payment after the ticket was sent (replaced or never mined): shown to the host. */
  dropped?: true;
};
export type DoorLedger = Record<string, LedgerEntry>;

export const DOOR_NOT_KEPT = 'This device has no room to record the ticket, so it was not sent. Free some space.';
const ledgerKey = (hostKey: string) => `bwx.spacedoor.${hostKey}`;
export const loadLedger = (hostKey: string): DoorLedger => {
  try {
    const j = JSON.parse(localStorage.getItem(ledgerKey(hostKey)) ?? 'null') as DoorLedger | null;
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
};
/** True when it is really kept: a full storage can refuse it, and then only this session would know. */
export const saveLedger = (hostKey: string, l: DoorLedger): boolean => {
  const text = JSON.stringify(l);
  try {
    localStorage.setItem(ledgerKey(hostKey), text);
    return localStorage.getItem(ledgerKey(hostKey)) === text;
  } catch {
    return false;
  }
};

export type DoorCheck =
  | { ok: true }
  | { ok: false; reason: string; /** keep the message to retry later (e.g. no rate yet) */ retry?: boolean };

/**
 * The pure checks before any money is touched: who sent it, which room, how fresh, seen before, and the
 * claimed amount against the price. (The payment itself is then verified against the BEEF by the wallet.)
 */
export const checkDoorRequest = (
  req: DoorRequest,
  ctx: {
    sender: string;
    hostKey: string;
    ticker: string;
    priceSats: number | null;
    ledger: DoorLedger;
    now: number;
  },
): DoorCheck => {
  if (req.from !== ctx.sender.toLowerCase()) return { ok: false, reason: 'Sender does not match the request' };
  if (req.to !== ctx.hostKey) return { ok: false, reason: 'Not addressed to this host' };
  if (req.ticker !== ctx.ticker.toUpperCase()) return { ok: false, reason: 'For another room', retry: true };
  // Only a payment a ticket was sent (or begun) for is used: a refusal says nothing about the payment itself.
  const entry = ctx.ledger[req.payment.txid];
  if (entry && entry.status !== 'refused') return { ok: false, reason: 'Payment already used' };
  if (req.at > ctx.now + FUTURE_SKEW_MS || ctx.now - req.at > DOOR_MAX_AGE_MS)
    return { ok: false, reason: 'Request expired. Ask again.' };
  if (!ctx.priceSats) return { ok: false, reason: 'No BSV price yet', retry: true };
  if (req.payment.sats < minAcceptSats(ctx.priceSats)) return { ok: false, reason: 'Paid less than the door price' };
  return { ok: true };
};

// ── wallet + message box ──

/** What the door takes from bMail and the message box. Tests swap it with setDoorSeam; production uses the real ones. */
type DoorSeam = {
  host: typeof bmailHost;
  newClient: (a: { walletClient: WalletInterface; host: string }) => MessageBoxClient;
  verifyPostage: typeof verifyPostage;
};
const realSeam: DoorSeam = { host: bmailHost, newClient: (a) => new MessageBoxClient(a), verifyPostage };
let seam: DoorSeam = realSeam;
export const setDoorSeam = (s: Partial<DoorSeam> | null) => {
  seam = s ? { ...realSeam, ...s } : realSeam;
};

const mbox = (wallet: WalletInterface) => {
  const host = seam.host();
  const client = seam.newClient({ walletClient: wallet, host });
  // Its server is the wallet's own: no site may sign in to it as the user (services/ownBackendKeys.ts). The default
  // host's key is seeded; an override host's counts once this client has connected.
  trackOwnAuthFetch('door', (client as unknown as { authFetch?: unknown }).authFetch, host);
  return client;
};

export type DoorPay = { id: string; txid: string; sats: number };

/** Listener: pay `sats` to the host's identity key and ask for a ticket. */
export const payAtDoor = async (
  wallet: WalletInterface,
  a: { me: string; hostKey: string; ticker: string; ordAddress: string; usd: number; sats: number },
): Promise<DoorPay> => {
  const me = a.me.toLowerCase();
  const hostKey = a.hostKey.toLowerCase();
  if (!KEY_RE.test(hostKey) || hostKey === me) throw new Error('This Space has no host to pay');
  if (!ADDR_RE.test(a.ordAddress)) throw new Error('Your wallet has no address for the ticket');
  if (!Number.isSafeInteger(a.sats) || a.sats <= 0) throw new Error('No door price');
  const id = newMessageId();
  const payment = await payPostage(wallet, hostKey, a.sats, id);
  const req: DoorRequest = {
    t: 'spacedoor',
    v: 1,
    id,
    from: me,
    to: hostKey,
    ticker: a.ticker.replace(/^\$/, '').toUpperCase(),
    ordAddress: a.ordAddress,
    usd: a.usd,
    at: Date.now(),
    payment,
  };
  // Keep the request locally first: if delivery fails, "Send again" reuses this payment instead of paying twice.
  savePending(me, req);
  await deliver(wallet, req);
  return { id, txid: payment.txid, sats: payment.sats };
};

const deliver = (wallet: WalletInterface, req: DoorRequest) =>
  mbox(wallet).sendMessage(
    { recipient: req.to, messageBox: DOOR_BOX, body: JSON.stringify(req), skipEncryption: true },
    seam.host(),
  );

const pendingKey = (me: string) => `bwx.spacedoor.pending.${me}`;
const savePending = (me: string, req: DoorRequest) => {
  try {
    localStorage.setItem(pendingKey(me), JSON.stringify(req));
  } catch {
    /* ignore */
  }
};
/** The listener's last paid door request (to re-send, never re-pay). */
export const loadPending = (me: string, ticker: string): DoorRequest | null => {
  try {
    const r = parseDoorRequest(localStorage.getItem(pendingKey(me.toLowerCase())));
    return r && r.ticker === ticker.replace(/^\$/, '').toUpperCase() ? r : null;
  } catch {
    return null;
  }
};
export const clearPending = (me: string) => {
  try {
    localStorage.removeItem(pendingKey(me.toLowerCase()));
  } catch {
    /* ignore */
  }
};
/** Re-send an already-paid request (delivery failed, or the host was offline and it expired from view). */
export const resendDoorRequest = (wallet: WalletInterface, req: DoorRequest) => deliver(wallet, req);

/** Listener: the host's answer to request `id`, if it has come (acknowledges what it reads). */
export const readDoorReply = async (wallet: WalletInterface, id: string): Promise<DoorReply | null> => {
  const client = mbox(wallet);
  // acceptPayments off: the client would otherwise take in any payment a message carries, unchecked.
  const msgs = await client.listMessages({ messageBox: DOOR_REPLY_BOX, host: seam.host(), acceptPayments: false });
  let found: DoorReply | null = null;
  const ack: string[] = [];
  for (const m of msgs) {
    const r = parseDoorReply(m.body);
    if (r && r.id === id) {
      found = r;
      ack.push(m.messageId);
    }
  }
  if (ack.length) await client.acknowledgeMessage({ messageIds: ack, host: seam.host() }).catch(() => undefined);
  return found;
};

/** A payment that reads as unpaid on an answer one look does not settle is refused only on a look this much later. */
export const DOOR_CONFIRM_MS = 60_000;
/** Request id → when such an answer was first given (this session only). */
const doubts = new Map<string, number>();

export type SendTicket = (a: { ordAddress: string; payer: string }) => Promise<string>;

export type DoorRound = { admitted: number; refused: number; check: number; lastNote?: string };

/**
 * Host: one pass over the door box for `ticker`. Verifies, records, sends tickets, replies, acknowledges.
 * Requests for other rooms are left in the box for that room's door.
 */
export const runDoor = async (
  wallet: WalletInterface,
  a: {
    hostKey: string;
    ticker: string;
    priceSats: number | null;
    sendTicket: SendTicket;
    now?: () => number;
    /** The network checks on the payment (tests; default: bMail's, WhatsOnChain + ARC). */
    net?: StampNet;
  },
): Promise<DoorRound> => {
  const hostKey = a.hostKey.toLowerCase();
  const client = mbox(wallet);
  // acceptPayments off: the only money taken in here is the door payment, after verifyPostage's network check.
  const msgs = await client.listMessages({ messageBox: DOOR_BOX, host: seam.host(), acceptPayments: false });
  const ledger = loadLedger(hostKey);
  const round: DoorRound = { admitted: 0, refused: 0, check: 0 };
  const now = a.now ?? Date.now;
  for (const [id, at] of doubts) if (now() - at > DOOR_MAX_AGE_MS) doubts.delete(id);
  await confirmPayments(hostKey, a.net ?? stampNet(), now()).catch(() => undefined);
  for (const m of msgs) {
    const req = parseDoorRequest(m.body);
    const done = () =>
      client.acknowledgeMessage({ messageIds: [m.messageId], host: seam.host() }).catch(() => undefined);
    if (!req) {
      await done();
      continue;
    }
    const c = checkDoorRequest(req, {
      sender: String(m.sender),
      hostKey,
      ticker: a.ticker,
      priceSats: a.priceSats,
      ledger,
      now: now(),
    });
    if (!c.ok) {
      if (c.retry) continue;
      const seen = ledger[req.payment.txid];
      // A repeat of a payment already admitted: tell the payer again (their first reply may have been missed).
      await reply(
        client,
        req,
        seen?.status === 'sent' ? { ok: true, ticketTxid: seen.ticketTxid } : { ok: false, note: c.reason },
      );
      if (!seen) round.refused++;
      round.lastNote = c.reason;
      await done();
      continue;
    }
    // A refusal is answered and cleared, and never written against the payment's txid: a request anyone can send
    // (it only has to name a txid) must not use up somebody's payment.
    const refuse = async (note: string) => {
      await reply(client, req, { ok: false, note });
      round.refused++;
      round.lastNote = note;
      doubts.delete(req.id);
      await done();
    };
    // Not settled by this look: the request stays in the box for the next pass. `pending`: the wallet or the network
    // could not answer. `confirm`: unpaid on an answer one look does not settle (bmail/client.ts StampCheck); it is
    // refused when a look at least DOOR_CONFIRM_MS later says the same.
    const wait = (v: StampCheck): boolean => {
      if (v.pending) return true;
      if (!v.confirm) return false;
      const since = doubts.get(req.id);
      if (since !== undefined && now() - since >= DOOR_CONFIRM_MS) return false;
      if (since === undefined) doubts.set(req.id, now());
      return true;
    };
    const since = doubts.get(req.id);
    if (since !== undefined && now() >= since && now() - since < DOOR_CONFIRM_MS) continue;
    // The wallet checks the BEEF: txid, output amount, and that it pays a key only I can derive. Read-only first.
    const env = { from: req.from, postage: req.payment } as Envelope;
    const look = await seam.verifyPostage(wallet, env, false);
    if (look.sats < minAcceptSats(a.priceSats ?? 0)) {
      round.lastNote = look.note ?? 'Payment not valid';
      // e.g. wallet locked: nothing was learnt about the payment, so nothing is refused or recorded.
      if (!wait(look)) await refuse(round.lastNote);
      continue;
    }
    // Then the network and the account's own record of the payment (kept in the wallet, so the host's other devices
    // have it too): paid only when the network has the transaction and the wallet took it in for this very request.
    // Never sent, double-spent, spent long ago, or taken in for a letter or another request: no ticket.
    // What the payment is for: this request, by id and by what it asks (a later request with the same id and
    // another ticket address is another use).
    const use = `door ${req.id} ${req.ticker} ${req.ordAddress}`;
    const took = await seam.verifyPostage(wallet, env, true, a.net, use);
    if (took.sats <= 0) {
      round.lastNote = took.note ?? 'Payment not accepted';
      if (!wait(took)) await refuse(round.lastNote);
      continue;
    }
    doubts.delete(req.id);
    const ticketSent = took.notes?.find((n) => /^ticket [0-9a-f]{64}$/.test(n))?.slice('ticket '.length);
    if (!took.fresh && ticketSent) {
      // The account's record says a ticket went out for this very request (on another device of the host, or on
      // this one before its data was cleared): tell the payer again, and there is nothing for the host to do.
      await reply(client, req, { ok: true, ticketTxid: ticketSent });
      round.lastNote = 'Already admitted';
      await done();
      continue;
    }
    if (!took.fresh) {
      // The wallet had taken this payment in for this request already and no ticket is on record for it (this
      // device stopped half-way, or the host's other device is sending it right now): never send one on our own.
      const note = 'Payment taken in earlier; no ticket on record';
      ledger[req.payment.txid] = { status: 'sending', ticker: req.ticker, payer: req.from, at: now(), note };
      saveLedger(hostKey, ledger);
      await reply(client, req, { ok: false, note: 'Paid. The host will send your ticket by hand.' });
      round.check++;
      round.lastNote = note;
      await done();
      continue;
    }
    ledger[req.payment.txid] = {
      status: 'sending',
      ticker: req.ticker,
      payer: req.from,
      at: now(),
      ...(took.confirming ? { confirming: now() } : {}),
    };
    const kept = saveLedger(hostKey, ledger);
    try {
      if (!kept) throw new Error(DOOR_NOT_KEPT);
      const ticketTxid = await a.sendTicket({ ordAddress: req.ordAddress, payer: req.from });
      ledger[req.payment.txid] = { ...ledger[req.payment.txid], status: 'sent', ticketTxid };
      saveLedger(hostKey, ledger);
      // On the account's record too, so the host's other devices know this request has its ticket.
      await noteStamp(wallet, env, use, `ticket ${ticketTxid}`).catch(() => undefined);
      await reply(client, req, { ok: true, ticketTxid });
      round.admitted++;
    } catch (e) {
      // Not knowing whether it went out, never send again on our own: the host checks by hand.
      const note = e instanceof Error ? e.message.slice(0, 160) : 'Ticket send failed';
      ledger[req.payment.txid] = { ...ledger[req.payment.txid], note };
      saveLedger(hostKey, ledger);
      await reply(client, req, { ok: false, note: 'Paid. The host will send your ticket by hand.' });
      round.check++;
      round.lastNote = note;
    }
    await done();
  }
  return round;
};

const reply = (client: MessageBoxClient, req: DoorRequest, r: { ok: boolean; ticketTxid?: string; note?: string }) => {
  const body: DoorReply = { t: 'spacedoor_reply', v: 1, id: req.id, txid: req.payment.txid, ...r };
  return client
    .sendMessage(
      { recipient: req.from, messageBox: DOOR_REPLY_BOX, body: JSON.stringify(body), skipEncryption: true },
      seam.host(),
    )
    .catch(() => undefined);
};

/** At most this many unconfirmed payments are looked up in one pass. */
const CONFIRM_MAX = 10;
/**
 * Payments that were not in a block when their ticket went out: one lookup each, at most every RECHECK_EVERY_MS,
 * until the payment has a confirmation. If the network no longer has it, and a second look at least
 * RECHECK_EVERY_MS later says the same, the payment was replaced or dropped after the ticket was sent: nothing can
 * be taken back, so it is recorded (`dropped`) and shown to the host (paymentsDropped).
 */
export const confirmPayments = async (hostKey: string, net: StampNet, now: number): Promise<void> => {
  if (!net.status) return;
  const due = (at: number | undefined) => at === undefined || at > now || now - at >= RECHECK_EVERY_MS;
  const todo = Object.entries(loadLedger(hostKey))
    .filter(([, e]) => e.confirming !== undefined && !e.dropped && due(e.confirming))
    .slice(0, CONFIRM_MAX);
  for (const [txid] of todo) {
    const said = await net.status(txid).catch(() => 'unclear' as const);
    // Read again after the lookup: the door may have written the ledger meanwhile.
    const ledger = loadLedger(hostKey);
    const e = ledger[txid];
    if (!e || e.confirming === undefined) continue;
    const { confirming: _was, doubt, ...rest } = e;
    if (said === 'confirmed') ledger[txid] = rest;
    else if (said !== 'missing') ledger[txid] = { ...rest, confirming: now };
    else if (doubt !== undefined && due(doubt))
      ledger[txid] = { ...rest, dropped: true, note: 'The network dropped this payment after the ticket was sent' };
    else ledger[txid] = { ...rest, confirming: now, doubt: Math.min(doubt ?? now, now) };
    saveLedger(hostKey, ledger);
  }
};

/** Payments the network dropped after their ticket was sent (the host is told; the ticket is not taken back). */
export const paymentsDropped = (l: DoorLedger, ticker: string) =>
  Object.entries(l)
    .filter(([, e]) => e.dropped && e.ticker === ticker.toUpperCase())
    .map(([txid, e]) => ({ txid, ...e }));

/** Payments the host took but could not confirm a ticket for (status still 'sending'). */
export const needsHandCheck = (l: DoorLedger, ticker: string) =>
  Object.entries(l)
    .filter(([, e]) => e.status === 'sending' && e.ticker === ticker.toUpperCase())
    .map(([txid, e]) => ({ txid, ...e }));
