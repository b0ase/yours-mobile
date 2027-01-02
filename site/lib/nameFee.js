// Paymail name prices (owner pricing, 27 Oct 2026): priced by the NAME, not by how many a key holds.
// 5+ characters: free. 4: $10. 3: $100. 1-2: $1000. Reserved / held names are never sold (paymail.js).
// Social names (.x / .gmail) are free and proof-gated. Paid in BSV at the live rate to BWALLET_NAME_FEE_ADDRESS.
// (Was 1 cent per new name, 10 Oct 2026.)
// Env (Vercel only): BWALLET_NAME_FEE_ADDRESS = the revenue address. Empty = fee OFF (nothing changes).
'use strict';
const { P2PKH, Script, Transaction, Utils } = require('@bsv/sdk');

/** Legacy 1 cent fee (kept for callers that still quote it). */
const FEE_USD = 0.01;
/** USD by plain-alias length (owner, 27 Oct 2026). Anything longer is free. */
const PRICE_TIERS = Object.freeze({ 1: 1000, 2: 1000, 3: 100, 4: 10 });
/** The USD price of a (valid, unreserved) alias: 0 = free. Social aliases are free. */
const namePriceUsd = (alias) => {
  const a = String(alias || '').toLowerCase();
  if (a.includes('.')) return 0;
  return PRICE_TIERS[a.length] || 0;
};
/** "$1" / "1¢" for messages. */
const usdLabel = (usd) => (usd >= 1 ? `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}` : `${Math.round(usd * 100)}¢`);
/** Rates move between the app quoting and the server checking: accept 20% under the server's price. */
const SLIPPAGE = 0.2;
const ADDRESS_RE = /^1[1-9A-HJ-NP-Za-km-z]{24,34}$/;

/**
 * The fee tx must commit to who it pays for (b-Aware 27 Oct 2026, F-165): an OP_RETURN output
 * `OP_0 OP_RETURN "bwalletx-name-fee" <claimant identity key> <alias>` (each pushed as UTF-8). Without it the txid
 * was a bearer receipt: anyone who saw the fee tx on chain could claim a different alias with it first.
 */
const FEE_TAG = 'bwalletx-name-fee';
const utf8Hex = (v) => Utils.toHex(Utils.toArray(String(v), 'utf8'));
const feeCommitData = (key, alias) => [FEE_TAG, String(key).toLowerCase(), String(alias).toLowerCase()].map(utf8Hex);
const feeCommitHex = (key, alias) => Script.fromASM(`OP_0 OP_RETURN ${feeCommitData(key, alias).join(' ')}`).toHex();

let warned = false;
/** The fee address, or '' when the fee is off (logs once). */
function feeAddress(env = process.env) {
  const a = String(env.BWALLET_NAME_FEE_ADDRESS || '').trim();
  if (a && ADDRESS_RE.test(a)) return a;
  if (!warned) {
    warned = true;
    console.log(
      a
        ? 'name fee OFF: BWALLET_NAME_FEE_ADDRESS is not a valid address'
        : 'name fee OFF: BWALLET_NAME_FEE_ADDRESS not set',
    );
  }
  return '';
}

/** Whole sats for `usd` (default 1 cent) at `rate` (USD per BSV), rounded up. */
const requiredSats = (rate, usd = FEE_USD) => Math.ceil((usd / rate) * 1e8);

