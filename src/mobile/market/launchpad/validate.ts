/**
 * Money safety for BlastPad trades: the server proposes a plan (pool inputs + fixed outputs); before
 * the user is asked to confirm, and before anything is signed, the plan is rebuilt here from our own
 * curve maths and the pool's on-chain state (the pool coins in the plan's BEEF), and refused unless
 * every output is exactly what the curve and the fee rules allow. Nothing in the plan is trusted:
 * not its quote, not the board's `sold`, not the satoshis it claims for the pool inputs.
 */
import { Beef, P2PKH, Script, Utils } from '@bsv/sdk';
import {
  HOUSE_ADDRESS,
  HOUSE_BPS,
  LEGACY_HOUSE_BPS,
  MAX_INDEX_FEE,
  SUPPLY,
  exactBsv,
  exactTokens,
  poolSats,
  quoteBuy,
  quoteSell,
  type Quote,
} from './curve';
import { bsv21 } from './tokens';
import type { TradePlan } from './shape';

export { HOUSE_ADDRESS, MAX_INDEX_FEE };
/** Dust the token coins add (1 sat each), the only slack allowed on top of amount + index fee. */
export const ALLOWANCE = BigInt(2);

export class PlanError extends Error {}
const refuse = (why: string): never => {
  throw new PlanError(`Refusing to sign: ${why}`);
};

/** One output as the user will see it before confirming. */
export type PlanRow = {
  what: string;
  to: string;
  sats: number;
  tokens?: bigint;
  /** The address is only the server's word: nothing on chain or in our own records says whose it is. */
  unchecked?: boolean;
  /** What was checked about it, when that is less than whose address it is. */
  note?: string;
};
export type CheckedPlan = {
  quote: Quote; // our quote, at the pool's on-chain state
  sold: bigint; // tokens sold, from the pool's token coin
  indexFee: number;
  /** Total BSV that leaves the wallet for the plan's outputs (buy), or the pool's net payout (sell, negative). */
  net: bigint;
  rows: PlanRow[];
  /** Sell: the least the payout may be (the slippage floor at the plan's fee rate). 0 for a buy. */
  minSats: bigint;
  /** True when the plan still carries the old 0.70% house fee (a server not yet on HOUSE_BPS 0). */
  legacyHouseFee: boolean;
  /**
   * The first buy of a coin: nothing is sold yet, so no trade of the pool's says which address its BSV goes to, and
   * the one that takes the whole purchase can't be checked.
   */
  firstBuy: boolean;
  /**
   * A buy whose pool nothing independent confirms: the first buy, or a later one while the token index can't confirm
   * that the pool's tokens are real. The person must be told and agree before it is signed (executeTrade refuses without it).
   */
  poolUnchecked: boolean;
};

const OP_IF = 0x63;
const OP_ENDIF = 0x68;
const OP_1 = 0x51;
const P2PKH_OPS = [0x76, 0xa9, 20, 0x88, 0xac]; // OP_DUP OP_HASH160 <20 bytes> OP_EQUALVERIFY OP_CHECKSIG

/**
 * The BSV-20 JSON of a token coin's script (hex), read the way the indexer reads it, or null. The script must be
 * exactly one 1Sat envelope (OP_0 OP_IF "ord" OP_1 "application/bsv-20" OP_0 <json> OP_ENDIF) followed by a bare
 * P2PKH, the shape every BSV-21 deploy and transfer here has; the whole body must be the JSON. Text found anywhere
 * else in a script (a second envelope, a push in a dead branch, an OP_RETURN) is never read.
 */
