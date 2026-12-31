/**
 * Lock BSV: the wallet side. Lock outputs are the same script, basket, tags and key as @1sat/actions
 * lockBsv (so the Wallet's Locks row, auto-claim and unlockBsv all see them). The only difference is
 * that one transaction may also carry the optional receipt inscription (receipt.ts), which lockBsv
 * cannot add. Claiming uses unlockBsv unchanged.
 *
 * Plans (labels, modes, dollar targets) live in localStorage per account; the coins never depend on
 * them. Lose the plan and the locks still show in the Wallet and still claim.
 */
import {
  buildOrdinalCustomInstructions,
  executeTrackedAction,
  listLocks,
  LOCK_BASKET,
  ORDINALS_BASKET,
  unlockBsv,
  WOC_MAINNET_URL,
  type OneSatContext,
} from '@1sat/actions';
import { P1SAT_PROTOCOL } from '../../utils/onesatKeys';
import { buildInscriptionScript, Lock } from '@1sat/templates';
import { Beef, Hash, P2PKH, PublicKey, Random, Script, Transaction, Utils } from '@bsv/sdk';
import { readAssetIdTag } from '@1sat/types';
import { buildReceipt, receiptMap, receiptSvg, type Receipt, type ReceiptIdentity, type ReceiptMode } from './receipt';
import { MAX_PIECES, MIN_PIECE_SATS, mergePlans, type LockMode, type LockPlan, type PlanPiece } from './schedule';
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { FEE_PER_KB } from '../../utils/constants';
import { APP_NAME } from '../storeBuild';

const LOCK_KEY_ID = 'lock';
const planKey = (account: string) => `bwx.lockPlans.${account}`;

/** The account's settings copy (restored from a backup file with the account). */
const backedPlans = (cs: ChromeStorageService | undefined, account: string): LockPlan[] => {
  const a = cs?.getAllAccounts().find((x) => x.addresses?.identityAddress === account);
  const list = a?.settings?.lockPlans;
  return Array.isArray(list) ? (list as LockPlan[]) : [];
};

export function loadPlans(account: string, cs?: ChromeStorageService): LockPlan[] {
  let local: LockPlan[] = [];
  try {
    local = JSON.parse(localStorage.getItem(planKey(account)) || '[]') as LockPlan[];
  } catch {
    local = [];
  }
  return mergePlans(local, backedPlans(cs, account));
}

/** localStorage for speed, plus the account's settings so the backup file includes them. */
export function savePlans(account: string, plans: LockPlan[], cs?: ChromeStorageService) {
  try {
    localStorage.setItem(planKey(account), JSON.stringify(plans));
  } catch {
    // storage full / blocked: the locks themselves are on chain and in the wallet
  }
  const found = cs?.getAllAccounts().find((x) => x.addresses?.identityAddress === account);
  if (!cs || !found) return;
  const { address: _drop, ...acct } = found as typeof found & { address?: string };
  void cs
    .updateNested('accounts', {
      [account]: { ...acct, settings: { ...acct.settings, lockPlans: plans } },
    } as Parameters<typeof cs.updateNested<'accounts'>>[1])
    .catch(() => undefined);
}

/** The address every lock in this wallet pays to (lockBsv's derived key). */
export async function lockAddress(ctx: OneSatContext): Promise<string> {
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID: LOCK_KEY_ID,
    counterparty: 'self',
    forSelf: true,
  });
  return PublicKey.fromString(publicKey).toAddress();
}

export type CreateLockInput = {
  label: string;
  mode: LockMode;
  pieces: { height: number; sats: number; usdTarget?: number; tail?: boolean }[];
  /** Mint the public receipt inscription in the same transaction. Default off. */
  receipt?: { identity: Omit<ReceiptIdentity, 'address'> & { address: string }; rate?: number };
  usdPerPayout?: number;
  bufferPct?: number;
  pct?: number;
  base?: LockPlan['base'];
  pendingAmounts?: number[];
  frequency?: LockPlan['frequency'];
  customDays?: number;
  surplusTo?: LockPlan['surplusTo'];
  curve?: LockPlan['curve'];
  pot?: string;
};

