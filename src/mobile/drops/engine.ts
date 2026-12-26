/**
 * One drops check (contract §7): retry unconfirmed paid reports, fetch pending vouchers, check each one, re-resolve
 * each picker's signed address, group by drop, pay the batches a standing grant covers, and hand the rest to the UI
 * as approval sheets. Everything outside is passed in, so tests drive it offline.
 *
 * TEST mode (`live: false`, contract §8): the list request is still signed (it only proves the identity key to the
 * game, as a sign-in does), but nothing is paid, no grant is used or saved, and nothing is reported paid.
 */
import type { WalletInterface } from '@bsv/sdk';
import { fetchPending, recheckPickerAddress, reportPaid, reportWithRetry, type Fetch, type Recheck } from './api';
import { payBatch, type PayDeps, type PayResult } from './pay';
import {
  block,
  heldVoucherIds,
  liveGrant,
  loadDrops,
  makeGrant,
  pruneGrants,
  recordPaid,
  saveDrops,
  setGrant,
  claimBatch,
  donePaying,
  giveBackGrant,
  startPaying,
  stillPayable,
  updateDrops,
  type DropGrant,
  type DropsState,
  type Uncertain,
} from './store';
import {
  groupBatches,
  handleAlias,
  REFUSE,
  SCAMCITY_HOSTS,
  voucherProblem,
  type Batch,
  type Refusal,
  type Voucher,
} from './voucher';
import { formatUnits } from '../holderDrop/holderDrop';

export type SheetRequest = { batch: Batch; offerGrant: boolean };
export type RunResult = {
  sheets: SheetRequest[];
  notices: string[];
  refused: Refusal[];
  /** Set when the check itself failed (network, the game's answer). */
  error?: string;
};

export type EngineDeps = {
  /** identityAddress: the per-account storage key. */
  account: string;
  idKey: string;
  wallet: Pick<WalletInterface, 'createSignature'>;
  fetch: Fetch;
  /** null in TEST mode: nothing can be paid. */
  pay: PayDeps | null;
  live: boolean;
  now?: () => number;
  /** Pickers' address lookup (contract §2a); defaults to the paymail host. */
  recheck?: (alias: string, pickerKey: string, pickerAddress: string) => Promise<Recheck>;
  /** Pause between report retries (tests pass a no-op). */
  pause?: (ms: number) => Promise<void>;
  /** Tests only: the game key vouchers are checked against. The app always uses the pinned SCAMCITY_DROPS_PUBKEY. */
  gamePubkey?: string;
};

/** Hosts in a permission list or connection log that are Scam City. */
export const isScamCityHost = (originator: string) => {
  const h = originator
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/:].*$/, '');
  return SCAMCITY_HOSTS.includes(h);
};

/** Contract §7: check only for an account with a $handle that has connected Scam City at least once. */
export const eligible = (handle: string, hosts: readonly string[]) => !!handle && hosts.some(isScamCityHost);

/** "N × 0.5 SYM" for a count of pickups. */
export const pickupsLine = (n: number, perPickupRaw: string, dec: number, sym: string) =>
  `${n} × ${formatUnits(BigInt(perPickupRaw), dec)} ${sym}`.trim();

/** The approval sheet's title (contract: "Pay N pickups from your drop '<name>': N × <amount> <SYM>"). */
export const sheetTitle = (n: number, name: string, perPickupRaw: string, dec: number, sym: string) =>
  `Pay ${n} pickup${n === 1 ? '' : 's'} from your drop '${name}': ${pickupsLine(n, perPickupRaw, dec, sym)}`;

/** The allowance tick (contract §6). */
export const grantLabel = (cap: number) => `Pay pickups from this drop without asking, up to ${cap}`;

export const paidNotice = (b: Batch) =>
  `Paid ${b.vouchers.length} pickup${b.vouchers.length === 1 ? '' : 's'} from your drop '${b.drop.name}': ${pickupsLine(
    b.vouchers.length,
    b.drop.perPickupRaw,
    b.drop.dec,
    b.drop.sym,
  )}.`;

