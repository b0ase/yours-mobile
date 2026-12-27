// bShares Pay: quote → pay → claim (audit M5). The wallet, server and storage are all stubs: nothing broadcasts.
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { OneSatContext } from '@1sat/actions';
import { PrivateKey } from '@bsv/sdk';
import { treasuryLock } from './scripts';
import { BsharesApi } from './api';
import type { PlacementQuote } from './api';
import { ChatApiError } from '../chat/api';
import {
  DEAD_PAYMENT,
  PAY_NOT_CHECKED,
  investorKeySeen,
  payAndClaim,
  payChecks,
  payChecksKey,
  rememberInvestorKey,
  RETRYABLE_CLAIM,
  TREASURY_CHANGED,
  UNCLEAR_PAYMENT,
  treasuryChanged,
  type ClaimStore,
  type PayDeps,
} from './payClaim';
import type { BsharesMe, Company, PlacementOffer } from './placement';

const T = treasuryLock(
  2,
  [1, 2, 3].map((k) => new PrivateKey(k).toPublicKey()),
).toHex();
const TX = 'ab'.repeat(32);
const MEMO = '006a04deadbeef';
const company = { name: 'Co', ticker: 'CO', treasury: { lockingScriptHex: T, m: 2, n: 3 } } as unknown as Company;
let n = 0;
const newOffer = () =>
  ({
    id: `o${++n}`,
    sats: 1000,
    shares: 10,
    pricePence: 1,
    gbpPerBsvPence: 1_000_000,
    status: 'accepted',
  }) as unknown as PlacementOffer;
const quote = (p: Partial<PlacementQuote> = {}): PlacementQuote => ({
  quote_id: 'q1',
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  outputs: [{ lockingScript: T, satoshis: 1000 }],
  memo: 'memo',
  memo_script: MEMO,
  ...p,
});
const refusal = (code: string) => new ChatApiError(`refused: ${code}`, 409, { code });

function memStore(broken: () => boolean = () => false): ClaimStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      if (broken()) throw new Error('quota');
      map.set(k, v);
    },
    removeItem: (k) => void map.delete(k),
  };
}

/** What Pay passes once the person ticked everything on the card. The offer's price matches the market. */
const MARKET = 1_000_000;
const ticked = (s: ClaimStore, c: Company, o: PlacementOffer) => ({
  marketPence: MARKET,
  agreed: payChecksKey(c, payChecks(s, c, o, MARKET)),
});

function rig(
  o: {
    q?: Partial<PlacementQuote>;
    claim?: (Error | null)[];
    me?: Partial<PlacementOffer>;
    /** What each broadcast answers (default sent); 'throw' = no answer (it may be out). */
    send?: ('sent' | 'failed' | 'throw')[];
    deps?: PayDeps;
  } = {},
) {
  const offer = newOffer();
  /** Payments BUILT (each one a new transaction). Sends of an already-built txid are in `sends`. */
  const paid: { outputs: { lockingScript: string; satoshis: number }[]; options?: { noSend?: boolean } }[] = [];
  const sends: string[] = [];
  const aborted: string[] = [];
  const claims: unknown[] = [];
  const answers = [...(o.claim ?? [])];
  const sendAnswers = [...(o.send ?? [])];
  const ctx = {
    wallet: {
      getPublicKey: async () => ({ publicKey: '02' + '11'.repeat(32) }),
      createAction: async (a: (typeof paid)[number] & { options?: { sendWith?: string[] } }) => {
        if (a.options?.sendWith) {
          const txid = a.options.sendWith[0];
          sends.push(txid);
          const ans = sendAnswers.shift() ?? 'sent';
          if (ans === 'throw') throw new Error('network gone');
          return { sendWithResults: [{ txid, status: ans === 'sent' ? 'unproven' : 'failed' }] };
        }
        paid.push(a);
        return { txid: TX };
      },
      abortAction: async ({ reference }: { reference: string }) => {
        aborted.push(reference);
        return { aborted: true };
      },
    },
  } as unknown as OneSatContext;
  const api = {
    quote: async () => quote(o.q),
    claim: async (_id: string, c: unknown) => {
      claims.push(c);
      const a = answers.shift();
      if (a) throw a;
      return offer;
    },
    me: async () => ({ offers: [{ ...offer, ...o.me }] }) as unknown as BsharesMe,
  };
  const store = memStore();
  const deps: PayDeps = o.deps ?? {
    actionStatus: async () => {
      throw new Error('no status in this test');
    },
    chain: async () => 'unclear',
  };
  // The person ticked what they were shown (its own tests are at the end).
  const run = (s: ClaimStore = store, dd: PayDeps = deps) =>
    payAndClaim({ ctx, api, company, offer, excessChoice: 'refund', store: s, deps: dd, ...ticked(s, company, offer) });
  return { offer, paid, sends, aborted, claims, store, run, ctx, api };
}

