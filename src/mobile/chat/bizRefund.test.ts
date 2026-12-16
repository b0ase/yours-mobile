import { describe, expect, test } from 'bun:test';
import type { BchatClient } from './api';
import {
  checkRefundPay,
  legacyRefund,
  refundRequests,
  reservedRefund,
  resumeRefund,
  type RefundSender,
} from './bizRefund';
import { refundReference, type OrderRefund, type RefundPay } from './businessAgent';
import { makeSentLedger, sentKey } from './sentOnce';

// No money moves here: the "send" is a fake that records what it was asked to pay.

const ID = '11111111-2222-3333-4444-555555555555';
const RID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const PAYER = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const OTHER = '1111111111111111111114oLvT2';
const TX = 'ab'.repeat(32);
const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
const DATA = [hex(refundReference(ID))];

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
class Refused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data: unknown = { error: message },
  ) {
    super(message);
  }
}

type Answer = (body: Record<string, unknown>) => unknown;
/** A fake bit-sign: answers per action, logs every call in order (with the sends, via `log`). */
const fakeServer = (answers: Record<string, Answer>, log: string[]) =>
  ({
    request: async (_m: string, _p: string, body: Record<string, unknown>) => {
      const action = String(body.action ?? 'pay');
      log.push(action);
      const a = answers[action];
      if (!a) throw new Refused(`unexpected ${action}`, 500);
      return a(body);
    },
  }) as unknown as BchatClient;

const reserveOk =
  (over: Partial<RefundPay> = {}, refund: Partial<OrderRefund> = {}): Answer =>
  (b) => ({
    refund: {
      id: RID,
      sats: Number(b.refund_sats),
      status: 'reserved',
      txid: null,
      surplus_txid: b.surplus_txid ?? null,
      refund_to: PAYER,
      ...refund,
    },
    pay: { address: PAYER, sats: Number(b.refund_sats), data: DATA, reference: refundReference(ID), ...over },
  });
const ok: Answer = () => ({});
const fail: Answer = () => {
  throw new Refused('That transaction is not visible on chain yet.', 409);
};