/** Lock outputs (and the receipt) in one transaction. Returns the txid. */
async function lockTx(
  ctx: OneSatContext,
  address: string,
  pieces: CreateLockInput['pieces'],
  receipt?: { hex: string; ci: string; tags: string[] },
) {
  if (pieces.length === 0 || pieces.length > MAX_PIECES) throw new Error(`A lock needs 1 to ${MAX_PIECES} payouts.`);
  const outputs = pieces.map((p) => {
    const script = Lock.lock(address, p.height);
    const d = Lock.decode(script);
    if (!d || d.until !== p.height) throw new Error('Could not build the lock script.');
    return {
      lockingScript: script.toHex(),
      satoshis: p.sats,
      outputDescription: `Lock ${p.sats} sats until block ${d.until}`,
      basket: LOCK_BASKET,
      tags: [`until:${d.until}`],
      customInstructions: JSON.stringify({ protocolID: P1SAT_PROTOCOL, keyID: LOCK_KEY_ID }),
    };
  });
  const all: Parameters<typeof executeTrackedAction>[1]['outputs'] = [...outputs];
  // The receipt comes after the locks (the receipt names them as vout 0..n-1).
  if (receipt)
    all!.push({
      lockingScript: receipt.hex,
      satoshis: 1,
      outputDescription: 'Lock receipt',
      basket: ORDINALS_BASKET,
      tags: receipt.tags,
      customInstructions: receipt.ci,
    });
  const res = await executeTrackedAction(
    ctx.wallet,
    {
      description: `Lock BSV in ${pieces.length} output(s)`,
      outputs: all,
      options: { acceptDelayedBroadcast: false, randomizeOutputs: false },
    },
    undefined,
    undefined,
    undefined,
    { spends: [], permissionScheme: 'lock' },
  );
  if (!res.txid) throw new Error('The wallet did not return a transaction id.');
  return res.txid;
}

/** The receipt inscription output, to a fresh key of the wallet's own ordinals (as @1sat/actions inscribe). */
export async function receiptOutput(
  ctx: OneSatContext,
  r: Receipt,
): Promise<{ hex: string; ci: string; tags: string[] }> {
  const keyID = `inscribe-${Utils.toHex(Random(8))}`;
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: P1SAT_PROTOCOL,
    keyID,
    counterparty: 'self',
    forSelf: true,
  });
  const dest = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress());
  const content = new TextEncoder().encode(receiptSvg(r));
  const tags = ['type:image/svg+xml', 'origin', 'lock-receipt'];
  return {
    hex: buildInscriptionScript(dest, content, 'image/svg+xml', receiptMap(r)).toHex(),
    ci: buildOrdinalCustomInstructions({ protocolID: P1SAT_PROTOCOL, keyID, tags, name: `${APP_NAME} lock receipt` }),
    tags,
  };
}

/** Lock a schedule. Irreversible once broadcast: the caller must have shown the confirmation step. */
export async function createLock(
  ctx: OneSatContext,
  account: string,
  input: CreateLockInput,
  cs?: ChromeStorageService,
): Promise<LockPlan> {
  const address = await lockAddress(ctx);
  let receiptOut: { hex: string; ci: string; tags: string[] } | undefined;
  if (input.receipt) {
    const r = buildReceipt({
      mode: input.mode as ReceiptMode,
      pieces: input.pieces,
      lockAddress: address,
      identity: input.receipt.identity,
      rate: input.receipt.rate,
      usdPerPayout: input.usdPerPayout,
      bufferPct: input.bufferPct,
      pct: input.pct,
      pctBase: input.base,
      curve: input.curve,
    });
    receiptOut = await receiptOutput(ctx, r);
  }
  const txid = await lockTx(ctx, address, input.pieces, receiptOut);
  const plan: LockPlan = {
    id: txid,
    label: input.label || 'Lock',
    mode: input.mode,
    txids: [txid],
    createdAt: new Date().toISOString(),
    pieces: input.pieces.map((p, vout) => ({ ...p, vout, txid })),
    usdPerPayout: input.usdPerPayout,
    bufferPct: input.bufferPct,
    pct: input.pct,
    base: input.base,
    receipt: !!input.receipt,
    pendingAmounts: input.pendingAmounts,
    frequency: input.frequency,
    customDays: input.customDays,
    surplusTo: input.surplusTo,
    ...(input.curve && input.curve.kind !== 'linear' ? { curve: input.curve } : {}),
    ...(input.pot ? { pot: input.pot } : {}),
  };
  savePlans(account, [plan, ...loadPlans(account, cs)], cs);
  return plan;
}

