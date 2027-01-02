/**
 * b agent wallet tools in agent accounts (SMART-WALLET-SPEC.md §4). The chat models are text-only, so the
 * agent asks for an action with a fenced block in its reply:
 *
 *   ```bwalletx
 *   {"kind":"buy","token":"<BSV-21 id>","usd":2}
 *   ```
 *
 * The app reads the block, and every request goes through checkAgentAction (account Stop / daily cap +
 * the loaded strategy's rules) before anything is signed. Only the current account, and only when it is
 * an agent account, can be acted on: its keys are the only ones unlocked. Paper mode fills on the paper
 * book; live mode buys the cheapest listing or sends BSV.
 */
import { APP_NAME, MARKET_ENABLED } from '../storeBuild';
import { buyBsv21, type OneSatContext } from '@1sat/actions';
import { sendBsv } from '../../utils/guardedSendBsv';
import { assertOrdLockV2 } from '../market/ordlockVersion';
import {
  appendAgentLog,
  bookAgentSpend,
  checkAgentSpend,
  getAgentAccount,
  releaseAgentSpend,
  SPEND_NOT_SAVED,
  settleAgentSpend,
} from './agentAccounts';
import { serialSpend } from './spendQueue';
import { notYetSent } from '../../utils/notYetSent';
import { provenNotSent, watchSend } from '../../services/notSent';
import {
  checkAgentAction,
  getLoadedStrategy,
  getPaperBook,
  pinSendTo,
  SEND_TO_KEY_CHANGED,
  SEND_TO_NO_KEY,
  sendToPin,
  tokenIdOf,
  type ActionRequest,
  type StrategyAction,
} from './strategy';
import { describeRules, inactiveRuleNotices, paperRuleGaps } from './describeRules';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import {
  parseRoom,
  roomMarket as indexerRoomMarket,
  roomMeta as indexerRoomMeta,
  type Listing,
} from '../market/indexer';
import { MODULE_FINISHES, purchaseContext, walletOutpoint } from '../market/walletOutpoint';
import {
  checkedPurchaseContext as realCheckedPurchaseContext,
  purchaseOverlayFee as realPurchaseOverlayFee,
} from '../p2p/checkedPurchase';
import { destinationFor, resolvePaymail, trustedKey } from '../names/names';
import { spendingPausedStrict } from '../config/killSwitch';
import { marketAllowed } from '../region/region';
import { DIRECTORY_ONLY_REFUSAL, isDirectoryOnly } from '../exchange/directoryOnly';

export type AgentActionBlock = { kind: StrategyAction; token: string; usd: number; to?: string; amount?: number };

const FENCE = /```bwalletx\s*\n([\s\S]*?)```/g;

/** Pull action blocks out of a reply; returns the reply text without them plus the parsed requests. */
export const parseActions = (reply: string): { text: string; actions: AgentActionBlock[]; bad: number } => {
  const actions: AgentActionBlock[] = [];
  let bad = 0;
  const text = reply
    .replace(FENCE, (_, body: string) => {
      try {
        const o = JSON.parse(body.trim()) as Record<string, unknown>;
        const kind = o.kind as StrategyAction;
        const usd = Number(o.usd ?? 0);
        if (
          !['buy', 'sell', 'send', 'list'].includes(kind) ||
          typeof o.token !== 'string' ||
          !o.token.trim() ||
          !(usd >= 0)
        )
          throw 0;
        actions.push({
          kind,
          token: o.token.trim(),
          usd,
          ...(typeof o.to === 'string' && { to: o.to.trim() }),
          ...(Number(o.amount) > 0 && { amount: Number(o.amount) }),
        });
      } catch {
        bad++;
      }
      return '';
    })
    .trim();
  return { text, actions: actions.slice(0, 3), bad };
};

/** The cheapest buyable listing of a token whose whole price fits the budget. Pure over its inputs. */
export const pickListing = (listings: Listing[], maxUsd: number, bsvUsd: number): Listing | null =>
  listings
    .filter((l) => l.buyable && (l.priceSats / 1e8) * bsvUsd <= maxUsd + 1e-9)
    .sort((a, b) => a.priceSats - b.priceSats)[0] ?? null;