export function bsv20Json(hex: string): { op?: string; id?: string; amt?: string } | null {
  let ch: { op: number; data?: number[] }[];
  try {
    ch = Script.fromHex(hex).chunks;
  } catch {
    return null;
  }
  const text = (c?: { data?: number[] }) => (c?.data ? Utils.toUTF8(c.data) : null);
  if (ch.length !== 13) return null;
  if (ch[0].op !== 0 || ch[0].data?.length || ch[1].op !== OP_IF || text(ch[2]) !== 'ord') return null;
  if (ch[3].op !== OP_1 || text(ch[4]) !== 'application/bsv-20') return null;
  if (ch[5].op !== 0 || ch[5].data?.length || !ch[6].data?.length || ch[7].op !== OP_ENDIF) return null;
  if (!P2PKH_OPS.every((op, i) => (i === 2 ? ch[8 + i].data?.length === 20 : ch[8 + i].op === op))) return null;
  try {
    const j: unknown = JSON.parse(text(ch[6])!);
    if (!j || typeof j !== 'object' || Array.isArray(j) || (j as { p?: unknown }).p !== 'bsv-20') return null;
    return j as { op?: string; id?: string; amt?: string };
  } catch {
    return null;
  }
}

const p2pkhHex = (address: string) => new P2PKH().lock(address).toHex();
/** The address of a bare P2PKH script, or null. */
export const p2pkhAddress = (hex: string): string | null =>
  /^76a914[0-9a-f]{40}88ac$/.test(hex) ? Utils.toBase58Check(Utils.toArray(hex.slice(6, 46), 'hex'), [0]) : null;
/** The address of the P2PKH lock that ends an inscription script, or null. */
const trailingAddress = (hex: string): string | null => (hex.length > 50 ? p2pkhAddress(hex.slice(-50)) : null);

const isInt = (s: unknown) => typeof s === 'string' && /^\d+$/.test(s);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export type PlanContext = {
  side: 'buy' | 'sell';
  coinId: string;
  amount: bigint; // buy: sats to spend (fees included); sell: tokens
  /** The board's `sold`, which the user's on-screen quote was made from (slippage reference). */
  boardSold: bigint;
  slippageBps: number;
  /** Buy: the fresh address the tokens go to. */
  buyAddress?: string;
  /** The coin's route fee address when known (creator route); otherwise any P2PKH of the exact fee. */
  routeAddress?: string | null;
  /** Buy: the token index, not the trade server, has the pool's token coin as real (client.ts poolBacking). */
  poolProven?: boolean;
  /** Addresses of this wallet: no pool input may be locked to them. */
  mine?: string[];
};

/**
 * Minimum fill for the slippage limit, from the quote the user was shown. `houseBps` is HOUSE_BPS (0) except while
 * checking a plan from a server still on the legacy 0.70% house fee.
 */
export function minimums(
  side: 'buy' | 'sell',
  boardSold: bigint,
  amount: bigint,
  slippageBps: number,
  houseBps: bigint = HOUSE_BPS,
) {
  const ref = side === 'buy' ? quoteBuy(boardSold, amount, houseBps) : quoteSell(boardSold, amount, houseBps);
  const keep = BigInt(10_000 - slippageBps);
  return {
    ref,
    minTokens: side === 'buy' ? (ref.tokens * keep) / BigInt(10_000) : BigInt(0),
    minSats: side === 'sell' ? (ref.userSats * keep) / BigInt(10_000) : BigInt(0),
  };
}

/**
 * Check the server's plan. Throws PlanError (message starts "Refusing to sign") on anything that is
 * not exactly the curve trade the user asked for; returns the checked quote and the rows to show.
 */