/** Add more lock pieces to an existing plan (a dollar-target surplus, or the next percent batch). */
export async function relock(
  ctx: OneSatContext,
  account: string,
  planId: string,
  pieces: PlanPiece[],
  pendingAmounts?: number[],
  cs?: ChromeStorageService,
) {
  const address = await lockAddress(ctx);
  const txid = await lockTx(ctx, address, pieces);
  const plans = loadPlans(account, cs).map((p) =>
    p.id === planId
      ? {
          ...p,
          txids: [...p.txids, txid],
          pieces: [...p.pieces, ...pieces.map((x, vout) => ({ ...x, vout, txid }))],
          pendingAmounts: pendingAmounts ?? p.pendingAmounts,
        }
      : p,
  );
  savePlans(account, plans, cs);
  return txid;
}

/** Outpoints still unspent in the wallet's lock basket. */
export async function walletLockOutpoints(
  ctx: OneSatContext,
): Promise<{ outpoint: string; satoshis: number; until: number }[]> {
  const res = await listLocks.execute(ctx, { limit: 10000 });
  if (!('outputs' in res) || !res.outputs) return [];
  return res.outputs.map((o) => ({
    outpoint: o.outpoint.replace('_', '.'),
    satoshis: o.satoshis,
    until: Number.parseInt(o.tags?.find((t) => t.startsWith('until:'))?.slice(6) ?? '0', 10),
  }));
}

/**
 * Plan pieces against the lock basket: a matured piece whose output is no longer there is claimed; a piece whose
 * output IS there is not claimed, whatever the plan said (a restore can bring plans back before "Find my locks" files
 * their locks; review 21 L4).
 */
export function syncClaimed(plans: LockPlan[], unspent: Set<string>, height: number): LockPlan[] {
  return plans.map((p) => ({
    ...p,
    pieces: p.pieces.map((x) => {
      if (unspent.has(`${x.txid}.${x.vout}`)) return x.claimed ? { ...x, claimed: false } : x;
      return x.claimed || x.height > height ? x : { ...x, claimed: true };
    }),
  }));
}

/** Outpoints of the plan pieces not yet claimed (a claimed piece never hides a lock that is in the wallet). */
export function unclaimedOutpoints(plans: LockPlan[]): Set<string> {
  return new Set(plans.flatMap((p) => p.pieces.filter((x) => !x.claimed).map((x) => `${x.txid}.${x.vout}`)));
}

/**
 * The `id:` tracking tag "Find my locks" gives a lock it files: `id:<16 hex>_<vout>`, the shape @1sat/actions stamps
 * (`<actionId>_<index>`), with the action id derived from the txid so every device gives the same lock the same id.
 * It also tells a found lock (which may be anyone's dust) from one this wallet made (a random action id).
 */
export const foundLockIdTag = (txid: string, vout: number): string =>
  `id:${Utils.toHex(Hash.sha256(Utils.toArray(`bwx found lock\n${txid.toLowerCase()}`, 'utf8')).slice(0, 8))}_${vout}`;

/** Locks "Find my locks" adds (anyone can pay to the public lock address) are claimed only from this amount up. */
export const FOUND_CLAIM_MIN_SATS = MIN_PIECE_SATS;
/** The most locks one claim spends; more are claimed in further transactions. */
export const CLAIM_MAX_INPUTS = 50;
/** One lock input: outpoint + sequence + the ~1.2 kB unlocking script (unlockBsv budgets 1,205 bytes). */
const CLAIM_INPUT_BYTES = 1_250;
/** A claim's own bytes (version, counts, lock time, the change output): charged to every input, to be safe. */
const CLAIM_OVERHEAD_BYTES = 60;

/** The fee one lock input costs at `satsPerKb` (the wallet's fee rate), its share of the claim's overhead included. */
export const claimFeePerInput = (satsPerKb: number = FEE_PER_KB) =>
  Math.ceil(((CLAIM_INPUT_BYTES + CLAIM_OVERHEAD_BYTES) * Math.max(1, satsPerKb)) / 1000);

