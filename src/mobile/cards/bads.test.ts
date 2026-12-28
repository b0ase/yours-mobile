import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { reservedProtocolRefusal } from '../../services/reservedProtocols';
import { CARDS_API, CardError, getPrice, limitsFrom, type BadOffer } from './api';
import {
  badFile,
  badLimits,
  badQuoteBody,
  badSecret,
  changeFrom,
  finishBad,
  getBadQuote,
  handIn,
  isUnfinished,
  listBads,
  loadNote,
  makingText,
  orderLine,
  payBad,
  saveNote,
  stepOf,
  type BadOrder,
} from './bads';

const ADDR = '125GFsvYsDtyzGkExfsX8DoHuXu2UsMUEZ';
const OTHER = '18pBoqRpHUYf9udsab5G9LT3vQUPxEyMFf';
const SECRET = 'ab'.repeat(32);
const TXID = 'c'.repeat(64);
const offer: BadOffer = {
  sats: 100_000_000,
  usd: 20,
  formats: [{ id: 'square', label: 'Square post', aspect: '1:1' }],
  loopSeconds: 6,
  keepDays: 90,
};
const quote = (o = {}) => ({
  quoteId: 'q1',
  sats: 100_004_321,
  usd: 20,
  payTo: ADDR,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  ...o,
});
const brief = { business: ' Rosa ', headline: 'Hot bread', offer: 'Bread', format: 'square' as const, style: ' ' };
const order = (o: Partial<BadOrder> = {}): BadOrder => ({
  id: 'q1',
  state: 'drafts',
  business: 'Rosa',
  headline: 'Hot bread',
  offer: 'Bread',
  format: 'square',
  sats: 1,
  pick: null,
  files: [],
  best: null,
  retrying: false,
  waiting: false,
  refunded: false,
  keepUntil: null,
  ...o,
});
type Call = { url: string; init?: RequestInit };
const fake = (...rs: [number, unknown][]) => {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const [status, body] = rs[Math.min(calls.length - 1, rs.length - 1)];
    return body instanceof Uint8Array
      ? new Response(body as BodyInit, { status })
      : new Response(JSON.stringify(body), { status });
  };
  return { f, calls };
};
const noWait = async () => undefined;
type Action = {
  description: string;
  labels?: string[];
  outputs?: { satoshis: number }[];
  options?: { sendWith?: string[] };
};
const wallet = (o: { txid?: string; fail?: Error; actions?: { txid?: string; status?: string }[] } = {}) => {
  const made: Action[] = [];
  return {
    made,
    wallet: {
      createAction: async (a: Action) => {
        made.push(a);
        if (o.fail) throw o.fail;
        return { txid: o.txid ?? TXID, sendWithResults: [{ txid: o.txid ?? TXID, status: 'unproven' }] };
      },
      listActions: async () => ({ totalActions: 0, actions: o.actions ?? [] }),
    } as never,
  };
};
const kept = new Map<string, string>();
const memory = {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
} as Storage;
const before = globalThis.localStorage;
beforeEach(() => {
  kept.clear();
  globalThis.localStorage = memory;
});
afterAll(() => {
  globalThis.localStorage = before;
});