const sender = (log: string[], outcome: Awaited<ReturnType<RefundSender>> | Error) => {
  const paid: RefundPay[] = [];
  const send: RefundSender = async (p) => {
    log.push('SEND');
    paid.push(p);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { send, paid };
};

const deps = (client: BchatClient, send: RefundSender, ledger = makeSentLedger(memStore())) => ({
  client,
  ticker: 'SHOP',
  send,
  ledger,
  confirmTries: 3,
  confirmWaitMs: 1,
  saveTries: 2,
  saveWaitMs: 1,
});
const ORDER = { id: ID, refund_to: PAYER };
const KEY = sentKey('refund', 'SHOP', ID);

describe('refunds are reserved on the server before any money moves', () => {
  test('reserve → send exactly the reservation → submitted → confirmed', async () => {
    const log: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const client = fakeServer(
      {
        refund_reserve: (b) => (bodies.push(b), reserveOk()(b)),
        refund_submitted: (b) => (bodies.push(b), {}),
        refund_confirmed: ok,
      },
      log,
    );
    const s = sender(log, { sent: TX });
    const ledger = makeSentLedger(memStore());
    const r = await reservedRefund(deps(client, s.send, ledger), ORDER, 5000);
    expect(log).toEqual(['refund_reserve', 'SEND', 'refund_submitted', 'refund_confirmed']);
    expect(bodies[0]).toEqual({ action: 'refund_reserve', refund_sats: 5000 });
    expect(s.paid).toEqual([{ address: PAYER, sats: 5000, data: DATA, reference: refundReference(ID) }]);
    expect(refundRequests(s.paid[0])).toEqual([
      { address: PAYER, satoshis: 5000 },
      { satoshis: 0, data: DATA },
    ]);
    expect(bodies[1]).toEqual({ action: 'refund_submitted', refund_id: RID, txid: TX });
    expect(r).toEqual({ state: 'confirmed', txid: TX });
    expect(ledger.held(KEY)).toBeNull(); // the server has the txid: the device note is dropped
  });

  test('a refused reservation sends nothing', async () => {
    const log: string[] = [];
    const client = fakeServer(
      {
        refund_reserve: () => {
          throw new Refused('A refund for this order is already in progress.', 409, { code: 'refund_open' });
        },
      },
      log,
    );
    const s = sender(log, { sent: TX });
    const ledger = makeSentLedger(memStore());
    await expect(reservedRefund(deps(client, s.send, ledger), ORDER, 5000)).rejects.toThrow(/already in progress/);
    expect(log).toEqual(['refund_reserve']);
    expect(s.paid).toEqual([]);
    expect(ledger.held(KEY)).toBeNull();
  });

  test('an extra payment refund reserves with its txid', async () => {
    const log: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const client = fakeServer(
      { refund_reserve: (b) => (bodies.push(b), reserveOk()(b)), refund_submitted: ok, refund_confirmed: ok },
      log,
    );
    await reservedRefund(deps(client, sender(log, { sent: TX }).send), ORDER, 700, 'cd'.repeat(32));
    expect(bodies[0]).toEqual({ action: 'refund_reserve', refund_sats: 700, surplus_txid: 'cd'.repeat(32) });
  });

  test('a reservation that is not what was asked is cancelled, never sent', async () => {
    for (const bad of [{ address: OTHER }, { sats: 9999 }, { data: [hex('bchatx-refund:other')] }]) {
      const log: string[] = [];
      const client = fakeServer({ refund_reserve: reserveOk(bad), refund_cancel: ok }, log);
      const s = sender(log, { sent: TX });
      await expect(reservedRefund(deps(client, s.send), ORDER, 5000)).rejects.toThrow(/not refunding/);
      expect(log).toEqual(['refund_reserve', 'refund_cancel']);
      expect(s.paid).toEqual([]);
    }
    // The order's own refund goes only to the payer the order knows.
    const log: string[] = [];
    const client = fakeServer(
      { refund_reserve: reserveOk({ address: OTHER }, { refund_to: OTHER }), refund_cancel: ok },
      log,
    );
    await expect(reservedRefund(deps(client, sender(log, { sent: TX }).send), ORDER, 5000)).rejects.toThrow(
      /address looks wrong/,
    );
  });

  test('sent but not yet on chain: stays submitted ("waiting for the network")', async () => {
    const log: string[] = [];
    const client = fakeServer({ refund_reserve: reserveOk(), refund_submitted: ok, refund_confirmed: fail }, log);
    const r = await reservedRefund(deps(client, sender(log, { sent: TX }).send), ORDER, 5000);
    expect(r).toEqual({ state: 'submitted', txid: TX });
    expect(log.filter((a) => a === 'refund_confirmed')).toHaveLength(3);
    expect(log.filter((a) => a === 'SEND')).toHaveLength(1);
  });

  test('sent, txid not saved: the device keeps it and a later tap saves it without sending', async () => {
    const log: string[] = [];
    const ledger = makeSentLedger(memStore());
    const down = fakeServer({ refund_reserve: reserveOk(), refund_submitted: fail }, log);
    const s = sender(log, { sent: TX });
    expect(await reservedRefund(deps(down, s.send, ledger), ORDER, 5000)).toEqual({ state: 'unsaved', txid: TX });
    expect(ledger.held(KEY)).toEqual({ txid: TX });
    // Later: the server's open refund is still 'reserved'; resuming saves this device's txid.
    const log2: string[] = [];
    const up = fakeServer({ refund_submitted: ok, refund_confirmed: ok }, log2);
    const open: OrderRefund = { id: RID, sats: 5000, status: 'reserved', txid: null, surplus_txid: null };
    expect(await resumeRefund(deps(up, s.send, ledger), ID, open)).toEqual({ state: 'confirmed', txid: TX });
    expect(log2).toEqual(['refund_submitted', 'refund_confirmed']);
    expect(s.paid).toHaveLength(1);
  });

  test('provably not sent → refund_cancel, and the error is shown', async () => {
    const log: string[] = [];
    const ledger = makeSentLedger(memStore());
    const client = fakeServer({ refund_reserve: reserveOk(), refund_cancel: ok }, log);
    await expect(
      reservedRefund(deps(client, sender(log, { notSent: 'Insufficient funds' }).send, ledger), ORDER, 5000),
    ).rejects.toThrow('Insufficient funds');
    expect(log).toEqual(['refund_reserve', 'SEND', 'refund_cancel']);
    expect(ledger.held(KEY)).toBeNull();
  });

  test("can't tell (the send threw) → refund_unknown, never cancelled, the device keeps its note", async () => {
    const log: string[] = [];
    const ledger = makeSentLedger(memStore());
    const client = fakeServer({ refund_reserve: reserveOk(), refund_unknown: ok }, log);
    const r = await reservedRefund(deps(client, sender(log, new Error('socket hang up')).send, ledger), ORDER, 5000);
    expect(r).toEqual({ state: 'unknown', txid: undefined });
    expect(log).toEqual(['refund_reserve', 'SEND', 'refund_unknown']);
    expect(ledger.held(KEY)).toEqual({ inFlight: true });
  });

  test('agent account "maybe sent" → refund_unknown, then the server checks that txid', async () => {
    const log: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const ledger = makeSentLedger(memStore());
    const client = fakeServer(
      { refund_reserve: reserveOk(), refund_unknown: ok, refund_confirmed: (b) => (bodies.push(b), fail(b)) },
      log,
    );
    const r = await reservedRefund(
      deps(client, sender(log, { unknown: 'broadcast failed', txid: TX }).send, ledger),
      ORDER,
      5000,
    );
    expect(r).toEqual({ state: 'unknown', txid: TX });
    expect(log.slice(0, 3)).toEqual(['refund_reserve', 'SEND', 'refund_unknown']);
    expect(bodies[0]).toEqual({ action: 'refund_confirmed', refund_id: RID, txid: TX });
    expect(ledger.held(KEY)).toEqual({ txid: TX });
  });

  test('an open refund is only ever resumed: no second send on any device', async () => {
    const log: string[] = [];
    const s = sender(log, { sent: TX });
    const client = fakeServer({ refund_confirmed: fail }, log);
    // Another device reserved it and nothing is known here: nothing to do but wait.
    const reserved: OrderRefund = { id: RID, sats: 5000, status: 'reserved', txid: null, surplus_txid: null };
    expect(await resumeRefund(deps(client, s.send), ID, reserved)).toEqual({ state: 'reserved' });
    // Unknown with no txid anywhere: still "may have gone out".
    expect(await resumeRefund(deps(client, s.send), ID, { ...reserved, status: 'unknown' })).toEqual({
      state: 'unknown',
    });
    // Submitted: the server checks the chain again.
    expect(await resumeRefund(deps(client, s.send), ID, { ...reserved, status: 'submitted', txid: TX })).toEqual({
      state: 'submitted',
      txid: TX,
    });
    expect(s.paid).toEqual([]);
    expect(log).not.toContain('SEND');
  });
});

describe('an older server', () => {
  test('refund_reserve refused as an old server → nothing sent, the caller runs the old flow', async () => {
    for (const refusal of [
      new Refused('Only the customer records a payment', 403),
      new Refused('Unknown action refund_reserve', 400),
    ]) {
      const log: string[] = [];
      const ledger = makeSentLedger(memStore());
      const client = fakeServer(
        {
          refund_reserve: () => {
            throw refusal;
          },
        },
        log,
      );
      const s = sender(log, { sent: TX });
      expect(await reservedRefund(deps(client, s.send, ledger), ORDER, 5000)).toBeNull();
      expect(s.paid).toEqual([]);
      expect(ledger.held(KEY)).toBeNull();
    }
  });

  test('the old flow: send, then record the txid', async () => {
    const log: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const client = fakeServer({ refunded: (b) => (bodies.push(b), {}) }, log);
    const s = sender(log, { sent: TX });
    const r = await legacyRefund(deps(client, s.send), ID, { address: PAYER, data: DATA, sats: 5000 });
    expect(log).toEqual(['SEND', 'refunded']);
    expect(bodies[0]).toEqual({ action: 'refunded', txid: TX });
    expect(r).toEqual({ state: 'legacy', txid: TX, saved: true });
  });
});

describe('checkRefundPay', () => {
  const reply = (over: Partial<RefundPay> = {}) =>
    reserveOk(over)({ refund_sats: 5000 }) as Parameters<typeof checkRefundPay>[0];
  test('exactly the reservation passes', () => expect(checkRefundPay(reply(), ID, 5000, PAYER).ok).toBe(true));
  test('no refund id: not reserved', () =>
    expect(checkRefundPay({ ...reply()!, refund: { ...reply()!.refund, id: 'x' } }, ID, 5000).ok).toBe(false));
  test('non-P2PKH address', () => expect(checkRefundPay(reply({ address: 'bc1qxyz' }), ID, 5000).ok).toBe(false));
  test('two data parts', () => expect(checkRefundPay(reply({ data: [...DATA, 'ff'] }), ID, 5000).ok).toBe(false));
});
