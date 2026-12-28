import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { Beef, P2PKH, PrivateKey, Script, Transaction, UnlockingScript, type WalletInterface } from '@bsv/sdk';
import { LEGACY_HOUSE_BPS, SUPPLY, poolSats, quoteBuy, quoteSell } from './curve';
import { bsv21 } from './tokens';
import type { TradePlan } from './shape';
import {
  HOUSE_ADDRESS,
  bsv20Json,
  checkSellPayout,
  minimums,
  payoutOutput,
  validatePlan,
  type PlanContext,
} from './validate';
import { FIRST_BUY_UNCONFIRMED, POOL_NOT_CONFIRMED, POOL_UNCONFIRMED, executeTrade, prepareTrade } from './client';
import { __setRegionStatusForTests } from '../../region/region';
import { CURVE_COINS_ENABLED, STORE_BUILD } from '../../storeBuild';

const COIN = `${'ab'.repeat(32)}_1`;
const addr = () => PrivateKey.fromRandom().toAddress();
const TOKEN_ADDR = addr();
const RESERVE_ADDR = addr();
const FUND_ADDR = addr();
const ROUTE_ADDR = addr();
const ME = addr();
const BUY_TO = addr();
const p2pkh = (a: string) => new P2PKH().lock(a).toHex();

const SOLD = BigInt(96_657_870);
const DEFAULT_SOLD = SOLD;
const RESERVE = poolSats(SOLD);

/**
 * A pool with SOLD tokens out, and a plan built the way the honest server builds it: no house fee (HOUSE_BPS 0,
 * 8 Dec 2026), or `legacy` for a server still on the old 0.70% house fee (the transition).
 */