/** Payment records still kept (the note of which treasury was paid is not one). */
const claimsKept = (s: { map: Map<string, string> }) =>
  [...s.map.keys()].filter((k) => !k.startsWith('bshares-treasury:')).length;

describe('bShares quote → pay → claim', () => {
  test('pays exactly the quoted treasury output plus the memo, then claims with quote and txid', async () => {
    const r = rig();
    await r.run();
    expect(r.paid.length).toBe(1);
    expect(r.paid[0].outputs.map((x) => [x.lockingScript, x.satoshis])).toEqual([
      [T, 1000],
      [MEMO, 0],
    ]);
    expect(r.claims).toEqual([{ quote_id: 'q1', txid: TX, excessChoice: 'refund' }]);
    expect(claimsKept(r.store)).toBe(0);
  });

  test.each([
    ['expired', { expires_at: new Date(Date.now() - 1000).toISOString() }],
    ['about to expire', { expires_at: new Date(Date.now() + 5000).toISOString() }],
    ['no expiry', { expires_at: '' }],
    ['no reference', { quote_id: '' }],
    ['underpaid', { outputs: [{ lockingScript: T, satoshis: 999 }] }],
    ['wrong payee', { outputs: [{ lockingScript: '76a9', satoshis: 1000 }] }],
    ['empty memo', { memo_script: '006a' }],
    ['no memo', { memo_script: '' }],
  ])('a bad quote (%s) pays nothing', async (_name, q) => {
    const r = rig({ q });
    await expect(r.run()).rejects.toThrow();
    expect(r.paid.length).toBe(0);
    expect(r.claims.length).toBe(0);
  });

  test.each([...RETRYABLE_CLAIM])('retryable refusal %s re-claims the same payment', async (code) => {
    const r = rig({ claim: [refusal(code)] });
    await expect(r.run()).rejects.toThrow(code);
    await r.run();
    expect(r.paid.length).toBe(1);
    expect(r.claims.length).toBe(2);
    expect(r.claims[1]).toEqual(r.claims[0]);
  });

  test('no answer from the server keeps the claim', async () => {
    const r = rig({ claim: [new Error('network')] });
    await expect(r.run()).rejects.toThrow('network');
    await r.run();
    expect(r.paid.length).toBe(1);
  });

  test.each(['replayed', 'underpaid', 'quote_expired'])(
    'a claim refused for good (%s) is not replayed, never pays again and shows the txid',
    async (code) => {
      const r = rig({ claim: [refusal(code)] });
      await expect(r.run()).rejects.toThrow(TX);
      await expect(r.run()).rejects.toThrow(TX);
      expect(r.paid.length).toBe(1);
      expect(r.claims.length).toBe(1);
    },
  );

  test('refused because an earlier claim already landed: success, no refund message', async () => {
    const r = rig({ claim: [refusal('replayed')], me: { status: 'paid', paymentTxid: TX } });
    await r.run();
    expect(claimsKept(r.store)).toBe(0);
  });

  test("the register showing a different payment doesn't count", async () => {
    const r = rig({ claim: [refusal('replayed')], me: { status: 'paid', paymentTxid: 'cd'.repeat(32) } });
    await expect(r.run()).rejects.toThrow(TX);
  });

  test('a second tap while paying does not pay twice', async () => {
    const r = rig();
    const first = r.run();
    await expect(r.run()).rejects.toThrow('already in progress');
    await first;
    expect(r.paid.length).toBe(1);
  });

  test('storage that cannot be written: nothing is paid', async () => {
    const r = rig();
    await expect(r.run(memStore(() => true))).rejects.toThrow('nothing was paid');
    expect(r.paid.length).toBe(0);
  });

  test('storage that fails after the money went: the retry still re-claims, no second payment', async () => {
    const r = rig({ claim: [refusal('not_seen')] });
    const store = memStore(() => r.sends.length > 0);
    await expect(r.run(store)).rejects.toThrow('not_seen');
    await r.run(store);
    expect(r.paid.length).toBe(1);
    expect(r.claims.length).toBe(2);
  });

  test('storage that fails after the build but before the send: nothing is sent, the build is released', async () => {
    const r = rig();
    const store = memStore(() => r.paid.length > 0);
    await expect(r.run(store)).rejects.toThrow("can't save a payment record");
    expect(r.sends.length).toBe(0);
    expect(r.aborted).toEqual([TX]);
    expect(r.claims.length).toBe(0);
  });

  test.each(['bshares-claim:', 'bshares-claim-failed:'])('an unreadable %s record pays nothing', async (prefix) => {
    const r = rig();
    r.store.map.set(prefix + r.offer.id, '{broken');
    await expect(r.run()).rejects.toThrow("can't be read");
    expect(r.paid.length).toBe(0);
  });

  test('a wallet that refuses leaves no record, so the person can try again', async () => {
    const r = rig();
    const ctx = {
      wallet: {
        ...r.ctx.wallet,
        getPublicKey: async () => ({ publicKey: '02' }),
        createAction: async () => {
          throw new Error('declined');
        },
      },
    } as unknown as OneSatContext;
    await expect(
      payAndClaim({
        ctx,
        api: r.api,
        company,
        offer: r.offer,
        excessChoice: 'refund',
        store: r.store,
        ...ticked(r.store, company, r.offer),
      }),
    ).rejects.toThrow('declined');
    expect(claimsKept(r.store)).toBe(0);
    await r.run();
    expect(r.paid.length).toBe(1);
  });
});