/** Retry every paid report the game hasn't recorded (contract §5). Reports added meanwhile are left alone. */
const retryReports = async (deps: EngineDeps, s: DropsState, now: number): Promise<DropsState> => {
  const recorded = new Map<string, boolean>();
  for (const r of s.reports) {
    const { ok } = await reportWithRetry(
      () => reportPaid(deps.fetch, deps.wallet, deps.idKey, r.txid, r.voucherIds, (deps.now ?? Date.now)()),
      deps.pause,
    );
    recorded.set(r.txid, ok);
  }
  return updateDrops(deps.account, (x) => ({
    ...x,
    reports: x.reports
      .filter((r) => !recorded.get(r.txid))
      .map((r) => (recorded.has(r.txid) ? { ...r, tries: r.tries + 1, lastTry: now } : r)),
  }));
};

/** Record a held batch's pay result (`now`: when it was held); returns the new state and what to tell the user. */
export const applyPayResult = (
  state: DropsState,
  b: Batch,
  res: PayResult,
  now: number,
  /** The standing grant this batch was held on (store.ts holdGrant), if one paid it. */
  grant?: DropGrant | null,
): { state: DropsState; notice: string } => {
  const s = donePaying(state, b, now);
  const ids = b.vouchers.map((v) => v.voucherId);
  if (res.kind === 'paid') {
    const paid = recordPaid(s, res.txid, ids);
    return { state: paid, notice: paidNotice(b) };
  }
  if (res.kind === 'refused')
    return {
      state: grant ? giveBackGrant(s, grant, ids.length, res.proof) : s,
      notice: `Drop '${b.drop.name}': ${res.message}`,
    };
  const u: Uncertain = { at: now, dropId: b.drop.dropId, name: b.drop.name, voucherIds: ids, error: res.message };
  return {
    state: { ...s, uncertain: [...s.uncertain, u] },
    notice: `Drop '${b.drop.name}': ${res.message} It may have been sent; check History before paying these pickups again (Pots › Drops).`,
  };
};

/** Report a batch just paid; leaves it queued for the next run when the game doesn't confirm. */
export const reportNow = async (deps: EngineDeps, s: DropsState, txid: string): Promise<DropsState> => {
  const r = s.reports.find((x) => x.txid === txid);
  if (!r || !deps.live) return s;
  const { ok } = await reportWithRetry(
    () => reportPaid(deps.fetch, deps.wallet, deps.idKey, txid, r.voucherIds, (deps.now ?? Date.now)()),
    deps.pause,
  );
  return updateDrops(deps.account, (x) => ({
    ...x,
    reports: ok
      ? x.reports.filter((y) => y.txid !== txid)
      : x.reports.map((y) => (y.txid === txid ? { ...y, tries: y.tries + 1, lastTry: Date.now() } : y)),
  }));
};

/** Contract §2a for every voucher that passed §2; returns those still payable. */
const recheckAll = async (deps: EngineDeps, vouchers: Voucher[], refused: Refusal[]) => {
  const recheck = deps.recheck ?? ((alias, key, addr) => recheckPickerAddress(deps.fetch, alias, key, addr));
  const seen = new Map<string, Promise<Recheck>>();
  const out: Voucher[] = [];
  for (const v of vouchers) {
    const alias = handleAlias(v.pickerHandle);
    if (!alias) {
      refused.push({ voucherId: v.voucherId, reason: REFUSE.ordUnproven });
      continue;
    }
    const k = `${alias}|${v.pickerKey}|${v.pickerAddress}`;
    if (!seen.has(k)) seen.set(k, recheck(alias, v.pickerKey, v.pickerAddress));
    const r = await seen.get(k)!;
    if (r === 'ok') out.push(v);
    else if (r === 'changed') refused.push({ voucherId: v.voucherId, reason: REFUSE.ordMismatch });
    else if (r === 'unproven') refused.push({ voucherId: v.voucherId, reason: REFUSE.ordUnproven });
    // 'unreachable': left pending, tried again on the next check.
  }
  return out;
};