export type ClaimPick = { outpoint: string; id: string; satoshis: number; until: number };

/** The fee rate below which a claim priced by a store other than this device's is never assumed (sat/kB). */
export const REMOTE_CLAIM_SATS_PER_KB = 1_000;

/**
 * The rate claims are priced at. On the device store the toolbox charges the wallet's own rate. With the remote store
 * active (or when the store can't be told, `store` undefined) the remote's fee model prices the claim and may charge
 * more, so the rule assumes at least REMOTE_CLAIM_SATS_PER_KB (1 sat/byte, ten times the default): a lock only just
 * above the fee at our rate is then left, never claimed at a loss. `store` is lockScanStore()'s fingerprint.
 */
export const claimSatsPerKb = (rate: number, store: string | undefined): number =>
  store === undefined || store.endsWith('|remote') ? Math.max(rate, REMOTE_CLAIM_SATS_PER_KB) : rate;

/**
 * Which matured locks a claim may spend (review 21 M2, N3). Every claim path goes through this, and no claim spends
 * more in fees than it recovers:
 * - matured by its lock script (`until` read from the script when the row carries it; re-check 2), with an `id:` tag
 *   (unlockBsv spends by it). unlockBsv reads the `until:` tag for "matured" and for nLockTime, so the tag must lie
 *   between the script's height and the tip, or the row is skipped: one bad tag can never sink a whole claim;
 * - a script to `lockAddress` when given (anything else in the basket can't be signed for);
 * - worth more than its fee at the claim's rate (each input pays its own fee and the claim's overhead);
 * - a lock "Find my locks" filed (it may be anyone's dust): at least FOUND_CLAIM_MIN_SATS as well.
 * Oldest first. claimLocks splits the picks into claims of at most CLAIM_MAX_INPUTS.
 */
export function claimableLocks(
  outputs: { outpoint: string; satoshis: number; tags?: string[]; lockingScript?: string }[],
  height: number,
  { satsPerKb = FEE_PER_KB, lockAddress: address }: { satsPerKb?: number; lockAddress?: string } = {},
): { ids: string[]; sats: number; picks: ClaimPick[] } {
  const fee = claimFeePerInput(satsPerKb);
  const picks: ClaimPick[] = [];
  for (const o of outputs) {
    const op = o.outpoint.replace(/_(\d+)$/, '.$1');
    const [txid, vout] = op.split('.');
    const tagRaw = o.tags?.find((t) => t.startsWith('until:'))?.slice(6) ?? '';
    const tagUntil = /^\d{1,10}$/.test(tagRaw) ? Number(tagRaw) : NaN;
    let until = tagUntil;
    if (o.lockingScript) {
      let d: ReturnType<typeof Lock.decode> = null;
      try {
        d = Lock.decode(Script.fromHex(o.lockingScript));
      } catch {
        d = null;
      }
      if (!d || (address && d.address !== address)) continue;
      if (!(d.until > 0) || !(tagUntil >= d.until)) continue; // unlockBsv's nLockTime would fail the script
      until = d.until;
    } else if (address) continue; // can't check whose lock it is
    const id = readAssetIdTag(o.tags);
    if (!id || !(until > 0) || until > height || !(tagUntil <= height) || !(o.satoshis > fee)) continue;
    const found = `id:${id}` === foundLockIdTag(txid ?? '', Number(vout));
    if (found && o.satoshis < FOUND_CLAIM_MIN_SATS) continue;
    picks.push({ outpoint: op, id, satoshis: o.satoshis, until });
  }
  picks.sort((a, b) => a.until - b.until);
  return { ids: picks.map((p) => p.id), sats: picks.reduce((t, p) => t + p.satoshis, 0), picks };
}

export type ClaimResult = {
  txids: string[];
  /** Outpoints the claims actually spent (read from the signed transactions). */
  spent: Set<string>;
  sats: number;
  /** A later claim failed after earlier ones went through: what it said. */
  error?: string;
};