describe('the retired /paid route', () => {
  test('the client posts quote and claim to their own routes', async () => {
    const urls: string[] = [];
    const api = new BsharesApi(
      async (req) => {
        urls.push(req.url);
        return { status: 200, data: {} };
      },
      { token: 't' } as never,
      undefined,
      'https://x.test',
    );
    await api.quote('o 1', 'k');
    await api.claim('o 1', { quote_id: 'q', txid: TX, excessChoice: 'refund' });
    expect(urls).toEqual([
      'https://x.test/api/bitsign/bshares/offers/o%201/quote',
      'https://x.test/api/bitsign/bshares/offers/o%201/claim',
    ]);
    expect('paid' in api).toBe(false);
  });

  test('nothing in bShares source calls it', () => {
    const root = join(import.meta.dir, '..', '..');
    const hits = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => /offers\/[^\n'"`]*\/paid\b|\bapi\.paid\(/.test(readFileSync(join(root, f), 'utf8')));
    expect(hits).toEqual([]);
  });
});

describe('bShares pay intent: a retry sends the SAME transaction, never a new one (CTO, 4 Dec 2026)', () => {
  const intentOf = (r: ReturnType<typeof rig>) => r.store.map.get(`bshares-intent:${r.offer.id}`);

  test('the payment is built noSend and the intent is saved before the broadcast', async () => {
    const r = rig();
    const order: string[] = [];
    const set = r.store.setItem.bind(r.store);
    r.store.setItem = (k, v) => {
      if (k.startsWith('bshares-intent:')) order.push('intent');
      set(k, v);
    };
    const send = (r.ctx.wallet as unknown as { createAction: (a: unknown) => Promise<unknown> }).createAction;
    (
      r.ctx.wallet as unknown as { createAction: (a: { options?: { sendWith?: string[] } }) => Promise<unknown> }
    ).createAction = (a) => {
      if (a.options?.sendWith) order.push('send');
      return send(a);
    };
    await r.run();
    expect(r.paid.length).toBe(1);
    expect(r.paid[0].options?.noSend).toBe(true);
    expect(order).toEqual(['intent', 'send']);
  });

  test('crash after broadcast, before the claim record: the retry claims with the same txid and pays nothing', async () => {
    const r = rig();
    // First run: built, intent saved, broadcast… then the app dies before the claim record (simulated below).
    await r.run();
    const intent = {
      quote_id: 'q1',
      txid: TX,
      sats: 1000,
      payee: T,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    r.store.map.clear();
    r.store.map.set(`bshares-intent:${r.offer.id}`, JSON.stringify(intent));
    const builtBefore = r.paid.length;
    const sendsBefore = r.sends.length;
    await r.run(r.store, { actionStatus: async () => 'unproven', chain: async () => 'unclear' });
    expect(r.paid.length).toBe(builtBefore);
    expect(r.sends.length).toBe(sendsBefore);
    expect(r.claims.at(-1)).toMatchObject({ quote_id: 'q1', txid: TX });
    expect(intentOf(r)).toBeUndefined();
  });

  test('the wallet says nothing but the chain has it: claim, pay nothing', async () => {
    const r = rig();
    r.store.map.set(
      `bshares-intent:${r.offer.id}`,
      JSON.stringify({ quote_id: 'q1', txid: TX, sats: 1000, payee: T, expires_at: 'x' }),
    );
    await r.run(r.store, { actionStatus: async () => undefined, chain: async () => 'seen' });
    expect(r.paid.length).toBe(0);
    expect(r.sends.length).toBe(0);
    expect(r.claims.length).toBe(1);
  });

  test('unknown (still held unsent): the SAME transaction is rebroadcast, nothing new is built', async () => {
    const r = rig({ send: ['throw'] });
    await expect(r.run()).rejects.toThrow(/network gone/);
    expect(r.paid.length).toBe(1);
    expect(intentOf(r)).toBeDefined();
    await r.run(r.store, { actionStatus: async () => 'nosend', chain: async () => 'unclear' });
    expect(r.paid.length).toBe(1);
    expect(r.sends).toEqual([TX, TX]);
    expect(r.claims.at(-1)).toMatchObject({ txid: TX });
    expect(intentOf(r)).toBeUndefined();
  });

  test('dead (failed in the wallet, missing on chain): the user is told, then a new payment is allowed', async () => {
    const r = rig({ send: ['failed'] });
    await expect(r.run()).rejects.toThrow(/did not accept/);
    const dead: PayDeps = { actionStatus: async () => 'failed', chain: async () => 'missing' };
    await expect(r.run(r.store, dead)).rejects.toThrow(DEAD_PAYMENT);
    expect(r.paid.length).toBe(1);
    expect(intentOf(r)).toBeUndefined();
    // Their next tap: a fresh quote and a new payment.
    await r.run(r.store, dead);
    expect(r.paid.length).toBe(2);
    expect(r.claims.length).toBe(1);
  });

  test('unclear (wallet failed, chain unsure): stop, build nothing, keep the intent', async () => {
    const r = rig();
    r.store.map.set(
      `bshares-intent:${r.offer.id}`,
      JSON.stringify({ quote_id: 'q1', txid: TX, sats: 1000, payee: T, expires_at: 'x' }),
    );
    await expect(r.run(r.store, { actionStatus: async () => 'failed', chain: async () => 'unclear' })).rejects.toThrow(
      UNCLEAR_PAYMENT,
    );
    expect(r.paid.length).toBe(0);
    expect(r.sends.length).toBe(0);
    expect(intentOf(r)).toBeDefined();
  });

  test('a successful claim clears the intent (and the claim record)', async () => {
    const r = rig();
    await r.run();
    expect(intentOf(r)).toBeUndefined();
    expect(r.store.map.get(`bshares-claim:${r.offer.id}`)).toBeUndefined();
  });

  test('if the intent cannot be saved, the build is released and nothing is sent', async () => {
    const r = rig();
    let writes = 0;
    const s = memStore(() => ++writes > 1); // the probe write passes, the intent write fails
    await expect(r.run(s)).rejects.toThrow(/can't save a payment record/);
    expect(r.sends.length).toBe(0);
    expect(r.aborted).toEqual([TX]);
  });
});

describe('who is paid is held to what this device knows', () => {
  test('a treasury that changed since the last payment is paid only once the person has checked it', async () => {
    const r = rig();
    await r.run();
    expect(treasuryChanged(r.store, company)).toBe(false);
    const lock = treasuryLock(
      2,
      [4, 5, 6].map((k) => new PrivateKey(k).toPublicKey()),
    ).toHex();
    const moved = { ...company, treasury: { lockingScriptHex: lock, m: 2, n: 3 } } as unknown as Company;
    expect(treasuryChanged(r.store, moved)).toBe(true);
    const next = rig({ q: { outputs: [{ lockingScript: lock, satoshis: 1000 }] } });
    const pay = (agree?: boolean) =>
      payAndClaim({
        ctx: next.ctx,
        api: next.api,
        company: moved,
        offer: next.offer,
        excessChoice: 'refund',
        store: r.store,
        ...(agree ? ticked(r.store, moved, next.offer) : { marketPence: MARKET }),
      });
    await expect(pay()).rejects.toThrow(TREASURY_CHANGED);
    expect(next.paid).toHaveLength(0);
    await pay(true);
    expect(next.paid).toHaveLength(1);
    expect(treasuryChanged(r.store, moved)).toBe(false);
  });

  test('the first payment to a company, and an offer that prices BSV well below the market, need a tick', async () => {
    const r = rig();
    const pay = (marketPence: number | null, agreed?: string) =>
      payAndClaim({
        ctx: r.ctx,
        api: r.api,
        company,
        offer: r.offer,
        excessChoice: 'refund',
        store: r.store,
        marketPence,
        agreed,
      });
    const first = payChecks(r.store, company, r.offer, MARKET);
    expect(first.join(' ')).toContain('haven’t paid this company from this device before');
    await expect(pay(MARKET)).rejects.toThrow(PAY_NOT_CHECKED);
    expect(r.paid).toHaveLength(0);
    await pay(MARKET, payChecksKey(company, first));
    expect(r.paid).toHaveLength(1);

    // Known treasury, fair price (or one that favours the buyer): nothing to tick.
    expect(payChecks(r.store, company, r.offer, MARKET)).toEqual([]);
    expect(payChecks(r.store, company, r.offer, MARKET * 1.1)).toEqual([]);
    expect(payChecks(r.store, company, r.offer, MARKET / 2)).toEqual([]);
    // BSV worth twice what the offer says: twice the BSV would be paid.
    const dear = payChecks(r.store, company, r.offer, MARKET * 2);
    expect(dear.join(' ')).toContain('about 100% too much');
    expect(payChecks(r.store, company, r.offer, null).join(' ')).toContain('couldn’t get today’s BSV price');

    const next = rig();
    const again = (agreed?: string) =>
      payAndClaim({
        ctx: next.ctx,
        api: next.api,
        company,
        offer: next.offer,
        excessChoice: 'refund',
        store: r.store,
        marketPence: MARKET * 2,
        agreed,
      });
    await expect(again()).rejects.toThrow(PAY_NOT_CHECKED);
    // A tick for something else (the first payment) does not count.
    await expect(again(payChecksKey(company, first))).rejects.toThrow(PAY_NOT_CHECKED);
    expect(next.paid).toHaveLength(0);
    await again(payChecksKey(company, dear));
    expect(next.paid).toHaveLength(1);
  });

  test('the investor key shown at approval is kept for issuing', () => {
    const s = memStore();
    expect(investorKeySeen(s, 'o1')).toBeNull();
    rememberInvestorKey(s, { id: 'o1', investorPubKey: '02AB' });
    expect(investorKeySeen(s, 'o1')).toBe('02ab');
    expect(investorKeySeen(s, 'o2')).toBeNull();
  });

  test("an offer naming a share key that isn't this wallet's is not paid", async () => {
    const r = rig();
    Object.assign(r.offer, { investorPubKey: `03${'22'.repeat(32)}` });
    await expect(r.run()).rejects.toThrow("isn't this wallet's");
    expect(r.paid).toHaveLength(0);
  });
});
