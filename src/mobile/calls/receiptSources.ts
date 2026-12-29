/** Where receiptLookup.ts reads: this wallet's own list of payments, MNEE's history, the token index. */
import { getMneeHistory, type OneSatContext } from '@1sat/actions';
import { cachedExchangeRate, fetchExchangeRate } from '../../utils/wallet';
import { collectPaymailNow } from '../names/accountName';
import { paymailInboxTxids, paymailTaken, readPaymailTimes } from '../names/paymail';
import { verifyCaller } from './peer';
import { isPlainToken } from '../../utils/plainPayment';
import type { Before, LookupDeps, When } from './receiptLookup';

/** More than can wait at once (receipts.ts MAX_PENDING), so all of them are found when they come together. */
const NEWEST = 100;
/** For the list of what was there before: well more than NEWEST, so one that is new among those is new indeed. */
const BEFORE = 1000;
const INBOX_PAGES = 5;
const MNEE_PAGE = 100;
const MNEE_PAGES = 5;
const MNEE_UNIT = 100_000;
/** A transaction pays a few people at most; its token outputs come first. */
const OUTPUTS_ASKED = 20;
const USED_KEY = 'bwallet.calls.paidWith';

/**
 * The indexers order transactions by one number: seconds since 1970 while a transaction waits for a block, then the
 * block's height with its place in the block after the point.
 */
export const whenOf = (score: unknown): When => {
  if (typeof score !== 'number' || !(score > 0)) return {};
  return score > 1e9 ? (score < 1e10 ? { at: score * 1000 } : {}) : { height: Math.floor(score) };
};

type TokenIndex = {
  getHistory: (id: string, lock: string, address: string) => Promise<{ outpoint: string }[] | null>;
  validateOutputs: (
    id: string,
    outpoints: string[],
    o: { tags: string },
  ) => Promise<{ outpoint: string; score?: number; data?: Record<string, unknown> }[] | null>;
};

/** Payments the paymail inbox brought in (names/paymail.ts labels them), the newest ones. */
const paymailPayments = async (
  ctx: OneSatContext,
): Promise<{ txid: string; sats: number; received?: number; from?: string }[]> => {
  const labels = ['paymail'];
  // Oldest first is all the list can do: ask how many there are, then read the end of it.
  const { totalActions } = await ctx.wallet.listActions({ labels, limit: 1, offset: 0 });
  const offset = Math.max(0, totalActions - NEWEST);
  const { actions } = await ctx.wallet.listActions({ labels, limit: NEWEST, offset });
  return actions.flatMap((a) => {
    if (a.isOutgoing || !(a.satoshis > 0) || !a.txid || a.status === 'failed') return [];
    const taken = paymailTaken(a.txid);
    return [{ txid: a.txid, sats: a.satoshis, received: taken?.at, from: taken?.from }];
  });
};

const tokenIndex = (ctx: OneSatContext): TokenIndex => {
  const index = (ctx.services as unknown as { bsv21?: TokenIndex } | undefined)?.bsv21;
  if (!index) throw new Error('No token index');
  return index;
};

type MneeEntry = { txid: string; height: number; score: number };
type MneeIndex = { getTxHistory: (address: string, from?: number, limit?: number) => Promise<MneeEntry[] | null> };
/**
 * MNEE's history of an address, newest first: read until it goes back into the blocks, as what still waits for one comes
 * before them. Exported for the tests.
 */
export const mneeBefore = async (index: MneeIndex, address: string): Promise<Before> => {
  const txids = new Set<string>();
  let last = Infinity;
  for (let page = 0; page < MNEE_PAGES; page++) {
    const all = (await index.getTxHistory(address, page ? last : undefined, MNEE_PAGE)) ?? [];
    const more = all.filter((e) => !txids.has(e.txid));
    if (!more.length) return { txids: [...txids], coversFrom: 0 };
    for (const e of more) {
      txids.add(e.txid);
      // Not in the order we rely on: what is missing can't be told.
      if (!(e.score <= last)) return { txids: [...txids], coversFrom: Infinity };
      last = e.score;
    }
    // The block of the last one may hold more of them than fitted.
    const { height } = more[more.length - 1];
    if (height > 0) return { txids: [...txids], coversFrom: all.length < MNEE_PAGE ? 0 : height };
  }
  return { txids: [...txids], coversFrom: Infinity };
};

/** Everything that waits in the paymail inbox, a page at a time: the next one shows once this one is taken in. */
export const inboxBefore = async (
  read: () => Promise<{ txids: string[]; more: boolean }>,
  collect: () => Promise<unknown>,
): Promise<{ txids: string[]; more: boolean }> => {
  const all = new Set<string>();
  for (let page = 0; page < INBOX_PAGES; page++) {
    const { txids, more } = await read();
    const known = all.size;
    txids.forEach((t) => all.add(t));
    if (!more) return { txids: [...all], more: false };
    if (page && all.size === known) break; // these can't be taken in, and hide the rest
    await collect();
  }
  return { txids: [...all], more: true };
};

