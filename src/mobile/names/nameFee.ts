import { Script, Utils } from '@bsv/sdk';
import { type OneSatContext } from '@1sat/actions';
import { sendBsv } from '../../utils/guardedSendBsv';
import { fetchExchangeRate } from '../../utils/wallet';
import { usdToSats } from '../money/money';
import { txOnChain, type ChainCheck } from '../payWait';
import type { NameFee } from './paymail';
import { STORE_BUILD, STORE_NAME_NOTE } from '../storeBuild';

/** Matches site/lib/nameFee.js FEE_TAG / feeCommitData. */
const FEE_TAG = 'bwalletx-name-fee';
const utf8Hex = (v: string) => Utils.toHex(Utils.toArray(v, 'utf8'));

/**
 * The send requests for a name fee: the fee itself, plus a 1-sat OP_RETURN committing to the claimant's identity key
 * and the alias. The server accepts the fee only for that key and that name (b-Aware 27 Oct 2026, F-165: a bare fee
 * txid was a bearer receipt anyone watching the chain could claim first). Pure.
 */
export const nameFeeRequests = (fee: NameFee, sats: number, identityKey: string, alias: string) => [
  { address: fee.address, satoshis: sats },
  { data: [FEE_TAG, identityKey.toLowerCase(), alias.toLowerCase()].map(utf8Hex), satoshis: 1 },
];

/** The top price tier ($1000); the app never pays more for a name, whatever the server says. */
export const MAX_DIRECT_FEE_USD = 1000;

/** A fee payment, as claimPaymail / addPaymail send it to the server. */
export type NameReceipt = { feeTxid: string; feeTx?: string };

/** Kept per wallet and name: the payment still to be used for it, and those that paid for it already. */
type Kept = { open?: NameReceipt; used: string[] };
const KEPT = (key: string, alias: string) => `bwallet.nameFee.${key.toLowerCase()}.${alias.trim().toLowerCase()}`;
const readKept = (key: string, alias: string): Kept => {
  try {
    const v = JSON.parse(localStorage.getItem(KEPT(key, alias)) ?? 'null') as Partial<Kept> | null;
    return { open: v?.open?.feeTxid ? v.open : undefined, used: Array.isArray(v?.used) ? v.used : [] };
  } catch {
    return { used: [] };
  }
};
const keep = (key: string, alias: string, v: Kept) => {
  try {
    localStorage.setItem(KEPT(key, alias), JSON.stringify(v));
  } catch {
    /* storage unavailable: the payment is found again in the wallet's history */
  }
};
const identityKeyOf = async (ctx: OneSatContext) => (await ctx.wallet.getPublicKey({ identityKey: true })).publicKey;

/** A payment in one of these states never left, or never will. */
const NOT_SENT = new Set(['failed', 'nosend', 'unsigned', 'nonfinal']);
const PAGE = 200;

type Action = Awaited<ReturnType<OneSatContext['wallet']['listActions']>>['actions'][number];
/** The newest of this wallet's own actions that `is` says yes to. Throws when the history can't be read. */
const inHistory = async (ctx: OneSatContext, is: (a: Action) => boolean): Promise<Action | undefined> => {
  const { totalActions } = await ctx.wallet.listActions({ labels: [], limit: 1, offset: 0 });
  // The wallet lists the oldest first.
  for (let end = totalActions; end > 0; end -= PAGE) {
    const offset = Math.max(0, end - PAGE);
    const { actions } = await ctx.wallet.listActions({
      labels: [],
      includeOutputs: true,
      includeOutputLockingScripts: true,
      limit: end - offset,
      offset,
    });
    const hit = [...actions].reverse().find(is);
    if (hit) return hit;
  }
  return undefined;
};

/** A fee this wallet paid for this name, by what the payment itself says, newest first. Throws when it can't be read. */
const paidInHistory = async (ctx: OneSatContext, key: string, alias: string, used: string[]) => {
  const [, commit] = nameFeeRequests({ address: '', usd: 0 }, 0, key, alias);
  const script = Script.fromASM(`OP_0 OP_RETURN ${commit.data!.join(' ')}`).toHex();
  const hit = await inHistory(
    ctx,
    (a) =>
      !!a.txid &&
      a.isOutgoing &&
      !NOT_SENT.has(a.status) &&
      !used.includes(a.txid) &&
      !!a.outputs?.some((o) => o.lockingScript === script),
  );
  return hit?.txid;
};

/**
 * Did a kept payment surely fail? Only when the wallet's own history says it failed AND the network says it doesn't
 * have it: a payment marked failed can still go through, and a second one would then pay twice. Anything unclear: no.
 */
const surelyFailed = async (ctx: OneSatContext, txid: string, onChain: ChainCheck): Promise<boolean> => {
  const a = await inHistory(ctx, (x) => x.txid === txid).catch(() => undefined);
  return a?.status === 'failed' && (await onChain(txid).catch(() => null)) === false;
};