/** The outpoints a signed claim spends, from its AtomicBEEF (or raw tx). */
const inputsOf = (tx: unknown): Set<string> | null => {
  if (!tx) return null;
  const bytes = Array.from(tx as ArrayLike<number>);
  for (const parse of [() => Transaction.fromAtomicBEEF(bytes), () => Transaction.fromBinary(bytes)])
    try {
      return new Set(
        parse().inputs.map((i) => `${i.sourceTXID ?? i.sourceTransaction?.id('hex')}.${i.sourceOutputIndex}`),
      );
    } catch {
      // try the next format
    }
  return null;
};

/**
 * Claim matured locks (all claimable ones, or only `outpoints`) in transactions of at most CLAIM_MAX_INPUTS inputs
 * (review 21 N1), and say exactly which were spent. Throws when nothing could be claimed.
 */
export async function claimLocks(
  ctx: OneSatContext,
  opts: { outpoints?: Iterable<string>; satsPerKb?: number } = {},
): Promise<ClaimResult> {
  if (!ctx.services) throw new Error('The wallet services are not ready.');
  const height = await ctx.services.chaintracks.currentHeight();
  // The scripts come from the transactions (the BEEF unlockBsv signs from): rows a wallet took in by internalizeAction
  // are listed without their locking script.
  const listed = await listLocks.execute(ctx, { limit: 10000, include: 'entire transactions' });
  const listedRows = 'outputs' in listed && listed.outputs ? listed.outputs : [];
  let beef: Beef | undefined;
  try {
    beef = 'BEEF' in listed && listed.BEEF?.length ? Beef.fromBinary(Array.from(listed.BEEF)) : undefined;
  } catch {
    beef = undefined;
  }
  const rows = listedRows.map((r) => {
    const [txid, vout] = r.outpoint.replace(/_(\d+)$/, '.$1').split('.');
    return { ...r, lockingScript: beef?.findTxid(txid)?.tx?.outputs[Number(vout)]?.lockingScript?.toHex() };
  });
  const address = await lockAddress(ctx);
  const want = opts.outpoints ? new Set([...opts.outpoints].map((o) => o.replace(/_(\d+)$/, '.$1'))) : null;
  const { picks } = claimableLocks(
    want ? rows.filter((r) => want.has(r.outpoint.replace(/_(\d+)$/, '.$1'))) : rows,
    height,
    { satsPerKb: opts.satsPerKb, lockAddress: address },
  );
  if (!picks.length) throw new Error('Nothing is ready to claim yet.');
  const result: ClaimResult = { txids: [], spent: new Set(), sats: 0 };
  for (let i = 0; i < picks.length; i += CLAIM_MAX_INPUTS) {
    const chunk = picks.slice(i, i + CLAIM_MAX_INPUTS);
    const res = await unlockBsv.execute(ctx, { ids: chunk.map((p) => p.id) });
    const txid = 'txid' in res ? res.txid : undefined;
    if (('error' in res && res.error) || !txid) {
      const raw = 'error' in res && res.error ? String(res.error) : '';
      const msg =
        raw === 'no-matured-locks'
          ? 'Nothing is ready to claim yet.'
          : raw || 'The wallet did not return a transaction id.';
      if (!result.txids.length) throw new Error(msg);
      result.error = msg;
      break;
    }
    result.txids.push(txid);
    const spent = inputsOf('tx' in res ? res.tx : undefined);
    for (const p of chunk)
      if (!spent || spent.has(p.outpoint)) {
        result.spent.add(p.outpoint);
        result.sats += p.satoshis;
      }
  }
  return result;
}

/** Claim every claimable matured lock (claimLocks); returns the last claim's txid. */
export async function claimMatured(ctx: OneSatContext, opts: { satsPerKb?: number } = {}): Promise<string> {
  const r = await claimLocks(ctx, opts);
  return r.txids[r.txids.length - 1];
}

/** Today's BSV/USD for a payout. Fresh only: no cached or guessed price is ever used to pay out. */
export async function freshRate(f: typeof fetch = fetch): Promise<number | null> {
  try {
    const r = await f(`${WOC_MAINNET_URL}/exchangerate`);
    if (!r.ok) return null;
    const rate = Number((await r.json()).rate);
    return Number.isFinite(rate) && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}