function honest(
  side: 'buy' | 'sell',
  amount: bigint,
  opts: { reserve?: boolean; legacy?: boolean; sold?: bigint } = {},
) {
  const withReserve = opts.reserve ?? true;
  const SOLD = opts.sold ?? DEFAULT_SOLD;
  const houseBps = opts.legacy ? LEGACY_HOUSE_BPS : 0n;
  const src = new Transaction();
  src.addOutput({ lockingScript: bsv21(COIN, SUPPLY - SOLD, TOKEN_ADDR), satoshis: 1 });
  if (withReserve) src.addOutput({ lockingScript: Script.fromHex(p2pkh(RESERVE_ADDR)), satoshis: Number(RESERVE) });
  const beef = new Beef();
  beef.mergeTransaction(src);
  const txid = src.id('hex');
  const reserve = withReserve ? RESERVE : BigInt(0);
  const q = side === 'buy' ? quoteBuy(SOLD, amount, houseBps) : quoteSell(SOLD, amount, houseBps);
  const inputs: TradePlan['inputs'] = [{ outpoint: `${txid}_0`, sats: 1, what: 'pool tokens' }];
  if (withReserve) inputs.push({ outpoint: `${txid}_1`, sats: Number(RESERVE), what: 'pool BSV' });
  const outputs: TradePlan['outputs'] = [];
  const tokenAmt = SUPPLY - SOLD;
  if (side === 'buy') {
    outputs.push({ script: bsv21(COIN, q.tokens, BUY_TO).toHex(), sats: 1, what: 'to you' });
    outputs.push({ script: bsv21(COIN, tokenAmt - q.tokens, TOKEN_ADDR).toHex(), sats: 1, what: 'rest' });
    outputs.push({ script: p2pkh(RESERVE_ADDR), sats: Number(reserve + q.curveSats), what: 'BSV into the pool' });
  } else {
    outputs.push({ script: bsv21(COIN, tokenAmt + q.tokens, TOKEN_ADDR).toHex(), sats: 1, what: 'into pool' });
    outputs.push({ script: p2pkh(RESERVE_ADDR), sats: Number(reserve - q.curveSats), what: 'pool after' });
  }
  if (q.houseFee > 0n) outputs.push({ script: p2pkh(HOUSE_ADDRESS), sats: Number(q.houseFee), what: 'house' });
  outputs.push({ script: p2pkh(ROUTE_ADDR), sats: Number(q.routeFee), what: 'route' });
  outputs.push({ script: p2pkh(FUND_ADDR), sats: 2000, what: 'index' });
  const plan: TradePlan = {
    lease: 'lease-1',
    side,
    tokenId: COIN,
    sym: 'TEST',
    inputs,
    outputs,
    beef: beef.toHex(),
    quote: {
      tokens: q.tokens.toString(),
      curveSats: q.curveSats.toString(),
      houseFee: q.houseFee.toString(),
      routeFee: q.routeFee.toString(),
      userSats: q.userSats.toString(),
      soldAfter: q.soldAfter.toString(),
      indexFee: 2000,
    },
    expires: Date.now() + 90_000,
  };
  const ctx: PlanContext = {
    side,
    coinId: COIN,
    amount,
    boardSold: SOLD,
    slippageBps: 300,
    buyAddress: side === 'buy' ? BUY_TO : undefined,
    routeAddress: ROUTE_ADDR,
    mine: [ME],
    poolProven: true,
  };
  return { plan, ctx, q };
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const BUY = BigInt(1_000_000);
const SELL = BigInt(10_000_000);

describe('validatePlan: accepts the honest plan', () => {
  test('buy', () => {
    const { plan, ctx, q } = honest('buy', BUY);
    const c = validatePlan(plan, ctx);
    expect(c.quote.tokens).toBe(q.tokens);
    expect(c.sold).toBe(SOLD);
    expect(c.rows.length).toBe(plan.outputs.length);
    expect(c.rows[0].to).toBe(BUY_TO);
    expect(c.net <= BUY + BigInt(2000) + BigInt(2)).toBe(true);
  });
  test('sell', () => {
    const { plan, ctx, q } = honest('sell', SELL);
    const c = validatePlan(plan, ctx);
    expect(c.quote.userSats).toBe(q.userSats);
    expect(-c.net + BigInt(2000)).toBe(q.userSats);
  });
  test('first buy (no pool BSV input yet), vault route (unknown address)', () => {
    const { plan, ctx } = honest('buy', BUY, { reserve: false, sold: 0n });
    const c = validatePlan(plan, { ...ctx, routeAddress: null });
    // Nothing on chain says whose these addresses are: the person is told, and must agree to the first buy.
    expect(c.firstBuy).toBe(true);
    expect(c.rows.filter((r) => r.unchecked).map((r) => r.what)).toEqual([
      'BSV into the pool',
      'Coin route fee (0.30%)',
      'Token index fund',
    ]);
  });
  /** The plan with another coin as the pool's BSV input, its amount and outputs otherwise consistent. */
  const withPoolBsv = (sold: bigint, sats: bigint, o: { sameTx: boolean; to: string }) => {
    const { plan, ctx, q } = honest('buy', BUY, { reserve: false, sold });
    const p = clone(plan);
    const beef = Beef.fromString(p.beef, 'hex');
    const coin = { lockingScript: Script.fromHex(p2pkh(o.to)), satoshis: Number(sats) };
    if (o.sameTx) {
      const src = new Transaction();
      src.addOutput({ lockingScript: bsv21(COIN, SUPPLY - sold, TOKEN_ADDR), satoshis: 1 });
      src.addOutput(coin);
      beef.mergeTransaction(src);
      p.inputs[0].outpoint = `${src.id('hex')}_0`;
      p.inputs.push({ outpoint: `${src.id('hex')}_1`, sats: Number(sats), what: 'pool BSV' });
    } else {
      const src = new Transaction();
      src.addOutput(coin);
      beef.mergeTransaction(src);
      p.inputs.push({ outpoint: `${src.id('hex')}_0`, sats: Number(sats), what: 'pool BSV' });
    }
    p.beef = beef.toHex();
    p.outputs[2] = { ...p.outputs[2], script: p2pkh(o.to), sats: Number(sats + q.curveSats) };
    return () => validatePlan(p, ctx);
  };
  test('nothing sold yet is always a first buy, whatever the pool inputs', () => {
    expect(withPoolBsv(0n, 1n, { sameTx: false, to: addr() })).toThrow(/doesn’t fit/);
    expect(withPoolBsv(0n, 1n, { sameTx: true, to: addr() })).toThrow(/doesn’t fit/);
    // Every token sold back leaves the pool's BSV coin at 0 sats: still a first buy, still unchecked.
    const c = withPoolBsv(0n, 0n, { sameTx: true, to: RESERVE_ADDR })();
    expect(c.firstBuy).toBe(true);
    expect(c.rows.find((r) => r.what === 'BSV into the pool')?.unchecked).toBe(true);
  });
  test('later buys: the pool’s BSV is the coin its last trade left beside its tokens, of exactly the curve’s amount', () => {
    expect(withPoolBsv(SOLD, RESERVE, { sameTx: true, to: RESERVE_ADDR })().firstBuy).toBe(false);
    expect(withPoolBsv(SOLD, RESERVE, { sameTx: false, to: addr() })).toThrow(/doesn’t fit/);
    for (const sats of [1n, RESERVE - 1n, RESERVE + 1n])
      expect(withPoolBsv(SOLD, sats, { sameTx: true, to: addr() })).toThrow(/doesn’t fit/);
  });
  test('a pool nothing independent has confirmed: its address is unchecked and the person must agree', () => {
    const { plan, ctx } = honest('buy', BUY);
    const c = validatePlan(plan, { ...ctx, poolProven: undefined });
    expect([c.firstBuy, c.poolUnchecked]).toEqual([false, true]);
    expect(c.rows.find((r) => r.what === 'BSV into the pool')?.unchecked).toBe(true);
    const proven = validatePlan(plan, ctx);
    expect(proven.poolUnchecked).toBe(false);
    // The tokens were confirmed, not whose address it is: the row says exactly that.
    expect(proven.rows.filter((r) => r.note).map((r) => [r.what, r.note])).toEqual([
      ['BSV into the pool', 'the pool’s tokens are real'],
    ]);
    expect(c.rows.some((r) => r.note)).toBe(false);
    const sell = honest('sell', SELL);
    expect(validatePlan(sell.plan, { ...sell.ctx, poolProven: undefined }).poolUnchecked).toBe(false);
  });
  test('later buys and sells read the pool address from the chain', () => {
    for (const side of ['buy', 'sell'] as const) {
      const { plan, ctx } = honest(side, side === 'buy' ? BUY : SELL);
      const c = validatePlan(plan, ctx);
      expect(c.firstBuy).toBe(false);
      expect(c.rows.filter((r) => r.unchecked).map((r) => r.what)).toEqual(['Token index fund']);
    }
  });
});

describe('validatePlan: refuses malicious plans', () => {
  const bad = (
    side: 'buy' | 'sell',
    mutate: (p: TradePlan, c: PlanContext) => void,
    msg: RegExp,
    opts: { legacy?: boolean } = {},
  ) => {
    const { plan, ctx } = honest(side, side === 'buy' ? BUY : SELL, opts);
    const p = clone(plan);
    const c = { ...ctx };
    mutate(p, c);
    expect(() => validatePlan(p, c)).toThrow(msg);
  };
  test('extra output', () =>
    bad('buy', (p) => p.outputs.push({ script: p2pkh(addr()), sats: 50_000, what: 'tip' }), /unexpected output/));
  test('extra output on a sell', () =>
    bad('sell', (p) => p.outputs.push({ script: p2pkh(addr()), sats: 1, what: 'x' }), /unexpected output/));
  test('inflated legacy house fee', () =>
    bad('buy', (p) => (p.outputs[3].sats += 10_000), /output 3/, { legacy: true }));
  test('legacy house fee to another address', () =>
    bad('buy', (p) => (p.outputs[3].script = p2pkh(addr())), /wrong script or recipient/, { legacy: true }));
  test('route fee to another address', () =>
    bad('sell', (p) => (p.outputs[2].script = p2pkh(addr())), /wrong script or recipient/));
  test('inflated index fee (over the cap)', () =>
    bad(
      'buy',
      (p) => {
        p.outputs[4].sats = 50_000;
        p.quote.indexFee = 50_000;
      },
      /index fee is too high/,
    ));
  test('index fee not as quoted', () => bad('buy', (p) => (p.outputs[4].sats = 4000), /index fee output/));
  test('inflated BSV into the pool', () => bad('buy', (p) => (p.outputs[2].sats += 100_000), /output 2/));
  test('wrong token amount to the buyer', () =>
    bad(
      'buy',
      (p) => {
        const q = BigInt(p.quote.tokens) / BigInt(2);
        p.outputs[0].script = bsv21(COIN, q, BUY_TO).toHex();
      },
      /fewer tokens than your minimum/,
    ));
  test('slightly fewer tokens (within slippage) still not the curve amount', () =>
    bad(
      'buy',
      (p) => {
        p.outputs[0].script = bsv21(COIN, BigInt(p.quote.tokens) - BigInt(1), BUY_TO).toHex();
      },
      /output 0 does not send the tokens to your wallet/,
    ));
  test('wrong token id', () =>
    bad(
      'buy',
      (p) => {
        p.outputs[0].script = bsv21(`${'cd'.repeat(32)}_0`, BigInt(p.quote.tokens), BUY_TO).toHex();
      },
      /not this coin/,
    ));
  test('tokens to another recipient', () =>
    bad(
      'buy',
      (p) => {
        p.outputs[0].script = bsv21(COIN, BigInt(p.quote.tokens), addr()).toHex();
      },
      /not send the tokens to your wallet/,
    ));
  test('short sell payout (pool keeps more BSV)', () => bad('sell', (p) => (p.outputs[1].sats += 50_000), /output 1/));
  test('quote mismatch (tokens)', () =>
    bad('buy', (p) => (p.quote.tokens = (BigInt(p.quote.tokens) + BigInt(1)).toString()), /quote \(tokens\)/));
  test('quote mismatch (userSats)', () =>
    bad('sell', (p) => (p.quote.userSats = (BigInt(p.quote.userSats) - BigInt(1)).toString()), /quote \(userSats\)/));
  test('board sold faked low: on-chain fill worse than the slippage limit', () =>
    bad('buy', (_p, c) => (c.boardSold = BigInt(0)), /slippage/));
  test('pool input sats misreported', () => bad('sell', (p) => (p.inputs[1].sats += 1), /pool input 1/));
  test('pool input is the user own coin', () => bad('sell', (_p, c) => (c.mine = [RESERVE_ADDR]), /your own BSV/));
  test('different coin', () => bad('buy', (p) => (p.tokenId = `${'cd'.repeat(32)}_0`), /different coin/));
  test('other side', () => bad('buy', (p) => (p.side = 'sell'), /other side/));
  test('missing output', () => bad('sell', (p) => p.outputs.splice(2, 1), /output 2|output 3/));
});

describe('house fee: none since 8 Dec 2026, legacy 0.70% accepted only while servers move over', () => {
  const tbRows = (rows: { to: string }[]) => rows.filter((r) => r.to === HOUSE_ADDRESS);
  test('a no-house plan passes and pays bCorp nothing', () => {
    for (const side of ['buy', 'sell'] as const) {
      const { plan, ctx } = honest(side, side === 'buy' ? BUY : SELL);
      expect(plan.quote.houseFee).toBe('0');
      const c = validatePlan(plan, ctx);
      expect(c.legacyHouseFee).toBe(false);
      expect(c.quote.houseFee).toBe(0n);
      expect(tbRows(c.rows)).toEqual([]);
    }
  });
  test('a legacy plan passes only with the exact 0.70% house output, shown as its own row', () => {
    const { plan, ctx } = honest('buy', BUY, { legacy: true });
    const c = validatePlan(plan, ctx);
    expect(c.legacyHouseFee).toBe(true);
    expect(tbRows(c.rows)).toEqual([{ what: 'TokenBlaster fee (0.70%)', to: HOUSE_ADDRESS, sats: 7_000 }]);
    const s = honest('sell', SELL, { legacy: true });
    expect(validatePlan(s.plan, s.ctx).legacyHouseFee).toBe(true);
  });
  test('legacy quote with the house output dropped: refused', () => {
    const { plan, ctx } = honest('buy', BUY, { legacy: true });
    plan.outputs.splice(3, 1);
    expect(() => validatePlan(plan, ctx)).toThrow(/Refusing to sign/);
  });
  test('no-house quote but a house output slipped in (where the old server put it, or at the end): refused', () => {
    const fee = { script: p2pkh(HOUSE_ADDRESS), sats: 7_000, what: 'house' };
    const a = honest('buy', BUY);
    a.plan.outputs.splice(3, 0, fee);
    expect(() => validatePlan(a.plan, a.ctx)).toThrow(/Refusing to sign/);
    const b = honest('buy', BUY);
    b.plan.outputs.push(fee);
    expect(() => validatePlan(b.plan, b.ctx)).toThrow(/unexpected output/);
  });
  test('any other house rate: refused', () => {
    const { plan, ctx } = honest('buy', BUY, { legacy: true });
    const q = quoteBuy(SOLD, BUY, 50n);
    plan.quote = { ...plan.quote, tokens: `${q.tokens}`, curveSats: `${q.curveSats}`, houseFee: `${q.houseFee}` };
    plan.quote.userSats = `${q.userSats}`;
    plan.quote.soldAfter = `${q.soldAfter}`;
    expect(() => validatePlan(plan, ctx)).toThrow(/quote/);
  });
  test('index fund paid to bCorp: refused', () => {
    const { plan, ctx } = honest('buy', BUY);
    plan.outputs[4].script = p2pkh(HOUSE_ADDRESS);
    expect(() => validatePlan(plan, ctx)).toThrow(/pays TokenBlaster/);
  });
  test('vault route (address not known in advance) paid to bCorp: refused', () => {
    const { plan, ctx } = honest('buy', BUY);
    plan.outputs[3].script = p2pkh(HOUSE_ADDRESS);
    expect(() => validatePlan(plan, { ...ctx, routeAddress: null })).toThrow(/pays TokenBlaster/);
  });
  test('tokens already sold but no pool BSV in the plan: refused', () => {
    const { plan, ctx } = honest('buy', BUY, { reserve: false });
    expect(() => validatePlan(plan, ctx)).toThrow(/pool’s BSV is missing/);
  });
  test('first buy whose pool BSV goes to bCorp: refused', () => {
    const { plan, ctx } = honest('buy', BUY, { reserve: false, sold: 0n });
    plan.outputs[2].script = p2pkh(HOUSE_ADDRESS);
    expect(() => validatePlan(plan, { ...ctx, routeAddress: null })).toThrow(/pays TokenBlaster/);
  });
  test('a coin bCorp launched with its signed creator route to bCorp: allowed, and the row says so', () => {
    const { plan, ctx } = honest('buy', BUY);
    plan.outputs[3].script = p2pkh(HOUSE_ADDRESS);
    const c = validatePlan(plan, { ...ctx, routeAddress: HOUSE_ADDRESS });
    expect(tbRows(c.rows).map((r) => (r as { what: string }).what)).toEqual([
      'Coin route fee (0.30%), to TokenBlaster as this coin’s creator',
    ]);
  });
  test('slippage floors follow the plan’s fee rate', () => {
    const now = minimums('buy', SOLD, BUY, 300);
    const old = minimums('buy', SOLD, BUY, 300, LEGACY_HOUSE_BPS);
    expect(old.minTokens < now.minTokens).toBe(true);
    const s = honest('sell', SELL);
    expect(validatePlan(s.plan, s.ctx).minSats).toBe(minimums('sell', SOLD, SELL, 300).minSats);
    const l = honest('sell', SELL, { legacy: true });
    expect(validatePlan(l.plan, l.ctx).minSats).toBe(minimums('sell', SOLD, SELL, 300, LEGACY_HOUSE_BPS).minSats);
  });
});

describe('sell payout', () => {
  test('needs a P2PKH to the user with at least minSats', () => {
    const fixed = 5;
    const pad = Array.from({ length: fixed }, () => ({ lockingScript: Script.fromHex(p2pkh(addr())), satoshis: 1 }));
    const pay = payoutOutput(ME, BigInt(5000));
    const ok = [...pad, { lockingScript: Script.fromHex(pay.script), satoshis: 5000 }];
    expect(checkSellPayout(ok, fixed, ME, BigInt(5000))).toBe(true);
    expect(checkSellPayout(ok, fixed, ME, BigInt(5001))).toBe(false);
    const elsewhere = [...pad, { lockingScript: Script.fromHex(p2pkh(addr())), satoshis: 5000 }];
    expect(checkSellPayout(elsewhere, fixed, ME, BigInt(1))).toBe(false);
  });
  test('minimums follow the shown quote', () => {
    const m = minimums('sell', SOLD, SELL, 300);
    expect(m.minSats).toBe((m.ref.userSats * BigInt(9700)) / BigInt(10_000));
  });
});

/** The token index's word on every coin it is asked about. */
type PoolIndex = NonNullable<Parameters<typeof prepareTrade>[0]['tokenStates']>;
const says =
  (state: string): PoolIndex =>
  async (_id, ops) =>
    new Map(ops.map((op) => [op, state]));

describe('trade() refuses a malicious server plan before the wallet signs anything', () => {
  const realFetch = globalThis.fetch;
  // A visitor the region check let through (region/region.ts; the UK / unknown case is regionGate.test.ts).
  beforeAll(() => __setRegionStatusForTests('allowed'));
  afterAll(() => __setRegionStatusForTests('checking'));
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const run = async (
    mutate: (p: TradePlan) => void,
    opts: {
      legacy?: boolean;
      reserve?: boolean;
      sold?: bigint;
      agree?: 'this quote' | 'another quote';
      index?: PoolIndex | null;
    } = {},
  ) => {
    const { plan } = honest('buy', BUY, opts);
    const steps: string[] = [];
    let prepared: { minTokens?: string } = {};
    let created = 0;
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      const b = JSON.parse(init.body);
      steps.push(b.step);
      if (b.step !== 'prepare') return new Response('{}');
      prepared = b;
      const p = clone(plan);
      // The plan's buyer output must be to the fresh key the client asked for.
      p.outputs[0].script = bsv21(COIN, BigInt(p.quote.tokens), b.to).toHex();
      mutate(p);
      return new Response(JSON.stringify({ plan: p }));
    }) as unknown as typeof fetch;
    const pub = PrivateKey.fromRandom().toPublicKey().toString();
    const client = {
      getPublicKey: async () => ({ publicKey: pub }),
      createAction: async () => {
        created++;
        throw new Error('should not be reached');
      },
    } as unknown as WalletInterface;
    const err = await prepareTrade(
      {
        client,
        address: ME,
        publicKey: pub,
        tokenStates: opts.index === null ? undefined : (opts.index ?? says('valid')),
      },
      { id: COIN, sym: 'TEST', routeAddress: ROUTE_ADDR },
      'buy',
      BUY,
      opts.sold ?? SOLD,
      300,
    )
      .then((p) =>
        executeTrade({
          ...p,
          // What another quote's tick would leave behind: the same plan, checked separately.
          poolAgreed: opts.agree === 'this quote' ? p.checked : opts.agree ? { ...p.checked } : undefined,
        }),
      )
      .then(
        () => null,
        (e: Error) => e,
      );
    return { err, created, steps, prepared };
  };
  test('extra output: refused, pool released, wallet never asked', async () => {
    const r = await run((p) => p.outputs.push({ script: p2pkh(addr()), sats: 99_999, what: 'x' }));
    expect(r.err?.message).toMatch(/Refusing to sign/);
    expect(r.created).toBe(0);
    expect(r.steps).toEqual(['prepare', 'cancel']);
  });
  test('inflated fee: refused', async () => {
    const r = await run((p) => (p.outputs[3].sats *= 2));
    expect(r.err?.message).toMatch(/Refusing to sign/);
    expect(r.created).toBe(0);
  });
  test('honest plan reaches the wallet', async () => {
    const r = await run(() => undefined);
    expect(r.created).toBe(1);
    expect(r.err?.message).toBe('should not be reached');
  });
  test('a first buy reaches the wallet only once the person has agreed to the unchecked pool address', async () => {
    const first = { reserve: false, sold: 0n };
    const no = await run(() => undefined, first);
    expect(no.err?.message).toContain(FIRST_BUY_UNCONFIRMED);
    expect(no.created).toBe(0);
    expect(no.steps).toEqual(['prepare', 'cancel']);
    const stale = await run(() => undefined, { ...first, agree: 'another quote' });
    expect(stale.err?.message).toContain(FIRST_BUY_UNCONFIRMED);
    expect(stale.created).toBe(0);
    expect((await run(() => undefined, { ...first, agree: 'this quote' })).created).toBe(1);
    // The panel's tick is for the plan on screen, so a new quote starts unticked.
    const panel = readFileSync(new URL('./LaunchpadPanel.tsx', import.meta.url), 'utf8');
    expect(panel).toContain('const poolOk = !!prepared && poolAgreed === prepared.checked;');
    expect(panel).toContain('checked={poolOk}');
    expect(panel).toContain('setPoolAgreed(e.target.checked ? prepared.checked : null)');
    expect(panel).toContain('executeTrade({ ...p, poolAgreed }, setStatus)');
    expect(panel).toContain('disabled={prepared.checked.poolUnchecked && !poolOk}');
  });
  test('a later buy needs no tick once the token index has the pool’s coin; without its word, it does', async () => {
    const asked: [string, string[]][] = [];
    const index: PoolIndex = async (id, ops) => (asked.push([id, ops]), new Map(ops.map((op) => [op, 'Valid'])));
    expect((await run(() => undefined, { index })).created).toBe(1);
    expect(asked[0][0]).toBe(COIN);
    expect(asked[0][1]).toHaveLength(1);
    for (const silent of [
      null,
      says('unknown'),
      async () => new Map<string, string>(),
      async () => Promise.reject(new Error('down')),
    ]) {
      const no = await run(() => undefined, { index: silent });
      expect(no.err?.message).toContain(POOL_UNCONFIRMED);
      expect(no.created).toBe(0);
      expect((await run(() => undefined, { index: silent, agree: 'this quote' })).created).toBe(1);
    }
    // It may have answered without knowing the coin: the words are true either way.
    expect(POOL_UNCONFIRMED).toStartWith(POOL_NOT_CONFIRMED);
    expect(POOL_NOT_CONFIRMED).toBe('The token index can’t confirm this coin’s pool.');
    // The panel asks the wallet's own index, not the trade server.
    const panel = readFileSync(new URL('./LaunchpadPanel.tsx', import.meta.url), 'utf8');
    expect(panel).toContain('{r.note && ` (${r.note})`}');
    expect(panel).toContain(': POOL_NOT_CONFIRMED}');
    expect(panel).toMatch(/tokenStates: [\s\S]{0,160}bsv21\.getOutputStatus\(/);
  });
  test('a pool coin that holds more tokens than it was given: refused', async () => {
    const r = await run((p) => {
      const from = new Transaction();
      from.addOutput({ lockingScript: bsv21(COIN, 5n, TOKEN_ADDR), satoshis: 1 });
      const src = new Transaction();
      src.addInput({ sourceTransaction: from, sourceOutputIndex: 0, unlockingScript: new UnlockingScript([]) });
      src.addOutput({ lockingScript: bsv21(COIN, SUPPLY - SOLD, TOKEN_ADDR), satoshis: 1 });
      src.addOutput({ lockingScript: Script.fromHex(p2pkh(RESERVE_ADDR)), satoshis: Number(RESERVE) });
      const beef = new Beef();
      beef.mergeTransaction(src);
      p.beef = beef.toHex();
      p.inputs[0].outpoint = `${src.id('hex')}_0`;
      p.inputs[1].outpoint = `${src.id('hex')}_1`;
    });
    expect(r.err?.message).toMatch(/Refusing to sign/);
    expect(r.created).toBe(0);
    expect(r.steps).toEqual(['prepare', 'cancel']);
  });
  test('a server still on the legacy 0.70% fee: the plan reaches the wallet too (transition)', async () => {
    const r = await run(() => undefined, { legacy: true });
    expect(r.created).toBe(1);
    // The fail-fast floor sent to the server is the looser legacy one, so an old server still quotes.
    expect(r.prepared.minTokens).toBe(minimums('buy', SOLD, BUY, 300, LEGACY_HOUSE_BPS).minTokens.toString());
  });
});