/** Paymail payments: what waits in the inbox (also what could not be taken in yet), then what the wallet has. */
const paymailBefore = async (ctx: OneSatContext): Promise<Before> => {
  const waiting = await inboxBefore(
    () => paymailInboxTxids((u, i) => fetch(u, i), ctx.wallet),
    () => collectPaymailNow(ctx, { fresh: true }),
  );
  const labels = ['paymail'];
  const { totalActions } = await ctx.wallet.listActions({ labels, limit: 1, offset: 0 });
  const offset = Math.max(0, totalActions - BEFORE);
  const { actions } = await ctx.wallet.listActions({ labels, limit: BEFORE, offset });
  // The wallet's part is complete for what is asked of it: paymailPayments reads only the newest of the same list, in the
  // order they came. The inbox's part is, unless more waited than could be read.
  return {
    txids: [...waiting.txids, ...actions.flatMap((a) => (a.txid ? [a.txid] : []))],
    coversFrom: waiting.more ? Infinity : 0,
  };
};

const tokenBefore = async (ctx: OneSatContext, id: string, address: string): Promise<Before> => {
  const all = (await tokenIndex(ctx).getHistory(id, 'p2pkh', address)) ?? []; // no history is null
  return { txids: all.map((o) => o.outpoint.slice(0, 64)), coversFrom: 0 }; // "txid.0" or "txid_0"
};

/** The transaction's own scripts: what an index says about them is not enough. Throws when it can't be read. */
const outputScripts = async (ctx: OneSatContext, txid: string): Promise<string[]> => {
  const tx = (await ctx.services?.getBeefForTxid(txid))?.findTxid(txid)?.tx;
  if (tx?.id('hex') !== txid) throw new Error('The transaction could not be read');
  return tx.outputs.map((o) => o.lockingScript.toHex());
};

/** The whole record is long: asked this often at most. */
const TIMES_MS = 10_000;

/** `caller`: the identity key of the person calling. */
export const receiptDeps = (ctx: OneSatContext, caller: string, timesAt = { last: 0 }): LookupDeps => ({
  before: async ({ asset }) => {
    if (asset.kind === 'bsv') return paymailBefore(ctx);
    if (!asset.address) return { txids: [], coversFrom: 0 }; // nothing can be paid to it either
    if (asset.kind === 'bsv21') return tokenBefore(ctx, asset.id, asset.address);
    const mnee = ctx.services?.mnee as unknown as MneeIndex | undefined;
    if (!mnee) throw new Error('No MNEE history');
    return mneeBefore(mnee, asset.address);
  },
  paymail: () => paymailPayments(ctx),
  collect: () => collectPaymailNow(ctx, { fresh: true }),
  times: async () => {
    if (Date.now() - timesAt.last < TIMES_MS) return false;
    timesAt.last = Date.now();
    await readPaymailTimes((u, i) => fetch(u, i), ctx.wallet);
    return true;
  },
  isCaller: async (from) => (await verifyCaller((u, i) => fetch(u, i), caller, from)).verified,
  usdPerBsv: async () => cachedExchangeRate() || (await fetchExchangeRate('main').catch(() => 0)),
  mnee: async (address) => {
    const { history } = await getMneeHistory.execute(ctx, { addresses: [address], limit: NEWEST });
    return history.flatMap((h) =>
      h.type === 'receive' ? [{ txid: h.txid, units: h.amount / MNEE_UNIT, ...whenOf(h.score) }] : [],
    );
  },
  tip: async () => (await ctx.services?.chaintracks.currentHeight()) ?? 0,
  token: async (id, txid) => {
    const outpoints = Array.from({ length: OUTPUTS_ASKED }, (_, i) => `${txid}_${i}`);
    const found = (await tokenIndex(ctx).validateOutputs(id, outpoints, { tags: 'bsv21' })) ?? [];
    const outs = found.some((o) => o.outpoint.startsWith(txid)) ? await outputScripts(ctx, txid) : [];
    return found.flatMap((o) => {
      const t = o.data?.bsv21 as { id?: unknown; amt?: unknown; address?: unknown } | undefined;
      if (!o.outpoint.startsWith(txid) || t?.id !== id || typeof t.amt !== 'string') return [];
      const address = typeof t.address === 'string' ? t.address : undefined;
      const script = outs[Number(o.outpoint.slice(65))];
      const plain = !!address && !!script && isPlainToken(script, address);
      return [{ amt: t.amt, plain, ...whenOf(o.score), ...(address ? { address } : {}) }];
    });
  },
  used: {
    load: () => {
      try {
        const v = JSON.parse(localStorage.getItem(USED_KEY) || '[]') as unknown;
        return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : [];
      } catch {
        return [];
      }
    },
    save: (all) => {
      try {
        localStorage.setItem(USED_KEY, JSON.stringify(all));
      } catch {
        /* storage unavailable */
      }
    },
  },
});
