/**
 * Per-message room spend (owner, 8 Oct 2026): a priced token room's message and its payment
 * are ONE transaction, so they can't be separated. bit-sign verifies it on every post
 * (bit-sign src/lib/room-spend.ts; the commitment bytes must match `commitmentScript` there).
 *
 *   payment:    P2PKH sats to the issuer | BSV-21 `burn` output | BSV-21 `transfer` to the issuer
 *   commitment: OP_FALSE OP_RETURN <MAP> SET app bChat type room_pay
 *                 room <ticker> author <handle> body <sha256 hex of the text> rule <rule since>
 *
 * Pure helpers (tested in roomSpend.test.ts) + `payForMessage`, which builds and SIGNS the tx
 * with `noSend` (the wallet never broadcasts it) and returns its AtomicBEEF. bit-sign verifies,
 * broadcasts and only then stores the message; if it refuses before broadcasting, `releasePayment` aborts the
 * action once the chain confirms it has no copy (services/unsentGuard.ts).
 */
import { Hash, OP, P2PKH, PublicKey, Script, Utils } from '@bsv/sdk';
import { BSV21 } from '@1sat/templates';
import {
  BSV21_BASKET,
  bsv21FieldsFromOutput,
  bsv21FilterTags,
  buildBsv21CustomInstructions,
  executeTrackedAction,
  prepareP1SatArgs,
  type OneSatContext,
} from '@1sat/actions';
import { P1SAT_PROTOCOL } from '../../utils/onesatKeys';
import { buildInputAssetLabel, buildTokenLabel, readAssetIdTag } from '@1sat/types';
import { formatRaw } from './tokenRooms';
import { withTokenKeyCheck } from '../../services/tokenSpendGuard';
import { checkPayTo, GuardedPayError } from '../../services/guardedPay';
import { isNotSentProof, provenNotSent, type NotSentProof } from '../../services/notSent';
import { serverOutputsProblem } from '../../utils/paymentLimits';
import {
  refusedBeforeBroadcast,
  releaseAfterHandoff,
  type ReleaseOpts,
  type ReleaseOutcome,
  type UnsentWallet,
} from '../../services/unsentGuard';
import { assertNotPaused } from '../config/killSwitch';
import { cappedOverlayFee } from '../wallet/send/tokenFee';

/** Token id equality (dot or underscore outpoint form). */
const normalizeBsv21TokenId = (id: string) => id.trim().toLowerCase().replace('.', '_');

export const MAP_PREFIX = '1PuQa7K62MiKCtssSLKy1kh56WWU7MtUR5';

/** What one message must carry (the server's `spend_charge.charges`). */
export type MessageCharge =
  | { unit: 'sats'; amount: string; to: string }
  | { unit: 'token'; tokenId: string; amount: string; to: 'burn' | string };

/** GET token-gated `spend_charge`. */
export interface SpendCharge {
  rule: string;
  charges: MessageCharge[];
  unenforced: string | null;
  exempt: boolean;
}

const isAmt = (s: unknown): s is string => typeof s === 'string' && /^\d{1,30}$/.test(s) && !/^0+$/.test(s);

export function parseSpendCharge(v: unknown): SpendCharge | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { rule?: unknown; charges?: unknown; unenforced?: unknown; exempt?: unknown };
  const charges: MessageCharge[] = [];
  for (const c of Array.isArray(o.charges) ? o.charges : []) {
    const x = c as { unit?: unknown; amount?: unknown; to?: unknown; tokenId?: unknown };
    if (!isAmt(x.amount) || typeof x.to !== 'string' || !x.to) return null;
    if (x.unit === 'sats') charges.push({ unit: 'sats', amount: x.amount, to: x.to });
    else if (x.unit === 'token' && typeof x.tokenId === 'string')
      charges.push({ unit: 'token', tokenId: x.tokenId, amount: x.amount, to: x.to });
    else return null;
  }
  return {
    rule: typeof o.rule === 'string' ? o.rule : '',
    charges,
    unenforced: typeof o.unenforced === 'string' ? o.unenforced : null,
    exempt: o.exempt === true,
  };
}

/** Does posting here cost anything for me? */
export const mustPay = (c: SpendCharge | null | undefined): c is SpendCharge =>
  !!c && !c.exempt && c.charges.length > 0;

