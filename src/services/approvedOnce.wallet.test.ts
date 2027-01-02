/**
 * One approval asked twice, over a real toolbox wallet with made-up coins: the page's own send actions, the transport,
 * the background's guard, and what reaches the (pretend) network.
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createContext, sendAllBsv, sendBsv } from '@1sat/actions';
import { createCWI } from '@1sat/wallet-browser';
import { PrivateKey } from '@bsv/sdk';
import { storeWallet } from '../testing/storeWallet';
import { makeResilientTransport } from '../utils/resilientChromeTransport';
import { newApproval, withApproval } from './approvalIds';
import { ApprovedOnce, isApprovalId, whatItPays } from './approvedOnce';

setDefaultTimeout(60_000);
type Msg = { action: string; params: object; approval?: string };
const setUp = async (guarded = true) => {
  const w = await storeWallet();
  let notes = {};
  const once = new ApprovedOnce({
    read: async () => structuredClone(notes),
    write: async (n) => void (notes = structuredClone(n)),
  });
  const wallet = w.wallet as unknown as Record<string, (p: object) => Promise<unknown>>;
  const call = (m: Msg) =>
    wallet[m.action](m.params).then(
      (data) => ({ success: true, data }),
      (e: Error) => ({ success: false, error: e.message, notSent: /Insufficient funds/i.test(e.message) || undefined }),
    );
  const rt = {
    id: 'ext',
    sendMessage: (x: unknown, cb: (r: unknown) => void) => {
      const m = x as Msg;
      const answer = guarded && isApprovalId(m.approval) ? once.run(m.approval, whatItPays(m), () => call(m)) : call(m);
      void answer.then(cb);
    },
  };
  const ctx = createContext(createCWI(makeResilientTransport(() => rt) as never) as never, { chain: 'main' } as never);
  const destination = PrivateKey.fromRandom().toAddress();
  const under = (approval: string) => withApproval(ctx as { wallet: object }, { approval, n: 0 }) as typeof ctx;
  const pay = (approval: string) =>
    sendBsv.execute(under(approval), { requests: [{ address: destination, satoshis: 500 }] } as never);
  const max = (approval: string) => sendAllBsv.execute(under(approval), { destination });
  return { ...w, pay, max, txids: () => new Set(w.sent.map((t) => t.id('hex'))) };
};

describe('one approval, asked twice', () => {
  test('without the guard it is two payments', async () => {
    const w = await setUp(false);
    for (const c of [50_000, 40_000]) await w.fund(c);
    const a = newApproval();
    await Promise.all([w.pay(a), w.pay(a)]);
    expect(w.txids().size).toBe(2);
  });
  for (const how of ['pay', 'max'] as const)
    test(`${how}: at the same moment and again later, one transaction`, async () => {
      const w = await setUp();
      for (const c of [50_000, 40_000]) await w.fund(c);
      const a = newApproval();
      const r = [...(await Promise.all([w[how](a), w[how](a)])), await w[how](a)];
      expect(w.txids().size).toBe(1);
      expect(new Set(r.map((x) => x.txid))).toEqual(w.txids());
    });
  test('two approvals of the same sum to the same person: two', async () => {
    const w = await setUp();
    for (const c of [50_000, 40_000]) await w.fund(c);
    await Promise.all([w.pay(newApproval()), w.pay(newApproval())]);
    expect(w.txids().size).toBe(2);
  });
  test('refused for lack of money, it can be paid once there is some', async () => {
    const w = await setUp();
    const a = newApproval();
    expect((await w.pay(a)).error).toBeTruthy();
    await w.fund(50_000);
    expect((await w.pay(a)).error).toBeUndefined();
    await w.pay(a);
    expect(w.txids().size).toBe(1);
  });
});