/** A listing's own per-token price in USD, or undefined when unknown (a buyBelowUsd rule then refuses). */
export const listingPriceUsd = (l: Pick<Listing, 'perTokenSats'>, bsvUsd: number): number | undefined =>
  l.perTokenSats !== undefined && Number.isFinite(l.perTokenSats) && l.perTokenSats > 0
    ? (l.perTokenSats / 1e8) * bsvUsd
    : undefined;

/** Extra system-prompt text for an agent account: its strategy and how to ask for actions. Empty otherwise. */
export const agentAccountPrompt = (id: string | undefined, name: string) => {
  if (!id || !getAgentAccount(id)) return '';
  const l = getLoadedStrategy(id);
  const inactive = l ? inactiveRuleNotices(l.strategy.rules) : [];
  const paperGaps = l?.mode === 'paper' ? paperRuleGaps(l.strategy.rules) : [];
  const strategy = l
    ? `Loaded strategy: "${l.strategy.name}" v${l.strategy.version}, ${l.mode === 'paper' ? 'PAPER mode (pretend money, nothing is signed)' : 'LIVE (real money)'}.
Goals: ${l.strategy.goals}
Rules the wallet enforces (you cannot change them): ${describeRules(l.strategy.rules).join('; ')}.${
        inactive.length
          ? ` NOT enforced, so never tell the user these protect them, and tell them so if it matters: ${inactive.join(' ')}`
          : ''
      }${paperGaps.length ? ` ${paperGaps.join(' ')}` : ''}${
        l.mode === 'paper' ? ` Paper cash: $${getPaperBook(id).cashUsd.toFixed(2)}.` : ''
      }`
    : 'No strategy is loaded, so the user is driving: only act when they ask you to in this chat.';
  return `

AGENT ACCOUNT MODE (this overrides "you cannot do anything" above)
The current account "${name}" is an agent account: its balance is a budget the user gave you. ${strategy}
To act, put one fenced block per action at the end of your reply, exactly:
\`\`\`bwalletx
{"kind":"buy","token":"<BSV-21 token id, txid_vout>","usd":<most dollars to spend>}
\`\`\`
Kinds: "buy" (cheapest listing within usd), "send" (BSV worth usd to "to": an address or paymail). Selling and listing from chat are not available yet.
The wallet checks every action before signing and may refuse it; the result is shown to the user and logged. Never claim an action happened: say what you asked for. At most 3 actions per reply.`;
};

/**
 * Tokens of the loaded live strategy's coins this account holds (whole tokens, after decimals), for
 * stop.holdTokens. Undefined when there is no such stop or the balances can't be read: the gate then refuses.
 * Matched by token id only: a namesake token with the same ticker never counts (b-Aware 523).
 */
export const strategyHolding = async (ctx: OneSatContext, id: string): Promise<number | undefined> => {
  const loaded = getLoadedStrategy(id);
  if (!loaded || loaded.mode === 'paper' || !loaded.strategy.rules.stop?.holdTokens) return undefined;
  const want = new Set(loaded.strategy.rules.tokens.map(tokenIdOf).filter(Boolean));
  try {
    const balances = await heldBsv21Balances(ctx);
    return balances
      .filter((b) => want.has(tokenIdOf(b.id)))
      .reduce((s, b) => {
        const dec = Number.isInteger(b.dec) && b.dec >= 0 && b.dec <= 18 ? b.dec : 0;
        const n = Number(BigInt(b.amt)) / 10 ** dec;
        return Number.isFinite(n) ? s + n : s;
      }, 0);
  } catch {
    return undefined;
  }
};

/**
 * What became of a real payment (nothing here for a paper one or a refusal): 'sent' once it went out; 'queued' when the
 * wallet signed and kept it but it isn't known to have reached the network (utils/notYetSent.ts). A queued one is still
 * `ok`: the money is spoken for and the wallet sends it by itself, so it must never be asked for again.
 */
export type SpendStatus = 'sent' | 'queued';
export const spendStatus = (txid: string): SpendStatus => (notYetSent(txid) ? 'queued' : 'sent');
export type ActionResult = { ok: boolean; text: string; txid?: string; status?: SpendStatus };