/** "5 $ACME, burned" / "100 sats to the issuer" */
export function chargeLabel(c: MessageCharge, symbol: string, dec: number): string {
  if (c.unit === 'sats') return `${c.amount} sats to the issuer`;
  return `${formatRaw(c.amount, dec)} $${symbol}${c.to === 'burn' ? ', burned' : ' to the issuer'}`;
}

/** "This message costs 5 $ACME, burned" */
export const costLine = (c: SpendCharge, symbol: string, dec: number) =>
  `This message costs ${c.charges.map((x) => chargeLabel(x, symbol, dec)).join(' + ')}`;

export const sha256Hex = (text: string) => Utils.toHex(Hash.sha256(Utils.toArray(text, 'utf8')));

export interface Commitment {
  room: string;
  author: string;
  body: string;
  rule: string;
}

/** Must produce the same bytes as bit-sign's commitmentScript. */
export function commitmentScript(c: Commitment): Script {
  const s = new Script().writeOpCode(OP.OP_FALSE).writeOpCode(OP.OP_RETURN);
  const push = (v: string) => s.writeBin(Utils.toArray(v, 'utf8'));
  push(MAP_PREFIX);
  push('SET');
  for (const [k, v] of [
    ['app', 'bChat'],
    ['type', 'room_pay'],
    ['room', c.room],
    ['author', c.author],
    ['body', c.body],
    ['rule', c.rule],
  ]) {
    push(k);
    push(v);
  }
  return s;
}

export const commitmentFor = (ticker: string, handle: string, text: string, rule: string): Commitment => ({
  room: ticker.replace(/^\$/, ''),
  author: handle.replace(/^\$/, '').toLowerCase(),
  body: sha256Hex(text.trim()),
  rule,
});

export interface PlannedOutput {
  lockingScript: string;
  satoshis: number;
  outputDescription: string;
}

/**
 * The payment + commitment outputs for one message (token CHANGE and fees are added by the
 * builder). Order: token outputs first, then sats, then the commitment.
 */
export function paymentOutputs(charges: MessageCharge[], commitment: Commitment): PlannedOutput[] {
  const out: PlannedOutput[] = [];
  for (const c of charges) {
    if (c.unit !== 'token') continue;
    const script =
      c.to === 'burn'
        ? BSV21.burn(c.tokenId, BigInt(c.amount)).lock()
        : BSV21.transfer(c.tokenId, BigInt(c.amount)).lock(new P2PKH().lock(c.to));
    out.push({
      lockingScript: script.toHex(),
      satoshis: 1,
      outputDescription: c.to === 'burn' ? 'Room message burn' : 'Room message payment',
    });
  }
  for (const c of charges) {
    if (c.unit !== 'sats') continue;
    out.push({
      lockingScript: new P2PKH().lock(c.to).toHex(),
      satoshis: Number(c.amount),
      outputDescription: 'Room message payment',
    });
  }
  out.push({ lockingScript: commitmentScript(commitment).toHex(), satoshis: 0, outputDescription: 'Room message' });
  return out;
}

// ── confirm / auto-pay settings ──

/**
 * The coin a charge is paid in: sats, or one BSV-21 token. A "don't ask" limit only ever covers the coin it was set
 * in, so a room that changes its price to sats or to another token asks again (b-Aware 15 Dec 2026).
 */
export type SpendUnit = { unit: 'sats' } | { unit: 'token'; tokenId: string };

const unitKey = (u: SpendUnit) => (u.unit === 'sats' ? 'sats' : `token:${normalizeBsv21TokenId(u.tokenId)}`);

/** Same coin? Token ids compare in either outpoint form ('.' or '_'), case-insensitive. */
export const sameUnit = (a: SpendUnit | null, b: SpendUnit | null): boolean => !!a && !!b && unitKey(a) === unitKey(b);

/** The one coin every charge is paid in, or null when there are none or they mix coins (sats + token, two tokens). */
export function chargeUnit(c: SpendCharge): SpendUnit | null {
  let u: SpendUnit | null = null;
  for (const x of c.charges) {
    const v: SpendUnit = x.unit === 'sats' ? { unit: 'sats' } : { unit: 'token', tokenId: x.tokenId };
    if (u && !sameUnit(u, v)) return null;
    u = v;
  }
  return u;
}

