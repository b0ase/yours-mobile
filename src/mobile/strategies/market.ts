/**
 * Exchange › Strategies, the wallet side: publish (mint the author's copy + register its key), buy (one
 * transaction pays the author and mints the buyer's copy; bCorp takes no fee), unlock (prove ownership
 * of a copy with the key that holds it, get the content key, decrypt). Key service: site/api/strategies.js.
 */
import { inscribe, type OneSatContext } from '@1sat/actions';
import { ONESAT_BASKET } from '@1sat/types';
import { Utils } from '@bsv/sdk';
import { derivationOf } from '../chat/tokenRooms';
import { canonical } from '../contracts/contractNft';
import { inscriptionText } from '../mint/inscriptionText';
import { withFeeOutput } from '../mint/mint';
import type { Strategy } from '../agents/strategy';
import { openStrategy, parseEnvelope, proofMessage, STRATEGY_CONTENT_TYPE, type Envelope } from './strategyNft';

export const STRATEGIES_API = 'https://www.bwallet.space/api/strategies';

export type Listing = {
  origin: string;
  envelope: Omit<Envelope, 'iv' | 'ciphertext'>;
  sold: number;
  createdAt: string;
};

const api = async <T>(init?: RequestInit, query = ''): Promise<T> => {
  const r = await fetch(`${STRATEGIES_API}${query}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error || `Key service answered ${r.status}`);
  return j;
};

export const listStrategies = () => api<{ strategies: Listing[] }>().then((r) => r.strategies);
export const getStrategy = (origin: string) =>
  api<{ strategy: { origin: string; envelope: Envelope; sold: number } }>(
    undefined,
    `?origin=${encodeURIComponent(origin)}`,
  ).then((r) => r.strategy);

type Out = { outpoint: string; tags?: string[]; customInstructions?: string; spendable?: boolean };
const outputs = async (ctx: OneSatContext): Promise<Out[]> => {
  const res = await ctx.wallet.listOutputs({
    basket: ONESAT_BASKET,
    includeTags: true,
    includeCustomInstructions: true,
    limit: 500,
  });
  return (res.outputs as Out[]).filter((o) => o.spendable !== false && o.outpoint);
};
const norm = (op: string) => op.replace('.', '_');

/** Strategy NFTs this account holds (any copy: authored, bought, or received). */
export const ownedStrategyOutpoints = async (ctx: OneSatContext) =>
  (await outputs(ctx)).filter((o) => o.tags?.includes(`type:${STRATEGY_CONTENT_TYPE}`)).map((o) => norm(o.outpoint));

/** Sign the key service's proof with the exact key that locks `outpoint`. */
export const prove = async (ctx: OneSatContext, action: 'publish' | 'unlock', outpoint: string) => {
  let o: Out | undefined;
  for (let i = 0; i < 5 && !o; i++) {
    o = (await outputs(ctx)).find((x) => norm(x.outpoint) === outpoint);
    if (!o) await new Promise((r) => setTimeout(r, 1500)); // a fresh mint can take a moment to be listed
  }
  const d = o && derivationOf(o.customInstructions);
  if (!d) throw new Error('This wallet doesn’t hold that copy');
  const message = proofMessage(action, outpoint, Date.now());
  const args = { protocolID: d.protocolID, keyID: d.keyID, counterparty: d.counterparty };
  const { publicKey } = await ctx.wallet.getPublicKey({ ...args, forSelf: true });
  const { signature } = await ctx.wallet.createSignature({ ...args, data: Utils.toArray(message, 'utf8') });
  return { message, pubkey_hex: publicKey, signature: Utils.toHex(signature) };
};

const mintEnvelope = (ctx: OneSatContext, env: Envelope) =>
  mintJson(ctx, env, STRATEGY_CONTENT_TYPE, { app: 'bwalletx', type: 'strategy', name: env.name });

/** Inscribe a JSON envelope to this wallet and return the new copy's outpoint. Exact bytes = JSON.stringify(obj). */
export const mintJson = async (ctx: OneSatContext, obj: unknown, contentType: string, map: Record<string, string>) => {
  // A string is inscribed exactly as given (a copy must match the original byte for byte).
  const base64Content = btoa(unescape(encodeURIComponent(typeof obj === 'string' ? obj : JSON.stringify(obj))));
  const res = await inscribe.execute(ctx, { base64Content, contentType, map });
  if (!res.txid || res.error) throw new Error(res.error || 'Mint failed');
  // The copy is this tx's 1-sat output with our content type (don't assume its index).
  for (let i = 0; i < 5; i++) {
    const o = (await outputs(ctx)).find(
      (x) => norm(x.outpoint).startsWith(`${res.txid}_`) && x.tags?.includes(`type:${contentType}`),
    );
    if (o) return norm(o.outpoint);
    await new Promise((r) => setTimeout(r, 1500));
  }
  return `${res.txid}_0`;
};

/** Publish & sell: mint the author's copy, then register its content key. */
export const publishStrategy = async (ctx: OneSatContext, env: Envelope, key: string) => {
  const outpoint = await mintEnvelope(ctx, env);
  const proof = await prove(ctx, 'publish', outpoint);
  await api({ method: 'POST', body: JSON.stringify({ action: 'publish', outpoint, key, ...proof }) });
  return outpoint;
};

/** Sats the author is paid for one copy at today's price. */
export const priceSats = (env: Pick<Envelope, 'sale'>, bsvUsd: number) => Math.ceil((env.sale.priceUsd / bsvUsd) * 1e8);

const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/**
 * The strategy to pay for, checked: the catalogue is asked again (sold out? the encrypted program?), and what it says
 * must be exactly what the buyer pressed Buy on, and exactly what the author put on chain at the origin. So neither the
 * price nor who is paid can change between showing it and paying, nor be the catalogue's own from the start.
 */
export const checkedStrategy = async (approved: Listing): Promise<{ envelope: Envelope; sold: number }> => {
  const refuse = (why: string) => new Error(`${why} Nothing was paid.`);
  const s = await getStrategy(approved.origin);
  const envelope = parseEnvelope(s.envelope);
  if (!envelope) throw refuse("This strategy can't be read.");
  const { iv: _iv, ciphertext: _program, ...shown } = envelope;
  if (s.origin !== approved.origin || !sameJson(shown, approved.envelope))
    throw refuse('This strategy changed since you opened it. Refresh and check it again.');
  if (envelope.sale.payTo !== envelope.author.address)
    throw refuse("This strategy pays someone other than its author's address.");
  let text: string;
  try {
    text = await inscriptionText(approved.origin);
  } catch {
    throw refuse("Couldn't read this strategy's original on chain to check who is paid. Try again shortly.");
  }
  const onChain = parseEnvelope(text);
  if (!onChain || !sameJson(onChain, envelope))
    throw refuse("This listing doesn't match the strategy its author put on chain.");
  return { envelope, sold: s.sold };
};

/** Buy a copy: pay the author and mint the buyer's copy in one transaction, then unlock it. */
export const buyStrategy = async (
  ctx: OneSatContext,
  approved: Listing,
  bsvUsd: number,
): Promise<{ outpoint: string; strategy: Strategy }> => {
  if (!(bsvUsd > 0)) throw new Error('No BSV price right now; try again shortly.');
  const { envelope, sold } = await checkedStrategy(approved);
  if (sold >= envelope.sale.copies) throw new Error('Sold out');
  const sats = priceSats(envelope, bsvUsd);
  const paying = withFeeOutput(ctx, sats, envelope.sale.payTo);
  const outpoint = await mintEnvelope(paying, envelope);
  return { outpoint, strategy: await unlockStrategy(ctx, outpoint) };
};

/** Decrypt a copy this wallet holds. */
export const unlockStrategy = async (ctx: OneSatContext, outpoint: string): Promise<Strategy> => {
  const proof = await prove(ctx, 'unlock', outpoint);
  const { key, origin } = await api<{ key: string; origin: string }>({
    method: 'POST',
    body: JSON.stringify({ action: 'unlock', outpoint, ...proof }),
  });
  const env = parseEnvelope((await getStrategy(origin)).envelope);
  if (!env) throw new Error('Bad strategy envelope');
  return openStrategy(env, key);
};