export function validatePlan(plan: TradePlan, ctx: PlanContext): CheckedPlan {
  const { side, coinId, amount } = ctx;
  if (!plan || typeof plan !== 'object') return refuse('no trade plan.');
  if (plan.side !== side) refuse('the plan is for the other side of the trade.');
  if (plan.tokenId !== coinId) refuse('the plan is for a different coin.');
  if (!Array.isArray(plan.inputs) || !Array.isArray(plan.outputs)) refuse('malformed plan.');
  if (plan.inputs.length < 1 || plan.inputs.length > 2) refuse('unexpected pool inputs.');
  if (side === 'sell' && plan.inputs.length !== 2) refuse('the pool has no BSV to pay you.');
  if (side === 'buy' && (!ctx.buyAddress || !/^1/.test(ctx.buyAddress))) refuse('no address for your tokens.');

  // The pool's state, from its coins (the plan's BEEF), not from anything the server says.
  let beef: Beef;
  try {
    beef = Beef.fromString(plan.beef, 'hex');
  } catch {
    return refuse('the pool history does not parse.');
  }
  const source = (outpoint: string) => {
    const m = /^([0-9a-f]{64})_(\d+)$/.exec(outpoint ?? '');
    if (!m) return refuse(`bad pool input ${outpoint}.`);
    const tx = beef.findTxid(m[1])?.tx;
    if (!tx || tx.id('hex') !== m[1]) return refuse('the pool history is missing.');
    const out = tx.outputs[Number(m[2])];
    if (!out) return refuse('the pool history is missing.');
    return { script: out.lockingScript.toHex(), sats: BigInt(out.satoshis ?? 0) };
  };
  const mine = new Set((ctx.mine ?? []).filter(Boolean));

  const tok = source(plan.inputs[0].outpoint);
  const j = bsv20Json(tok.script);
  const tokenAddr = trailingAddress(tok.script);
  const isPoolToken =
    !!j &&
    !!tokenAddr &&
    isInt(j.amt) &&
    ((j.op === 'transfer' && j.id === coinId && tok.script === bsv21(coinId, BigInt(j.amt!), tokenAddr).toHex()) ||
      (j.op === 'deploy+mint' && plan.inputs[0].outpoint === coinId));
  if (!isPoolToken) refuse('the first input is not this coin’s pool.');
  if (mine.has(tokenAddr!)) refuse('the plan spends your own coin as the pool’s.');
  const poolTokens = BigInt(j!.amt!);
  if (poolTokens > SUPPLY || tok.sats !== BigInt(1)) refuse('the pool’s token coin is not a curve pool.');

  let reserveAddr: string | null = null;
  let reserve = BigInt(0);
  if (plan.inputs.length === 2) {
    const r = source(plan.inputs[1].outpoint);
    reserveAddr = p2pkhAddress(r.script);
    if (!reserveAddr) refuse('the pool’s BSV input is not a plain coin.');
    if (mine.has(reserveAddr!)) refuse('the plan spends your own BSV as the pool’s.');
    reserve = r.sats;
  }
  plan.inputs.forEach((inp, i) => {
    const actual = i === 0 ? tok.sats : reserve;
    if (BigInt(inp.sats) !== actual) refuse(`pool input ${i} is worth ${actual} sats, not ${inp.sats}.`);
  });

  // Our quote at the pool's on-chain state; slippage against what the user was shown. No house fee (HOUSE_BPS 0),
  // unless the server quotes a house fee: then it must be exactly the legacy 0.70% (transition, see curve.ts) and
  // the house output below is shown on the sheet. Any other rate fails the exact quote check.
  const sold = SUPPLY - poolTokens;
  const firstBuy = side === 'buy' && sold === BigInt(0);
  const poolUnchecked = side === 'buy' && (firstBuy || !ctx.poolProven);
  // Every curve trade leaves the pool's tokens and its BSV side by side in one transaction, the BSV exactly what the
  // curve holds at that point (0 once everything is sold back). Money goes only to a coin that is that one.
  if (side === 'buy' && reserveAddr) {
    const txidOf = (i: number) => plan.inputs[i].outpoint.split('_')[0];
    if (txidOf(0) !== txidOf(1) || reserve !== poolSats(sold)) refuse('the pool’s BSV doesn’t fit its last trade.');
  }
  const pq = plan.quote ?? ({} as TradePlan['quote']);
  const legacy = String(pq.houseFee) !== '0';
  const houseBps = legacy ? LEGACY_HOUSE_BPS : HOUSE_BPS;
  const q = side === 'buy' ? quoteBuy(sold, amount, houseBps) : quoteSell(sold, amount, houseBps);
  const { minTokens, minSats } = minimums(side, ctx.boardSold, amount, ctx.slippageBps, houseBps);
  if (side === 'buy' && (q.tokens <= BigInt(0) || q.tokens < minTokens))
    refuse('the price moved past your slippage limit.');
  if (side === 'sell' && (q.tokens !== amount || q.userSats <= BigInt(0) || q.userSats < minSats))
    refuse('the price moved past your slippage limit.');

  // The server's quote must be ours, exactly.
  for (const k of ['tokens', 'curveSats', 'houseFee', 'routeFee', 'userSats', 'soldAfter'] as const) {
    if (String(pq[k]) !== q[k].toString()) refuse(`the server’s quote (${k}) does not match the curve.`);
  }
  const indexFee = pq.indexFee;
  if (!Number.isInteger(indexFee) || indexFee < 0 || indexFee > MAX_INDEX_FEE) refuse('the index fee is too high.');

  // Rebuild the fixed outputs. Fees go to known addresses with exact amounts; nothing else is allowed.
  type Want = {
    script: string | null;
    sats: bigint;
    what: string;
    to: string;
    tokens?: bigint;
    bcorpOk?: boolean;
    unchecked?: boolean;
    note?: string;
  };
  const want: Want[] = [];
  if (side === 'buy') {
    const to = ctx.buyAddress!;
    want.push({
      script: bsv21(coinId, q.tokens, to).toHex(),
      sats: BigInt(1),
      what: 'Tokens to you',
      to,
      tokens: q.tokens,
    });
    const rest = poolTokens - q.tokens;
    if (rest < BigInt(0)) refuse('the pool does not hold that many tokens.');
    if (rest > BigInt(0))
      want.push({
        script: bsv21(coinId, rest, tokenAddr!).toHex(),
        sats: BigInt(1),
        what: 'Rest of the tokens back to the pool',
        to: tokenAddr!,
        tokens: rest,
      });
    const addr = reserveAddr;
    // Tokens already sold were paid for: such a pool holds a BSV coin, and leaving it out hides where it is.
    if (!addr && sold > BigInt(0)) refuse('the pool’s BSV is missing.');
    want.push({
      script: addr ? p2pkhHex(addr) : null,
      sats: reserve + q.curveSats,
      what: 'BSV into the pool',
      to: addr ?? '',
      unchecked: poolUnchecked,
      note: poolUnchecked ? undefined : 'the pool’s tokens are real',
    });
  } else {
    want.push({
      script: bsv21(coinId, poolTokens + q.tokens, tokenAddr!).toHex(),
      sats: BigInt(1),
      what: 'Your tokens into the pool',
      to: tokenAddr!,
      tokens: poolTokens + q.tokens,
    });
    if (reserve < q.curveSats) refuse('the pool holds less BSV than this sell pays.');
    want.push({
      script: p2pkhHex(reserveAddr!),
      sats: reserve - q.curveSats,
      what: 'The pool’s BSV after paying you',
      to: reserveAddr!,
    });
  }
  // Transition only: a server still on the legacy fee. Exact amount, exact address, its own row on the sheet.
  if (legacy && q.houseFee > BigInt(0))
    want.push({
      script: p2pkhHex(HOUSE_ADDRESS),
      sats: q.houseFee,
      what: 'TokenBlaster fee (0.70%)',
      to: HOUSE_ADDRESS,
      bcorpOk: true,
    });
  if (q.routeFee > BigInt(0)) {
    // A coin bCorp launched itself may route its 0.30% to bCorp's address; the row says so.
    const toBcorp = ctx.routeAddress === HOUSE_ADDRESS;
    want.push({
      script: ctx.routeAddress ? p2pkhHex(ctx.routeAddress) : null,
      sats: q.routeFee,
      what: toBcorp ? 'Coin route fee (0.30%), to TokenBlaster as this coin’s creator' : 'Coin route fee (0.30%)',
      to: ctx.routeAddress ?? '',
      bcorpOk: toBcorp,
    });
  }

  const outs = plan.outputs;
  const rows: PlanRow[] = [];
  let i = 0;
  for (; i < want.length; i++) {
    const w = want[i];
    const o = outs[i];
    if (!o) refuse(`output ${i} (${w.what}) is missing.`);
    if (!Number.isSafeInteger(o.sats) || BigInt(o.sats) !== w.sats)
      refuse(`output ${i} (${w.what}) is ${o.sats} sats, expected ${w.sats}.`);
    let to = w.to;
    let unchecked = !!w.unchecked;
    if (w.script === null) {
      // Pool reserve on a first buy / a vault route: any plain P2PKH that isn't ours.
      const a = p2pkhAddress(o.script);
      if (!a) refuse(`output ${i} (${w.what}) is not a plain payment.`);
      if (mine.has(a!)) refuse(`output ${i} (${w.what}) has the wrong recipient.`);
      to = a!;
      unchecked = true;
    } else if (o.script !== w.script) {
      if (i === 0 && side === 'buy') {
        const jj = bsv20Json(o.script);
        if (!jj || jj.id !== coinId) refuse('the tokens in output 0 are not this coin.');
        if (!isInt(jj!.amt) || BigInt(jj!.amt!) < minTokens) refuse('output 0 carries fewer tokens than your minimum.');
        refuse('output 0 does not send the tokens to your wallet.');
      }
      refuse(`output ${i} (${w.what}) has the wrong script or recipient.`);
    }
    // No hidden fee: nothing pays bCorp's address unless the row above names it (legacy house fee, creator route).
    if (!w.bcorpOk && (to === HOUSE_ADDRESS || trailingAddress(o.script) === HOUSE_ADDRESS))
      refuse(`output ${i} (${w.what}) pays TokenBlaster, which this trade does not charge.`);
    rows.push({
      what: w.what,
      to,
      sats: o.sats,
      ...(w.tokens !== undefined ? { tokens: w.tokens } : {}),
      ...(unchecked ? { unchecked } : {}),
      ...(w.note ? { note: w.note } : {}),
    });
  }
  // Optional last output: the token's index fund, capped and exactly the quoted index fee.
  if (outs.length > i) {
    const o = outs[i];
    const a = p2pkhAddress(o.script);
    if (!a || mine.has(a)) refuse('the index fee output is not a plain payment.');
    if (a === HOUSE_ADDRESS) refuse('the index fee output pays TokenBlaster, which this trade does not charge.');
    if (o.sats !== indexFee) refuse(`the index fee output is ${o.sats} sats, quoted ${indexFee}.`);
    rows.push({ what: 'Token index fund', to: a!, sats: o.sats, unchecked: true });
    i++;
  } else if (indexFee !== 0) refuse('the index fee is quoted but not paid.');
  if (outs.length !== i) refuse(`the plan has ${outs.length - i} unexpected output(s).`);

  // Total BSV the wallet funds for the fixed outputs, net of the pool's inputs.
  const outSum = outs.reduce((n, o) => n + BigInt(o.sats), BigInt(0));
  const net = outSum - tok.sats - reserve;
  if (side === 'buy' && net > amount + BigInt(indexFee) + ALLOWANCE)
    refuse(`the trade would take ${exactBsv(net)} from your wallet, more than ${exactBsv(amount)} + index fee.`);
  if (side === 'sell' && -net + BigInt(indexFee) < q.userSats) refuse('the pool does not release your payout.');
  return {
    quote: q,
    sold,
    indexFee,
    net,
    rows,
    minSats,
    legacyHouseFee: legacy,
    firstBuy,
    poolUnchecked,
  };
}

/** The P2PKH payout the client adds to a sell (to the user's own address). */
export const payoutOutput = (address: string, sats: bigint) => ({ script: p2pkhHex(address), sats });

/**
 * After the wallet built the transaction: a sell must pay at least `minSats` to the user's own
 * address (a P2PKH output), on top of the plan's fixed outputs.
 */
export function checkSellPayout(
  outputs: { lockingScript: Script; satoshis?: number }[],
  fixed: number,
  address: string,
  minSats: bigint,
): boolean {
  const lock = p2pkhHex(address);
  return outputs.slice(fixed).some((o) => o.lockingScript.toHex() === lock && BigInt(o.satoshis ?? 0) >= minSats);
}

export const describeRow = (r: PlanRow, sym: string) =>
  r.tokens !== undefined
    ? `${exactTokens(r.tokens)} $${sym} → ${short(r.to)}`
    : `${exactBsv(BigInt(r.sats))} → ${r.to ? short(r.to) : '?'}`;