export interface SpendPrefs {
  /** Per room: pay without asking when the cost is ≤ this (raw, in `unit`). '' = always ask. */
  autoUnderRaw: string;
  /** Per room, per app session: stop auto-paying past this total (raw, in `unit`). '' = no auto-pay cap. */
  sessionCapRaw: string;
  /** The coin both amounts were set in. null (also every pref saved before 15 Dec 2026) = always ask. */
  unit: SpendUnit | null;
}
export const NO_AUTO_PAY: SpendPrefs = { autoUnderRaw: '', sessionCapRaw: '', unit: null };
const PREF_KEY = (roomKey: string) => `bwx.roomSpend.${roomKey}`;

function parseUnit(v: unknown): SpendUnit | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { unit?: unknown; tokenId?: unknown };
  if (o.unit === 'sats') return { unit: 'sats' };
  if (o.unit === 'token' && typeof o.tokenId === 'string' && o.tokenId.trim())
    return { unit: 'token', tokenId: o.tokenId };
  return null;
}

export function loadPrefs(roomKey: string, store: Pick<Storage, 'getItem'> | null = safeStorage()): SpendPrefs {
  try {
    const v = JSON.parse(store?.getItem(PREF_KEY(roomKey)) || 'null') as Record<string, unknown> | null;
    const unit = parseUnit(v?.unit);
    // No coin recorded: the amounts mean nothing, so nothing is paid without asking.
    if (!unit) return { ...NO_AUTO_PAY };
    const under = v?.autoUnderRaw;
    const cap = v?.sessionCapRaw;
    return { autoUnderRaw: isAmt(under) ? under : '', sessionCapRaw: isAmt(cap) ? cap : '', unit };
  } catch {
    return { ...NO_AUTO_PAY };
  }
}