const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
let rateCache = { at: 0, rate: 0 };
/** Default chain access; tests inject their own. */
const chain = {
  async tx(txid) {
    for (const url of [`${WOC}/tx/${txid}/hex`, `https://junglebus.gorillapool.io/v1/transaction/get/${txid}/bin`]) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) continue;
        const tx = url.endsWith('/hex')
          ? Transaction.fromHex((await r.text()).trim())
          : Transaction.fromBinary(Array.from(new Uint8Array(await r.arrayBuffer())));
        if (tx.id('hex') === txid) return tx;
      } catch {
        /* next source */
      }
    }
    return null;
  },
  async bsvUsd() {
    if (Date.now() - rateCache.at < 5 * 60_000 && rateCache.rate > 0) return rateCache.rate;
    const r = await fetch(`${WOC}/exchangerate`, { signal: AbortSignal.timeout(8000) });
    const rate = Number((await r.json())?.rate) || 0;
    if (rate > 0) rateCache = { at: Date.now(), rate };
    return rate;
  },
  /** When it was mined (ms), or null: not in a block, or nobody could say. */
  async minedAt(txid) {
    const r = await fetch(`${WOC}/tx/hash/${txid}`, { signal: AbortSignal.timeout(8000) });
    const t = r.ok ? Number((await r.json())?.blocktime) : 0;
    return t > 0 ? t * 1000 : null;
  },
  /** USD per BSV around a past time, or 0. */
  async bsvUsdAt(ms) {
    const at = Math.floor(ms / 1000);
    const url = `${WOC}/exchangerate/historical?from=${at - 6 * 3600}&to=${at + 6 * 3600}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const list = r.ok ? await r.json() : null;
    const near = (Array.isArray(list) ? list : [])
      .map((x) => ({ rate: Number(x?.rate), off: Math.abs(Number(x?.time) - at) }))
      .filter((x) => x.rate > 0 && Number.isFinite(x.off))
      .sort((a, b) => a.off - b.off)[0];
    return near ? near.rate : 0;
  },
};
/** A past price further than this many times from today's is a bad answer, not a price move. */
const MAX_MOVE = 5;

/**
 * Did `txid` pay the name fee to `address`? The app may also send the raw tx (`txHex`): used only when
 * the indexers haven't seen it yet, and then only once ARC says the network has our broadcast of it
 * (`broadcast` = paymailStore.js arcSubmit, resolving { accepted, … }).
 * The price of BSV can fall between paying and claiming, so a payment that is short today also counts at the price when
 * we first saw it (`seen`, kept the first time it turns up) or when it was mined: what it was worth when it was made.
 * `usd` is the price (default 1 cent). Returns { ok: true, satoshis, rate, usd } or { ok: false, error }.
 */
async function checkFeeTx({
  txid,
  key,
  alias,
  usd = FEE_USD,
  txHex,
  address,
  c = chain,
  broadcast,
  /** { get(txid) → rate or null, put(txid, rate) }: the price when a payment was first seen. Optional. */
  seen,
  parse = (h) => ({ tx: Transaction.fromHex(h), beefHex: null }),
}) {
  const label = usdLabel(usd);
  if (!/^[0-9a-f]{64}$/.test(String(txid || ''))) return { ok: false, error: `Pay the ${label} name fee first` };
  if (!key || !alias) return { ok: false, error: 'Name fee check needs the claimant and the name' };
  const rate = await c.bsvUsd().catch(() => 0);
  if (!(rate > 0)) return { ok: false, error: "Couldn't check the BSV price. Try again in a minute." };
  let tx = await c.tx(txid).catch(() => null);
  if (!tx && txHex) {
    try {
      const { tx: t, beefHex } = parse(String(txHex));
      // Only an ARC answer that means the network has it (paymailStore.js arcSubmit `accepted`: SEEN_ON_NETWORK,
      // MINED…). ANNOUNCED_TO_NETWORK, a timeout or a refusal is "not seen yet": the app tries again.
      if (t.id('hex') === txid && broadcast) {
        const sent = await broadcast(t, beefHex);
        if (sent && sent.accepted === true) tx = t;
      }
    } catch {
      tx = null;
    }
  }
  if (!tx) return { ok: false, error: `We can't see your ${label} payment yet. Try again in a moment.` };
  const script = new P2PKH().lock(address).toHex();
  const paid = tx.outputs.filter((o) => o.lockingScript.toHex() === script).reduce((s, o) => s + Number(o.satoshis), 0);
  const commit = feeCommitHex(key, alias);
  if (!tx.outputs.some((o) => o.lockingScript.toHex() === commit))
    return { ok: false, error: `That payment was not made for ${String(alias).toLowerCase()} by this wallet` };
  const enoughAt = (r) => paid >= Math.floor(requiredSats(r, usd) * (1 - SLIPPAGE));
  const first = Number(await Promise.resolve(seen?.get(txid)).catch(() => null)) || 0;
  // Kept for a claim that comes later; the first price stays, whatever happens to this one.
  if (!first) await Promise.resolve(seen?.put(txid, rate)).catch(() => undefined);
  if (enoughAt(rate)) return { ok: true, satoshis: paid, rate, usd };
  const sane = (r) => r >= rate / MAX_MOVE && r <= rate * MAX_MOVE;
  if (first && sane(first) && enoughAt(first)) return { ok: true, satoshis: paid, rate: first, usd };
  const mined = await Promise.resolve(c.minedAt?.(txid)).catch(() => null);
  const then = mined ? Number(await Promise.resolve(c.bsvUsdAt?.(mined)).catch(() => 0)) || 0 : 0;
  if (then && sane(then) && enoughAt(then)) return { ok: true, satoshis: paid, rate: then, usd };
  return { ok: false, error: `That payment is less than the ${label} name fee` };
}

module.exports = {
  FEE_USD,
  PRICE_TIERS,
  namePriceUsd,
  usdLabel,
  SLIPPAGE,
  feeAddress,
  requiredSats,
  checkFeeTx,
  feeCommitData,
  feeCommitHex,
  chain,
};