/** What runAgentAction talks to outside this file; every field is swappable for tests. */
export type AgentTradeIo = {
  roomMarket: typeof indexerRoomMarket;
  roomMeta: typeof indexerRoomMeta;
  assertOrdLockV2: typeof assertOrdLockV2;
  checkedPurchaseContext: typeof realCheckedPurchaseContext;
  /** The indexer fee (sats) a buy of the token pays on top of the price; refused above the cap (b-Aware 878). */
  purchaseOverlayFee: typeof realPurchaseOverlayFee;
  /** The wallet key a paymail serves now, after the pay sheet's checks; undefined when it serves none (b-Aware 880). */
  payeeKey: (paymail: string) => Promise<string | undefined>;
  buy: typeof buyBsv21.execute;
  send: typeof sendBsv.execute;
  /** The `spending` kill switch (config/killSwitch.ts). */
  spendingPaused: () => Promise<boolean>;
};
const realIo: AgentTradeIo = {
  roomMarket: indexerRoomMarket,
  roomMeta: indexerRoomMeta,
  assertOrdLockV2,
  checkedPurchaseContext: realCheckedPurchaseContext,
  purchaseOverlayFee: realPurchaseOverlayFee,
  payeeKey: async (paymail) => {
    const r = await resolvePaymail((u, i) => fetch(u, i), paymail);
    const d = destinationFor(r, 'bsv');
    if (!d.ok) throw new Error(d.error);
    return trustedKey(r);
  },
  buy: (ctx, input) => buyBsv21.execute(ctx, input),
  send: (ctx, input) => sendBsv.execute(ctx, input),
  spendingPaused: () => spendingPausedStrict(),
};

export type AgentActionHooks = {
  /**
   * The caller's own last look, run with the account's (lastLook below) after every listing / destination check and
   * again inside the wallet's createAction, right before anything is signed. Return a reason to refuse, or null.
   * It runs first, so its reason is the one shown. It may also throw: the error refuses (fail closed), and the caller
   * can keep its own error (paired computers keep the AgentCallError code: UNPAIRED, STOPPED, PAUSED).
   * Paired computers use it for "still paired", Stop and the spending pause (pair/agentPairing.ts).
   */
  beforeSign?: () => Promise<string | null> | string | null;
  io?: Partial<AgentTradeIo>;
};

type WalletLike = { createAction: (args: never, originator?: string) => Promise<unknown> };

/** Thrown from a gated createAction: the last look refused, nothing was signed. */
class SpendRefused extends Error {}

/**
 * A context whose wallet runs `look` before every createAction and refuses (throws, nothing signed) when it returns a
 * reason. createAction is where the wallet signs, so awaits inside buyBsv21 / sendBsv (a paymail's destination is
 * fetched inside sendBsv) all happen before this check, the way bizAgent.ts re-runs its gate right before tx.sign().
 */