/**
 * The fee this wallet paid for `alias` that hasn't bought it yet: the name was claimed while the server couldn't be
 * reached or was still waiting to see the payment. Kept on this device, and else found in the wallet's own history (an
 * older version kept nothing). Null: none. Throws when the history can't be read, so nobody pays on a guess.
 */
export const findPaidNameFee = async (
  ctx: OneSatContext,
  alias: string,
  onChain: ChainCheck = txOnChain(),
): Promise<NameReceipt | null> => {
  const key = await identityKeyOf(ctx);
  const kept = readKept(key, alias);
  if (kept.open) {
    if (!(await surelyFailed(ctx, kept.open.feeTxid, onChain))) return kept.open;
    keep(key, alias, { used: kept.used });
  }
  let txid: string | undefined;
  try {
    txid = await paidInHistory(ctx, key, alias, kept.used);
  } catch {
    throw new Error("Couldn't check whether you already paid for this name, so nothing was paid. Try again.");
  }
  return txid ? { feeTxid: txid } : null;
};

/** One fee at a time, in this window and, where the browser can, in every window of this wallet. */
let queue: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(run: () => Promise<T>): Promise<T> => {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  const next = queue.then(() => (locks ? (locks.request('bwx-name-fee', run) as Promise<T>) : run()));
  queue = next.catch(() => undefined);
  return next;
};

/**
 * The fee for a priced paymail name: the one this wallet already paid for it, or else paid now with the normal wallet
 * send, bound to this wallet's key and `alias`. Call only after the user confirmed the claim sheet. Returns what
 * claimPaymail sends to the server (through claimWithFee).
 * Never in a store build (storeBuild.ts paidNamesEnabled): it refuses before anything is priced or sent.
 */
export const payNameFee = async (
  ctx: OneSatContext,
  fee: NameFee,
  alias: string,
  store: boolean = STORE_BUILD,
  /** The amount the user confirmed, and a last check before paying. */
  opts: { sats?: number; before?: () => Promise<NameFee>; onChain?: ChainCheck } = {},
): Promise<NameReceipt> => {
  if (store) throw new Error(STORE_NAME_NOTE);
  return oneAtATime(async () => {
    const had = await findPaidNameFee(ctx, alias, opts.onChain);
    if (had) return had;
    const now = opts.before ? await opts.before() : fee;
    if (!(now.usd > 0) || now.usd > MAX_DIRECT_FEE_USD)
      throw new Error('That name costs more than this app pays for a name. Nothing was paid.');
    const sats = opts.sats ?? usdToSats(now.usd, await fetchExchangeRate('main'));
    if (!sats) throw new Error("Couldn't get the BSV price. Try again in a minute.");
    const key = await identityKeyOf(ctx);
    const res = await sendBsv.execute(ctx, { requests: nameFeeRequests(now, sats, key, alias) });
    if (!res.txid) throw new Error(String(res.error ?? 'Payment failed'));
    const receipt = { feeTxid: res.txid, ...(res.tx ? { feeTx: Utils.toHex(res.tx) } : {}) };
    keep(key, alias, { ...readKept(key, alias), open: receipt });
    return receipt;
  });
};

/** The payment is real, and the price of BSV has moved since: the server counts it at today's price. */
export const FEE_SHORT_NOW = (alias: string, txid: string): string =>
  `You have already paid for ${alias}, but BSV's price has changed since, so the payment now counts for less than the fee. Nothing more was paid, and please don't pay again. Write to support@bwalletx.com with this payment number and we'll sort it out: ${txid}`;

/** Claim with a fee payment. It is kept until it has bought the name, so a claim that fails is tried again with it. */
export const claimWithFee = async <T>(
  ctx: OneSatContext,
  alias: string,
  paid: Partial<NameReceipt>,
  claim: (paid: Partial<NameReceipt>) => Promise<T>,
): Promise<T> => {
  const spent = async () => {
    if (!paid.feeTxid) return;
    const key = await identityKeyOf(ctx);
    const { open, used } = readKept(key, alias);
    keep(key, alias, {
      open: open?.feeTxid === paid.feeTxid ? undefined : open,
      used: [...new Set([...used, paid.feeTxid])],
    });
  };
  try {
    const out = await claim(paid);
    await spent().catch(() => undefined);
    return out;
  } catch (e) {
    if (/already paid for a name/i.test(e instanceof Error ? e.message : '')) await spent().catch(() => undefined);
    if (paid.feeTxid && /payment is less than the .* name fee/i.test(e instanceof Error ? e.message : ''))
      throw new Error(FEE_SHORT_NOW(alias, paid.feeTxid));
    throw e;
  }
};