describe('the secret that opens an order', () => {
  test('same wallet, same secret on any device; another wallet, another one', async () => {
    const a = PrivateKey.fromRandom();
    const one = await badSecret(new ProtoWallet(a));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(await badSecret(new ProtoWallet(new PrivateKey(a.toHex(), 16)))).toBe(one);
    expect(await badSecret(new ProtoWallet(PrivateKey.fromRandom()))).not.toBe(one);
  });
  test('no site can ask the wallet for it', () => {
    const src = readFileSync(new URL('./bads.ts', import.meta.url), 'utf8');
    expect(src).toContain("protocolID: [2, 'bwallet bads']");
    expect(
      reservedProtocolRefusal('createHmac', { protocolID: [2, 'bwallet bads'], keyID: '1', counterparty: 'self' }),
    ).toBeTruthy();
  });
  test('it goes in the header, never in the address', async () => {
    const { f, calls } = fake([200, { orders: [order()] }]);
    expect(await listBads(f, SECRET)).toHaveLength(1);
    expect(calls[0].url).toBe(`${CARDS_API}/v1/cards/bads`);
    expect((calls[0].init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
  });
});

describe('price and quote', () => {
  const kinds = [{ id: 'image', label: 'Image', sats: 5000, usd: 0.5 }];
  test('an older service, or a broken section, offers no bAd', async () => {
    for (const bad of [undefined, null, {}, { ...offer, sats: 0 }, { ...offer, formats: [] }])
      expect((await getPrice(fake([200, { kinds, payTo: ADDR, bad }]).f)).bad).toBeNull();
    const p = await getPrice(fake([200, { kinds, payTo: ADDR, bad: offer }]).f);
    expect(p.bad?.usd).toBe(20);
    // A picture's quote is still held to a picture's price, whatever a bAd costs.
    expect(limitsFrom(p).maxSats).toBe(10_000);
  });
  test('sends its own kind, trimmed; the headline is needed', () => {
    expect(badQuoteBody(brief)).toEqual({
      kind: 'bad',
      business: 'Rosa',
      headline: 'Hot bread',
      offer: 'Bread',
      format: 'square',
    });
    expect(() => badQuoteBody({ ...brief, headline: ' ' })).toThrow('headline');
  });
  test('a quote far from the price shown, or to another address, is never payable', async () => {
    const l = badLimits(offer, ADDR);
    expect((await getBadQuote(fake([200, quote()]).f, SECRET, brief, l)).sats).toBe(100_004_321);
    await expect(getBadQuote(fake([200, quote({ sats: 120_000_000 })]).f, SECRET, brief, l)).rejects.toThrow(
      'changed a lot',
    );
    await expect(getBadQuote(fake([200, quote({ payTo: OTHER })]).f, SECRET, brief, l)).rejects.toThrow(
      'address changed',
    );
  });
  test('a refusal says why', async () => {
    await expect(
      getBadQuote(fake([422, { error: 'No famous brands.', refused: true }]).f, SECRET, brief, {}),
    ).rejects.toThrow("b can't make that: No famous brands.");
  });
});

describe('paying', () => {
  const l = badLimits(offer, ADDR);
  test('one payment of exactly the quote; the note is kept until the service has it', async () => {
    const w = wallet();
    const n = await payBad(w, quote(), l);
    expect(w.made).toHaveLength(1);
    expect(w.made[0].outputs!.map((o) => o.satoshis)).toEqual([100_004_321]);
    expect(n.txid).toBe(TXID);
    expect(loadNote()?.txid).toBe(TXID);
    const { f, calls } = fake([200, order()]);
    expect((await handIn(f, SECRET, w.wallet, n, noWait))?.state).toBe('drafts');
    expect(calls[0].url).toBe(`${CARDS_API}/v1/cards/bads/q1/pay`);
    expect(calls[0].init!.body).toBe(JSON.stringify({ txid: TXID }));
    expect(loadNote()).toBeNull();
  });
  test('an expired quote pays nothing', async () => {
    const w = wallet();
    await expect(payBad(w, quote({ expiresAt: new Date(0).toISOString() }), l)).rejects.toThrow('ran out');
    expect(w.made).toHaveLength(0);
  });
  test('a refused payment leaves nothing to resume', async () => {
    await expect(payBad(wallet({ fail: new Error('Not enough BSV. Nothing was sent.') }), quote(), l)).rejects.toThrow(
      'Not enough',
    );
    expect(loadNote()).toBeNull();
  });
  test('the app closed while paying: the wallet is asked, and the payment is handed in, not made again', async () => {
    saveNote({ quoteId: 'q1', sats: 5, payTo: ADDR, at: Date.now() });
    localStorage.setItem('bwallet.payPending.bad.q1', JSON.stringify({ label: 'x', sats: 5, at: Date.now() }));
    const w = wallet({ actions: [{ txid: TXID, status: 'unproven' }] });
    const { f, calls } = fake([200, order()]);
    expect((await handIn(f, SECRET, w.wallet, loadNote()!, noWait))?.id).toBe('q1');
    expect(calls[0].init!.body).toBe(JSON.stringify({ txid: TXID }));
    expect(w.made).toHaveLength(0);
  });
  test('waits while the service has not seen it, re-sends the same payment once, and keeps the note if it still fails', async () => {
    const n = { quoteId: 'q1', sats: 5, payTo: ADDR, at: Date.now(), txid: TXID };
    saveNote(n);
    const w = wallet();
    const { f } = fake([402, { error: 'Payment not found yet.' }]);
    await expect(handIn(f, SECRET, w.wallet, n, noWait)).rejects.toThrow('not found');
    expect(w.made).toHaveLength(1);
    expect(w.made[0].options?.sendWith).toEqual([TXID]);
    expect(w.made[0].outputs).toBeUndefined();
    expect(loadNote()?.txid).toBe(TXID);
  });
});

describe('the screens', () => {
  test('one choice, with only what changed', async () => {
    const o = order({ state: 'pick' });
    expect(changeFrom(o, 'Hot bread', '  ')).toBeNull();
    expect(changeFrom(o, ' ', '')).toBeNull();
    expect(changeFrom(o, 'Warm bread', '')).toEqual({ headline: 'Warm bread' });
    expect(changeFrom(o, 'Hot bread', ' darker ')).toEqual({ change: 'darker' });
    const { f, calls } = fake([200, order({ state: 'loop' })]);
    await finishBad(f, SECRET, 'q1', { pick: 2, change: 'darker' });
    expect(calls[0].init!.body).toBe(JSON.stringify({ pick: 2, change: 'darker' }));
  });
  test('every state has a step and a line; what needs someone is marked unfinished', () => {
    const states = ['drafts', 'pick', 'change', 'loop', 'done', 'refund'] as const;
    expect(states.map((state) => stepOf(order({ state })))).toEqual([2, 2, 3, 3, 4, 4]);
    expect(stepOf(order({ state: 'pick' }), true)).toBe(3);
    expect(states.filter((state) => isUnfinished(order({ state })))).toEqual([
      'drafts',
      'pick',
      'change',
      'loop',
      'refund',
    ]);
    expect(isUnfinished(order({ state: 'refund', refunded: true }))).toBe(false);
    for (const state of states) expect(orderLine(order({ state }))).toBeTruthy();
    expect(makingText(order({ waiting: true })).note).toContain('tomorrow');
    expect(makingText(order({ retrying: true })).note).toContain('free');
  });
  test('a file must match the hash the order gave', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const o = order({ business: 'Rosa/../x', files: [{ part: 'loop', mime: 'video/mp4', bytes: 3, sha256 }] });
    const file = await badFile(fake([200, bytes]).f, SECRET, o, 'loop');
    expect([file.name, file.type, file.size]).toEqual(['Rosax bAd loop.mp4', 'video/mp4', 3]);
    await expect(badFile(fake([200, new Uint8Array([9])]).f, SECRET, o, 'loop')).rejects.toThrow('cleanly');
    await expect(badFile(fake([200, bytes]).f, SECRET, o, 'still')).rejects.toThrow('ready');
  });
  test('errors are CardErrors with the service’s words', async () => {
    const e = await finishBad(fake([409, { error: 'You already made your choice on this bAd.' }]).f, SECRET, 'q1', {
      pick: 1,
    }).catch((x) => x);
    expect(e).toBeInstanceOf(CardError);
    expect([e.status, e.message]).toEqual([409, 'You already made your choice on this bAd.']);
  });
});
