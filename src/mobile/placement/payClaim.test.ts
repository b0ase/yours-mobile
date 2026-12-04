// bShares Pay: quote → pay → claim (audit M5). The wallet, server and storage are all stubs: nothing broadcasts.
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { OneSatContext } from '@1sat/actions';
import { BsharesApi } from './api';
import type { PlacementQuote } from './api';
import { ChatApiError } from '../chat/api';
import { payAndClaim, RETRYABLE_CLAIM, type ClaimStore } from './payClaim';
import type { BsharesMe, Company, PlacementOffer } from './placement';

const T = '5221' + '00'.repeat(10) + 'ae';
const TX = 'ab'.repeat(32);
const MEMO = '006a04deadbeef';
const company = { name: 'Co', ticker: 'CO', treasury: { lockingScriptHex: T, m: 2, n: 3 } } as unknown as Company;
let n = 0;
const newOffer = () => ({ id: `o${++n}`, sats: 1000, shares: 10, status: 'accepted' }) as unknown as PlacementOffer;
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

function rig(o: { q?: Partial<PlacementQuote>; claim?: (Error | null)[]; me?: Partial<PlacementOffer> } = {}) {
  const offer = newOffer();
  const paid: { outputs: { lockingScript: string; satoshis: number }[] }[] = [];
  const claims: unknown[] = [];
  const answers = [...(o.claim ?? [])];
  const ctx = {
    wallet: {
      getPublicKey: async () => ({ publicKey: '02' + '11'.repeat(32) }),
      createAction: async (a: (typeof paid)[number]) => {
        paid.push(a);
        return { txid: TX };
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
  const run = (s: ClaimStore = store) => payAndClaim({ ctx, api, company, offer, excessChoice: 'refund', store: s });
  return { offer, paid, claims, store, run, ctx, api };
}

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
    expect(r.store.map.size).toBe(0);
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
    expect(r.store.map.size).toBe(0);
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
    const store = memStore(() => r.paid.length > 0);
    await expect(r.run(store)).rejects.toThrow('not_seen');
    await r.run(store);
    expect(r.paid.length).toBe(1);
    expect(r.claims.length).toBe(2);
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
      payAndClaim({ ctx, api: r.api, company, offer: r.offer, excessChoice: 'refund', store: r.store }),
    ).rejects.toThrow('declined');
    expect(r.store.map.size).toBe(0);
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