describe('CURVE_COINS_ENABLED gating', () => {
  test('is the inverse of STORE_BUILD in this build', () => {
    expect(CURVE_COINS_ENABLED).toBe(!STORE_BUILD);
  });
  test('derives from the same env as STORE_BUILD', () => {
    const src = readFileSync(new URL('../../storeBuild.ts', import.meta.url), 'utf8');
    const cond = (name: string) => {
      const m = new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(src);
      return (m?.[1] ?? '').replace(/\s+/g, ' ').trim();
    };
    expect(cond('STORE_BUILD')).toContain("import.meta.env.VITE_STORE_BUILD === '1'");
    expect(cond('CURVE_COINS_ENABLED')).toBe(cond('STORE_BUILD'));
  });
  test('the market only loads the panel behind the flag', () => {
    const src = readFileSync(new URL('../MarketPage.tsx', import.meta.url), 'utf8');
    expect(src).toContain('const CurvePanel = CURVE_COINS_ENABLED ? lazy(loadCurvePanel) : null;');
  });
});

describe('bsv20Json reads only the one real envelope', () => {
  const h = (t: string) => Buffer.from(t, 'utf8').toString('hex');
  const addr = PrivateKey.fromRandom().toAddress();
  const lock = new P2PKH().lock(addr).toASM();
  const env = (json: string, ct = 'application/bsv-20') =>
    `OP_0 OP_IF ${h('ord')} OP_1 ${h(ct)} OP_0 ${h(json)} OP_ENDIF`;
  const deploy = JSON.stringify({ p: 'bsv-20', op: 'deploy+mint', sym: 'TEST', amt: '1000000000', dec: '0' });
  const fake = JSON.stringify({ p: 'bsv-20', op: 'deploy+mint', amt: '1' });

  test('a transfer and a deploy+mint in the standard shape parse', () => {
    const id = `${'ab'.repeat(32)}_1`;
    expect(bsv20Json(bsv21(id, 5n, addr).toHex())).toEqual({ p: 'bsv-20', op: 'transfer', id, amt: '5' });
    expect(bsv20Json(Script.fromASM(`${env(deploy)} ${lock}`).toHex())).toMatchObject({
      op: 'deploy+mint',
      amt: '1000000000',
    });
  });

  test('JSON anywhere else is never read', () => {
    const cases = [
      `${env(fake)} ${env(deploy)} ${lock}`, // a second envelope
      `${lock} OP_RETURN ${h(fake)}`, // OP_RETURN text
      `OP_0 OP_IF ${h(fake)} OP_ENDIF ${env(deploy)} ${lock}`, // dead branch before the envelope
      `${env(deploy)} ${lock} OP_RETURN ${h(fake)}`, // a tail after the lock
      `${env(deploy, 'text/plain')} ${lock}`, // wrong content type
      `${env(`${fake} trailing`)} ${lock}`, // body is not only JSON
      `${env(JSON.stringify({ p: 'bsv-21', amt: '1' }))} ${lock}`, // not bsv-20
      `${env(deploy)} OP_DROP ${lock}`, // not a bare P2PKH after the envelope
    ];
    for (const asm of cases) expect(bsv20Json(Script.fromASM(asm).toHex())).toBeNull();
    expect(bsv20Json('zz')).toBeNull();
    expect(bsv20Json('')).toBeNull();
  });
});