export const runDrops = async (deps: EngineDeps): Promise<RunResult> => {
  const now = (deps.now ?? Date.now)();
  let s = pruneGrants(loadDrops(deps.account), now);
  const result: RunResult = { sheets: [], notices: [], refused: [] };
  saveDrops(deps.account, s);
  const seen = s;
  if (deps.live) s = await retryReports(deps, s, now);

  let list;
  try {
    list = await fetchPending(deps.fetch, deps.wallet, deps.idKey, now);
  } catch (e) {
    return { ...result, error: e instanceof Error ? e.message : String(e) };
  }
  const held = heldVoucherIds(s);
  const blocked = new Set(s.blocked);
  const checked: Voucher[] = [];
  for (const v of list.vouchers) {
    if (held.has(v.voucherId) || blocked.has(v.pickerKey)) continue;
    const problem = voucherProblem(v, deps.idKey, now, deps.gamePubkey);
    if (problem) result.refused.push({ voucherId: v.voucherId, reason: problem });
    else checked.push(v);
  }
  const rechecked = await recheckAll(deps, checked, result.refused);
  const { batches, refused } = groupBatches(list.drops, rechecked);
  result.refused.push(...refused);

  for (const b of batches) {
    const at = (deps.now ?? Date.now)();
    let claim: ReturnType<typeof claimBatch> | undefined;
    const pay = deps.live ? deps.pay : null;
    // One step on what is stored now: the grant may have been stopped, or a picker blocked, since the run began. Every
    // change after a wait is made to the stored state too.
    const stored = updateDrops(deps.account, (x) => {
      claim = claimBatch(x, b, pay ? liveGrant(seen, b.drop.dropId, now) : null, at);
      return claim.state;
    });
    const { batch, grant } = claim!;
    if (!batch) continue;
    // A hold that could not be stored (storage full or blocked) holds nothing: ask instead.
    const isHeld = () => heldVoucherIds(loadDrops(deps.account)).has(batch.vouchers[0].voucherId);
    if (pay && grant && isHeld()) {
      const res = await payBatch(pay, batch);
      let notice = '';
      s = updateDrops(deps.account, (x) => {
        const applied = applyPayResult(x, batch, res, at, grant);
        notice = applied.notice;
        return applied.state;
      });
      result.notices.push(notice);
      if (res.kind === 'paid') await reportNow(deps, s, res.txid);
      continue;
    }
    result.sheets.push({ batch, offerGrant: !liveGrant(stored, b.drop.dropId, at) });
  }
  return result;
};

const running = new Set<string>();
const inProcess = async <T>(account: string, fn: () => Promise<T>): Promise<T | null> => {
  if (running.has(account)) return null;
  running.add(account);
  try {
    return await fn();
  } finally {
    running.delete(account);
  }
};

/** One drops run or payment at a time per account, across the popup, side panel and tabs where the browser allows. */
export const withDropsLock = async <T>(account: string, fn: () => Promise<T>): Promise<T | null> => {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks?.request) return inProcess(account, fn);
  return locks.request(`bwx-drops-${account}`, { ifAvailable: true }, async (lock) =>
    lock ? inProcess(account, fn) : null,
  );
};

export const TEST_NOTICE = 'TEST mode: nothing was signed, sent or reported.';
export const BUSY_NOTICE = 'Another drops payment is running. Try again in a moment.';

/**
 * The approval sheet's "Pay": pays the pickups not blocked on the sheet, saves the grant when ticked (and the payment
 * went out), and reports the payment. TEST mode pays nothing and saves nothing.
 */
export const payFromSheet = async (
  deps: EngineDeps,
  batch: Batch,
  opts: { grant: boolean; blocked: readonly string[] },
): Promise<{ notice: string; paid: boolean }> => {
  const pay = deps.pay;
  if (!deps.live || !pay) return { notice: TEST_NOTICE, paid: false };
  const r = await withDropsLock(deps.account, async () => {
    const now = (deps.now ?? Date.now)();
    let b: Batch | null = null;
    let s = updateDrops(deps.account, (x) => {
      const y = opts.blocked.reduce(block, x);
      b = stillPayable(y, batch);
      return b ? startPaying(y, b, now) : y;
    });
    const held = b as Batch | null;
    if (!held) return { notice: 'Nothing left to pay in this drop.', paid: false };
    const res = await payBatch(pay, held);
    let notice = '';
    s = updateDrops(deps.account, (x) => {
      const applied = applyPayResult(x, held, res, now);
      notice = applied.notice;
      const g = res.kind === 'paid' && opts.grant ? makeGrant(batch.drop, held.vouchers.length, now) : null;
      return g ? setGrant(applied.state, g) : applied.state;
    });
    if (res.kind === 'paid') await reportNow(deps, s, res.txid);
    return { notice, paid: res.kind === 'paid' };
  });
  return r ?? { notice: BUSY_NOTICE, paid: false };
};

/** Block the sheet's ticked pickers without paying (the sheet's "Not now" keeps the rest pending). */
export const blockPickers = (account: string, keys: readonly string[]) =>
  keys.length ? updateDrops(account, (s) => keys.reduce(block, s)) : loadDrops(account);