export const gatedContext = <C extends { wallet: W }, W extends WalletLike>(
  ctx: C,
  look: () => Promise<string | null>,
): C => {
  const wallet = new Proxy(ctx.wallet, {
    get(target, prop, receiver) {
      if (prop === 'createAction')
        return async (args: never, originator?: string) => {
          const why = await look();
          if (why) throw new SpendRefused(why);
          return target.createAction(args, originator);
        };
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, { wallet });
};

/** Quote, gate and run one action on the current (agent) account. */
export const runAgentAction = async (
  ctx: OneSatContext,
  id: string,
  a: AgentActionBlock,
  bsvUsd: number,
  hooks: AgentActionHooks = {},
): Promise<ActionResult> => {
  if (!getAgentAccount(id)) return { ok: false, text: 'This isn’t an agent account, so b can’t act on it.' };
  if (!(bsvUsd > 0)) return { ok: false, text: 'No BSV price right now; try again shortly.' };
  if (a.kind === 'sell' || a.kind === 'list') return { ok: false, text: 'Selling from chat isn’t available yet.' };
  // A directory-only token (exchange/directoryOnly.ts, $SCAMMERS: Holder Terms 8.3): no agent buys it, live or paper.
  if (a.kind === 'buy' && isDirectoryOnly(a.token)) return { ok: false, text: DIRECTORY_ONLY_REFUSAL };
  // Buying tokens is exchange functionality: bWalletX only (MARKET_ENABLED, App Review 3.1.5(iii)).
  if (!MARKET_ENABLED && a.kind !== 'send') return { ok: false, text: 'This edition can only send BSV.' };
  // UK gate (region/region.ts): no buying for a restricted visitor (fail closed); sending works as usual.
  if (!marketAllowed() && a.kind !== 'send')
    return { ok: false, text: 'Not available in the UK. Sending BSV works as usual.' };
  const io: AgentTradeIo = { ...realIo, ...hooks.io };

  /**
   * b-Aware report (13 Nov 2026): a Stop pressed (or a pairing removed) after checkAgentAction passed but while the
   * listing or destination was being checked must still win. The caller's own look first, then the account gate (Stop
   * all, the account's Stop, hourly limit, daily cap), a strategy switched to paper meanwhile, and the `spending` pause
   * (b agent chat sends had no pause check: guardedSendBsv has none). Fails closed: a look that throws, or a pause
   * status that can't be read, refuses. The first refusal is logged once.
   */
  let refusal: string | null = null;
  const lastLook = async (kind: string, usd: number): Promise<string | null> => {
    if (refusal) return refusal;
    let why: string | null;
    try {
      why = (await hooks.beforeSign?.()) ?? null;
      if (!why) {
        const s = checkAgentSpend(id, usd);
        if (!s.ok) why = s.reason;
        else if (getLoadedStrategy(id)?.mode === 'paper') why = 'The strategy was switched to paper mode';
        else if (await io.spendingPaused().catch(() => true)) why = `Spending is paused in ${APP_NAME} right now`;
      }
    } catch (e) {
      why = e instanceof Error && e.message ? e.message : 'The last check before signing failed';
    }
    if (why) {
      refusal = why;
      appendAgentLog(id, { at: Date.now(), action: 'refused', detail: `Refused ${kind} ${a.token}: ${why}`, usd: 0 });
    }
    return why;
  };
  const refused = () => ({ ok: false, text: `Refused: ${refusal}` });
  const rule = getLoadedStrategy(id)?.strategy.name;
  // The account's own wallet, watched: every check wrapped around it has passed once it is asked for anything.
  const { ctx: walletCtx, watch } = watchSend(ctx);
  /**
   * b-Aware 876: the spend is booked against the caps BEFORE anything is signed, then settled. A txid settles it. A
   * failure proven to have sent nothing (services/notSent.ts: the account's own wallet was never asked, or answered
   * that it stopped before signing) releases it. Anything else (a throw, or an error once signing began) keeps it, marked
   * unknown, so a crash or a throw after broadcast still counts against the caps. The looks after booking check
   * with $0: the booking already counts. Returns the result, or null when refused.
   */
  const bookedSpend = async <R extends { txid?: string; error?: unknown }>(
    kind: 'send' | 'buy',
    usd: number,
    pendingDetail: string,
    /** The log line once it went out (a txid came back). */
    doneDetail: (res: R) => string,
    run: (gate: <C extends { wallet: WalletLike }>(c: C) => C) => Promise<R>,
  ): Promise<R | null> => {
    const booking = bookAgentSpend(id, { at: Date.now(), detail: pendingDetail, usd, rule });
    if (!booking) {
      refusal = SPEND_NOT_SAVED;
      return null;
    }
    const gate = <C extends { wallet: WalletLike }>(c: C): C => gatedContext(c, () => lastLook(kind, 0));
    const unknown = (why: string) =>
      settleAgentSpend(id, booking, {
        action: kind,
        detail: `${pendingDetail}: outcome unknown (${why}). Check History before trying again`,
      });
    let res: R;
    try {
      res = await run(gate);
    } catch (e) {
      const proof = provenNotSent({ by: 'watch', watch });
      if (proof) releaseAgentSpend(id, booking, proof);
      else unknown(e instanceof Error ? e.message : String(e));
      if (e instanceof SpendRefused || refusal) return null;
      throw e;
    }
    if (res.txid) {
      settleAgentSpend(id, booking, { action: kind, detail: doneDetail(res), txid: res.txid });
      return res;
    }
    const proof = provenNotSent({ by: 'watch', watch });
    if (proof) releaseAgentSpend(id, booking, proof);
    else unknown(String(res.error ?? 'no transaction id came back'));
    return refusal ? null : res;
  };

  // stop.holdTokens in live mode: how many of the strategy's tokens this account holds now.
  const holding = await strategyHolding(ctx, id);

  if (a.kind === 'send') {
    if (!a.to) return { ok: false, text: 'Send needs a recipient.' };
    const req: ActionRequest = { kind: 'send', token: a.token, usd: a.usd, to: a.to };
    const g = checkAgentAction(id, req, { holding });
    if (!g.ok) return { ok: false, text: `Refused: ${g.reason}` };
    if (g.paper) return { ok: true, text: `Paper send of $${a.usd.toFixed(2)} to ${a.to}` };
    const sats = Math.round((a.usd / bsvUsd) * 1e8);
    const paymail = a.to.includes('@') ? a.to : undefined;
    // b-Aware 880: a paymail on the send list is paid at the wallet key it was first paid at. A host that now serves a
    // different key is refused until the owner loads the strategy again; guardedSendBsv checks the address against it.
    let identityKey: string | undefined;
    if (paymail) {
      let served: string | undefined;
      try {
        served = await io.payeeKey(paymail);
      } catch (e) {
        return { ok: false, text: `Refused: ${e instanceof Error ? e.message : String(e)}` };
      }
      const pinned = sendToPin(id, paymail);
      const why = !served ? SEND_TO_NO_KEY(paymail) : pinned && served !== pinned ? SEND_TO_KEY_CHANGED(paymail) : null;
      if (why) {
        appendAgentLog(id, { at: Date.now(), action: 'refused', detail: `Refused send to ${paymail}: ${why}`, usd: 0 });
        return { ok: false, text: `Refused: ${why}` };
      }
      identityKey = pinned ?? served;
    }
    const to = paymail ? { paymail, ...(identityKey ? { identityKey } : {}) } : { address: a.to };
    if (await lastLook('send', a.usd)) return refused();
    // A paymail's destination is fetched and checked inside send; the gated createAction looks again after that.
    // Review 13 Nov 2026: a txid with an error (paymail delivery failed after broadcast) is still money sent. It stays
    // booked so the caps see it, and answers ok so the caller doesn't retry and pay twice.
    const noteOf = (r: { error?: unknown; txid?: string }) =>
      r.error && r.txid && notYetSent(r.txid)
        ? ` (${String(r.error)})`
        : r.error
          ? ` (broadcast, but ${String(r.error)}; the payment was sent, don't send it again)`
          : '';
    const res = await bookedSpend(
      'send',
      a.usd,
      `Sending $${a.usd.toFixed(2)} to ${a.to}`,
      (r) =>
        `${notYetSent(r.txid ?? '') ? 'Queued, not confirmed as sent:' : 'Sent'} $${a.usd.toFixed(2)} to ${a.to}${noteOf(r)}`,
      (gate) =>
        io.send(gate(walletCtx), {
          requests: [{ ...to, satoshis: sats }],
          requireVerified: true,
        } as Parameters<typeof sendBsv.execute>[1]),
    );
    if (!res) return refused();
    if (!res.txid) return { ok: false, text: `Send failed: ${String(res.error ?? 'unknown error')}` };
    // First live payment to this paymail: its key is pinned for every later send (b-Aware 880).
    if (paymail && identityKey && !sendToPin(id, paymail)) pinSendTo(id, paymail, identityKey);
    const note = noteOf(res);
    const waiting = notYetSent(res.txid);
    const what = `$${a.usd.toFixed(2)} to ${a.to}${note}`;
    return {
      ok: true,
      text: waiting ? `Queued: ${what}. ${waiting}` : `Sent ${what}`,
      txid: res.txid,
      status: spendStatus(res.txid),
    };
  }

  // buy
  const ref = parseRoom('bsv21', a.token);
  if (!ref) return { ok: false, text: `${a.token} isn’t a BSV-21 token id.` };
  const [market, meta] = await Promise.all([io.roomMarket(ref, 40), io.roomMeta('bsv21', a.token).catch(() => null)]);
  const ticker = meta?.title?.replace(/^\$/, '');
  // b-Aware 878: the indexer's fee leaves the wallet too, so it counts in the budget and the caps (refused above the cap).
  let feeSats: number;
  try {
    feeSats = await io.purchaseOverlayFee(ctx, a.token);
  } catch (e) {
    return { ok: false, text: `Refused: ${e instanceof Error ? e.message : String(e)}` };
  }
  const feeUsd = (feeSats / 1e8) * bsvUsd;
  const pick = pickListing(market.listings, a.usd - feeUsd, bsvUsd);
  if (!pick) return { ok: false, text: `No listing of that token fits $${a.usd.toFixed(2)}.` };
  const priceTotalUsd = (pick.priceSats / 1e8) * bsvUsd;
  const usd = priceTotalUsd + feeUsd;
  // The picked listing's own per-token price, never the market floor (b-Aware report, 24 Oct 2026).
  const priceUsd = listingPriceUsd(pick, bsvUsd);
  const amount = priceUsd ? priceTotalUsd / priceUsd : undefined;
  const g = checkAgentAction(id, { kind: 'buy', token: a.token, ticker, usd, priceUsd, amount }, { holding });
  if (!g.ok) return { ok: false, text: `Refused: ${g.reason}` };
  if (g.paper) return { ok: true, text: `Paper buy: ${pick.label} for $${usd.toFixed(2)}` };
  const outpoint = walletOutpoint(pick.outpoint);
  try {
    await io.assertOrdLockV2(outpoint);
  } catch (e) {
    return { ok: false, text: e instanceof Error ? e.message : 'Listing check failed' };
  }
  // The caps above were checked against pick.priceSats plus feeSats, so those are the most the wallet may sign.
  let checked: OneSatContext;
  try {
    checked = await io.checkedPurchaseContext(walletCtx, {
      tokenId: a.token,
      outpoint,
      amount: BigInt(pick.amount ?? '0'),
      priceSats: pick.priceSats,
      maxOverlayFee: feeSats,
    });
  } catch (e) {
    return { ok: false, text: e instanceof Error ? e.message : 'Listing check failed' };
  }
  if (await lastLook('buy', usd)) return refused();
  // As for send: a txid means it went out, so it stays booked against the caps even if an error came with it.
  const noteOf = (r: { error?: unknown; txid?: string }) =>
    r.error ? ` (${r.txid && notYetSent(r.txid) ? '' : 'broadcast, but '}${String(r.error)})` : '';
  const res = await bookedSpend(
    'buy',
    usd,
    `Buying ${pick.label}`,
    (r) =>
      `${notYetSent(r.txid ?? '') ? 'Queued, not confirmed as sent: payment for' : 'Bought'} ${pick.label}${noteOf(r)}`,
    (gate) =>
      io.buy(gate(purchaseContext(checked, outpoint)), {
        tokenId: a.token,
        outpoint,
        amount: pick.amount ?? '0',
        ...MODULE_FINISHES,
      }),
  );
  if (!res) return refused();
  if (!res.txid) return { ok: false, text: `Buy failed: ${String(res.error ?? 'unknown error')}` };
  const waiting = notYetSent(res.txid);
  const what = `${pick.label} for $${usd.toFixed(2)}${noteOf(res)}`;
  return {
    ok: true,
    text: waiting ? `Queued: payment for ${what}. ${waiting}` : `Bought ${what}`,
    txid: res.txid,
    status: spendStatus(res.txid),
  };
};

/**
 * runAgentAction inside serialSpend: the cap check, the sign and the log append run one spend at a time, shared with
 * paired agents and pot payments (spendQueue.ts). b agent chat must use this (b-Aware 25 Oct 2026). Don't call it
 * from inside another serialSpend job: the queue would wait on itself.
 */
export const runAgentActionSerial = (...args: Parameters<typeof runAgentAction>): Promise<ActionResult> =>
  serialSpend(() => runAgentAction(...args));