export function savePrefs(roomKey: string, p: SpendPrefs, store: Pick<Storage, 'setItem'> | null = safeStorage()) {
  try {
    store?.setItem(PREF_KEY(roomKey), JSON.stringify(p));
  } catch {
    /* private mode */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Spent this app session, per room key and coin (memory only: a restart is a new session). */
const sessionSpent = new Map<string, bigint>();
const spentKey = (roomKey: string, u: SpendUnit) => `${roomKey}\n${unitKey(u)}`;
/** Spent in this room in one coin. A null coin (mixed or no charges) has no total: 0, and needsConfirm asks anyway. */
export const spentThisSession = (roomKey: string, unit: SpendUnit | null): bigint =>
  (unit && sessionSpent.get(spentKey(roomKey, unit))) || BigInt(0);
/** Adds each charge to its own coin's total. */
export function recordSpent(roomKey: string, c: SpendCharge): void {
  for (const x of c.charges) {
    const u: SpendUnit = x.unit === 'sats' ? { unit: 'sats' } : { unit: 'token', tokenId: x.tokenId };
    sessionSpent.set(spentKey(roomKey, u), spentThisSession(roomKey, u) + BigInt(x.amount));
  }
}
/** Which run of totals this is: a payment counted before a reset gives nothing back to the totals after it. */
let totalsRun = 0;
export const resetSessionSpend = () => {
  totalsRun++;
  sessionSpent.clear();
};

/** A signed payment for one message, kept until it is sent so a retry reuses it (and its charge) instead of paying again. */
export type MessageSpend = {
  beef: string;
  rule: string;
  txid: string;
  charge: SpendCharge;
  counted?: boolean;
  release?: (proof: NotSentProof | null) => void;
  /** A send failed without a clear answer: this payment may be on the network, so its amount stays counted for good. */
  mayBeOut?: true;
};

/**
 * Counts a payment toward the session cap BEFORE it is made, so messages sent quickly one after another are each checked
 * against a total that already includes the ones still on their way. The caller marks the payment `counted` once it
 * exists, or calls the returned function with the proof that nothing went out, which takes the amount off again (once).
 */
export function reserveSpend(roomKey: string, c: SpendCharge): (proof: NotSentProof | null) => void {
  recordSpent(roomKey, c);
  let held = true;
  const run = totalsRun;
  return (proof) => {
    if (!held || !isNotSentProof(proof)) return;
    held = false;
    if (run !== totalsRun) return;
    for (const x of c.charges) {
      const u: SpendUnit = x.unit === 'sats' ? { unit: 'sats' } : { unit: 'token', tokenId: x.tokenId };
      const left = spentThisSession(roomKey, u) - BigInt(x.amount);
      // Never below zero: the totals may have been reset meanwhile.
      sessionSpent.set(spentKey(roomKey, u), left > BigInt(0) ? left : BigInt(0));
    }
  };
}

/**
 * Counts a message's payment toward the session cap once, however many sends it takes (b-Aware 927). The charge is
 * kept with the payment, so a retry that reuses it (and passes no new charge) still counts it. Called when the send
 * succeeds, and when it fails in a way that may have broadcast it (anything but a refusal before broadcast): the cap
 * may over-count a payment that never went out, never under-count one that did.
 */
export function countSpendOnce(roomKey: string, spend: MessageSpend): void {
  if (spend.counted) return;
  recordSpent(roomKey, spend.charge);
  spend.counted = true;
}

/** Total raw amount across the charges. Only meaningful when chargeUnit(c) is not null. */
export const totalRaw = (c: SpendCharge): bigint => c.charges.reduce((n, x) => n + BigInt(x.amount), BigInt(0));

/**
 * Ask before paying? Yes unless the charge is in exactly the coin the limit was set in, is under the room's
 * "don't ask" amount, and stays within the session cap. `spent` is this session's total in that coin
 * (spentThisSession(roomKey, chargeUnit(c))).
 */
export function needsConfirm(c: SpendCharge, prefs: SpendPrefs, spent: bigint): boolean {
  if (!prefs.autoUnderRaw) return true;
  const unit = chargeUnit(c);
  if (!unit || !sameUnit(unit, prefs.unit)) return true;
  const cost = totalRaw(c);
  if (cost > BigInt(prefs.autoUnderRaw)) return true;
  if (prefs.sessionCapRaw && spent + cost > BigInt(prefs.sessionCapRaw)) return true;
  return false;
}

// ── building the transaction ──

/** Sign, never broadcast: bit-sign broadcasts after it verifies (owner, 8 Oct 2026). */
export const NO_SEND = { randomizeOutputs: false, noSend: true } as const;

/**
 * The server answered with an error after the rawtx was handed to it. Drop the unsent action ONLY when that answer
 * was an explicit refusal before broadcast (a 4xx) AND the chain has no copy after ~30 s of retries; otherwise
 * keep it and settle it once the chain has it (services/unsentGuard.ts, P0 25 Oct 2026: a server that broadcast
 * and then errored made the old unconditional abort lose 28.67 BSV of change).
 */
export async function releasePayment(
  ctx: OneSatContext,
  txid: string,
  cause: unknown,
  opts: Omit<ReleaseOpts, 'notBroadcast'> = {},
): Promise<ReleaseOutcome> {
  return releaseAfterHandoff(ctx.wallet as unknown as UnsentWallet, txid, {
    ...opts,
    notBroadcast: refusedBeforeBroadcast(cause),
  });
}

/**
 * A send failed and its payment is kept for a retry: counted, once. Never given back either, unless the room turned the
 * message away before sending the payment on (busy, signed out): then a proven refusal of the retry still can.
 */
export function sendUnclear(roomKey: string, spend: MessageSpend, cause: unknown): void {
  if (!refusedBeforeBroadcast(cause)) spend.mayBeOut = true;
  countSpendOnce(roomKey, spend);
}

/**
 * The room refused the message. Its payment is dropped (releasePayment), and only when that proves nothing went out is
 * its amount taken off the session total: the network has no copy, the wallet dropped it, and no earlier send of the
 * same payment ended without an answer. Until then, and otherwise, it stays counted.
 */
export async function sendRefused(
  ctx: OneSatContext,
  spend: MessageSpend,
  cause: unknown,
  opts: Omit<ReleaseOpts, 'notBroadcast'> = {},
): Promise<void> {
  const outcome = await releasePayment(ctx, spend.txid, cause, opts);
  if (!spend.mayBeOut) spend.release?.(provenNotSent({ by: 'release', outcome }));
}

/** Minimum charges (owner, 8 Oct 2026). Token rules: at least 1 raw unit. */
export const SATS_FLOOR = 50;
export const spendFloorError = (unit: 'token' | 'sats', raw: string): string | null =>
  unit === 'sats' && BigInt(raw) < BigInt(SATS_FLOOR) ? `At least ${SATS_FLOOR} sats per message` : null;

type ListedOutput = { outpoint: string; tags?: string[]; customInstructions?: string };

/**
 * Build, sign and broadcast the message tx through the wallet. Returns the AtomicBEEF hex for
 * the post (`spend.beef`) and the txid. Token inputs are only spent once the overlay says they
 * are valid (as sendBsv21 does), so the server's provenance check passes.
 */
/**
 * b-Aware 25 Oct 2026: a charge's payee must be the room's issuer (from the room, not from the charge), or a burn.
 * Pure; throws GuardedPayError.
 */
export function checkChargePayees(charges: MessageCharge[], issuerAddress: string | null | undefined): void {
  for (const c of charges) {
    if (c.unit === 'token' && c.to === 'burn') continue;
    checkPayTo(c.to, { kind: 'bound', address: issuerAddress, who: "the room's issuer" });
  }
}

export async function payForMessage(
  ctx: OneSatContext,
  m: { ticker: string; handle: string; text: string; charge: SpendCharge; issuerAddress: string | null | undefined },
): Promise<{ beef: string; txid: string }> {
  checkChargePayees(m.charge.charges, m.issuerAddress);
  return payForCharges(ctx, { ...m, approvedPayees: m.charge.charges.map((c) => c.to) });
}

/**
 * b-Aware 26 Oct 2026: every payee must be one the user approved on the sheet (paid listening: the speakers or issuer
 * the approval sheet named), or a token burn. Same per-charge checkPayTo as checkChargePayees. Pure; throws.
 */
export function checkApprovedPayees(charges: MessageCharge[], approved: readonly string[]): void {
  for (const c of charges) {
    if (c.unit === 'token' && c.to === 'burn') continue;
    checkPayTo(c.to, { kind: 'bound', address: approved.includes(c.to) ? c.to : null, who: 'a payee you approved' });
  }
}

/** The most people one payment is split between: a paid Space's stage (bit-sign lib/paid-listening.ts MAX_PAYOUTS). */
export const MAX_CHARGES = 200;
/**
 * The server chose how many charges there are and the rule's name: both decide how large the transaction is, and so its
 * network fee. Checked on what will be signed (utils/paymentLimits.ts). Pure; throws.
 */
export function checkChargeSize(m: { ticker: string; handle: string; text: string; charge: SpendCharge }): void {
  const { charges, rule } = m.charge;
  // Counted before the scripts are built, and + 1 below for the message's own record.
  const why =
    charges.length > MAX_CHARGES
      ? 'it is split into too many parts'
      : serverOutputsProblem(paymentOutputs(charges, commitmentFor(m.ticker, m.handle, m.text, rule)), 0, {
          maxOutputs: MAX_CHARGES + 1,
          countOnly: true,
        });
  if (why) throw new GuardedPayError(`the room sent payment details we can't accept: ${why}`);
}

/**
 * Paid listening (spaces/paidListen.ts) pays the Space's speakers from a plan the user approved. The payees are
 * checked here, before anything is signed, against `approvedPayees` (what the approval sheet named); it is required,
 * so no caller can skip the check.
 */
export async function payForCharges(
  ctx: OneSatContext,
  m: { ticker: string; handle: string; text: string; charge: SpendCharge; approvedPayees: readonly string[] },
): Promise<{ beef: string; txid: string }> {
  checkApprovedPayees(m.charge.charges, m.approvedPayees);
  checkChargeSize(m);
  await assertNotPaused('spending');
  const tokenIds = m.charge.charges.flatMap((c) => (c.unit === 'token' ? [c.tokenId] : []));
  if (!tokenIds.length) return payForMessageOnce(ctx, m);
  // F-3: token inputs whose records can't be signed are fixed before, and once after, an empty unlock.
  return withTokenKeyCheck(ctx, tokenIds, () => payForMessageOnce(ctx, m));
}

async function payForMessageOnce(
  ctx: OneSatContext,
  m: { ticker: string; handle: string; text: string; charge: SpendCharge },
): Promise<{ beef: string; txid: string }> {
  const commitment = commitmentFor(m.ticker, m.handle, m.text, m.charge.rule);
  const planned = paymentOutputs(m.charge.charges, commitment);
  const tokens = m.charge.charges.filter((c): c is Extract<MessageCharge, { unit: 'token' }> => c.unit === 'token');
  const tokenId = tokens[0]?.tokenId;
  if (tokens.some((t) => t.tokenId !== tokenId)) throw new Error('One token per message payment');

  if (!tokenId) {
    const r = await ctx.wallet.createAction({
      description: `Message in $${commitment.room}`,
      outputs: planned,
      options: NO_SEND,
    });
    if (!r.tx || !r.txid) throw new Error('The wallet did not return the payment');
    return { beef: Utils.toHex(r.tx), txid: r.txid };
  }

  const need = tokens.reduce((n, t) => n + BigInt(t.amount), BigInt(0));
  if (!ctx.services?.bsv21) throw new Error('Token services unavailable');
  const details = await ctx.services.bsv21.getTokenDetails(tokenId, { fresh: true });
  const list = await ctx.wallet.listOutputs({
    basket: BSV21_BASKET,
    includeTags: true,
    includeCustomInstructions: true,
    include: 'entire transactions',
    limit: 10000,
  });
  const fields = (o: ListedOutput) =>
    bsv21FieldsFromOutput({ tags: o.tags, customInstructions: o.customInstructions, outpoint: o.outpoint });
  const mine = (list.outputs as ListedOutput[]).filter((o) => {
    const id = fields(o).tokenId;
    return !!id && normalizeBsv21TokenId(id) === normalizeBsv21TokenId(tokenId);
  });
  const states = new Map<string, string>();
  for (const s of await ctx.services.bsv21.getOutputStatus(
    tokenId,
    mine.map((o) => o.outpoint),
  ))
    states.set(s.outpoint, s.state);
  const selected: ListedOutput[] = [];
  let have = BigInt(0);
  for (const o of mine) {
    if (have >= need) break;
    const amt = fields(o).amt;
    if (!amt || states.get(o.outpoint) !== 'valid') continue;
    selected.push(o);
    have += BigInt(amt);
  }
  if (have < need) throw new Error(`Not enough $${details.token.sym ?? 'tokens'} ready to spend`);

  const outputs: Array<PlannedOutput & { basket?: string; tags?: string[]; customInstructions?: string }> = [
    ...planned,
  ];
  const change = have - need;
  let tokenOuts = tokens.length;
  if (change > BigInt(0)) {
    tokenOuts++;
    const keyID = `${tokenId}-${Date.now()}`;
    const { publicKey } = await ctx.wallet.getPublicKey({
      protocolID: P1SAT_PROTOCOL,
      keyID,
      counterparty: 'self',
      forSelf: true,
    });
    const lock = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress());
    // Change goes right after the payment outputs, before sats and the commitment.
    outputs.splice(tokens.length, 0, {
      lockingScript: BSV21.transfer(tokenId, change).lock(lock).toHex(),
      satoshis: 1,
      outputDescription: 'Token change',
      basket: BSV21_BASKET,
      tags: bsv21FilterTags({ tokenId }),
      customInstructions: buildBsv21CustomInstructions({
        token: {
          id: tokenId,
          op: 'transfer',
          amt: change.toString(),
          sym: details.token.sym,
          dec: details.token.dec ?? 0,
          icon: details.token.icon,
        },
        protocolID: P1SAT_PROTOCOL,
        keyID,
        counterparty: 'self',
      }),
    });
  }
  // Capped (H-5, b-Aware 28 Oct 2026), and only to the token's own fee address (row 123): the indexer's fee is read
  // at spend time.
  const overlay = cappedOverlayFee(tokenId, details.status?.fee_address, details.status?.fee_per_output, tokenOuts);
  if (overlay) {
    outputs.push({
      lockingScript: new P2PKH().lock(overlay.address).toHex(),
      satoshis: overlay.sats,
      outputDescription: 'Overlay processing fee',
    });
  }
  const inputBEEF = list.BEEF ? Array.from(list.BEEF) : undefined;
  if (!inputBEEF?.length) throw new Error('Token inputs unavailable');
  const args = await prepareP1SatArgs(ctx, {
    description: `Message in $${commitment.room}`,
    labels: [
      buildTokenLabel(tokenId),
      ...selected
        .map((o) => readAssetIdTag(o.tags))
        .filter((id): id is string => !!id)
        .map((id) => buildInputAssetLabel(BSV21_BASKET, id)),
    ],
    inputBEEF,
    inputs: selected.map((o) => ({
      outpoint: o.outpoint,
      inputDescription: 'Token input',
      unlockingScriptLength: 108,
    })),
    outputs,
    options: NO_SEND,
  });
  const spends = selected
    .map((o) => readAssetIdTag(o.tags))
    .filter((id): id is string => !!id)
    .map((id) => ({ basket: BSV21_BASKET, id }));
  const res = await executeTrackedAction(ctx.wallet, args, undefined, inputBEEF, undefined, {
    spends,
    permissionScheme: 'bsv21',
  });
  if (res.error || !res.tx || !res.txid) throw new Error(res.error || 'The wallet did not return the payment');
  // No overlay submit here: the tx is not on the network until bit-sign broadcasts it.
  return { beef: Utils.toHex(res.tx), txid: res.txid };
}
