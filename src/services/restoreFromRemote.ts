/**
 * Restore on a new device (incident 14 Oct 2026, $bug and dkg): the wallet's records live on the remote store
 * (wallet.1sat.app); the device's own IndexedDB starts empty.
 *
 * Before: background.preferLocalStorage flipped every remote-active wallet to local-active once, trusting the
 * toolbox's setActive to have copied the remote's records in, and persisted `localFirst` whatever came across.
 * After that nothing ever pulled from the remote again: it is a backup, and backups are only pushed TO. A pull that
 * came up short (timeout, a 1Sat error mid-way, a page the server didn't send) left an empty wallet for good.
 *
 * Now: the switch is verified. With the remote active we count what it holds, switch, count what the device holds,
 * pull once more if short, and switch BACK to the remote if the device still holds less. Nothing is ever deleted:
 * every step is a toolbox merge. The same routine repairs a device already stuck local-active and empty.
 */

import { retryRead, withTimeout } from './restoreProgress';
import { storageCallOf } from './syncErrorDetail';

/**
 * A failed copy, and where it failed (6 Dec 2026: "copy to this device failed: WERR_INTERNAL: An integer is required."
 * didn't say which side or which record). A backup call names itself: the backup refused this device's rows. Otherwise
 * the merge into this device failed; the inbound guard has already put the row it couldn't file into the message.
 */
export const copyFailure = (e: unknown): string => {
  const call = storageCallOf(e);
  return `${String(e)}${call ? ` (the backup's ${call.method}${call.page ? `, page ${call.page}` : ''})` : ''}`;
};

/**
 * Why the backup couldn't be made active (F-502, 29 Nov 2026: "backup unreachable: WERR_BAD_REQUEST: Result must be
 * unique." The backup answered: making it active first merges this device's records into it, and its lookup found two
 * rows where it expects one). A duplicate is the backup refusing, not the backup being away; anything else is unreachable.
 */
export const activateFailure = (e: unknown): string =>
  /must (exist and )?be unique/i.test(String(e))
    ? `the backup refused this device's records (it holds duplicate records for this account): ${String(e)}`
    : `backup unreachable: ${String(e)}`;

export type StoreSummary = {
  outputs: number;
  spendableSats: number;
  actions: number;
  /** The spendable default-basket coins by outpoint ("txid.vout"), when the listing gave them. */
  coins?: string[];
  /** The tokens, NFTs, names and locks by outpoint, when the listing gave them: looked for on the device one by one. */
  assets?: string[];
};
/** Where the wallet keeps what isn't plain BSV. */
const ASSET_BASKETS = ['1sat', 'bsv21', 'opns', 'lock'];

type ListOutputs = (args: { basket: string; limit: number; offset: number }) => Promise<{
  totalOutputs: number;
  outputs: { satoshis: number; spendable: boolean; outpoint?: string }[];
}>;
type ListActions = (args: { labels: string[]; limit: number }) => Promise<{ totalActions: number }>;

/** What the ACTIVE store holds: default-basket outputs, their spendable sats, and actions. */
export async function summarizeActive(
  wallet: {
    listOutputs: ListOutputs;
    listActions: ListActions;
  },
  /**
   * `callMs`: a deadline on each request (the backup's first read), each tried `tries` times (retryRead; default 1);
   * `pageSize`: outputs per page.
   */
  o: { callMs?: number; pageSize?: number; tries?: number; waitsMs?: readonly number[] } = {},
): Promise<StoreSummary> {
  const page_ = o.pageSize ?? 1000;
  const bound = <T>(call: () => Promise<T>, what: string) =>
    retryRead(() => (o.callMs ? withTimeout(call(), o.callMs, what) : call()), {
      tries: o.tries ?? 1,
      waitsMs: o.waitsMs,
    });
  let outputs = 0;
  let spendableSats = 0;
  const coins: string[] = [];
  for (let offset = 0; ; offset += page_) {
    const page = await bound(
      () => wallet.listOutputs({ basket: 'default', limit: page_, offset }),
      'the wallet listing',
    );
    outputs = page.totalOutputs;
    for (const o of page.outputs)
      if (o.spendable !== false) {
        spendableSats += o.satoshis;
        // Only a coin with a real txid can be looked for on the device. The backup can list one whose row lost its
        // txid ("null.2"): the device's own repair (nullTxidRepair) filled it in or set it aside, so it is on the
        // device under its real txid and can never match. Owner's iPhone, 13 Dec 2026: "1 of 162 coins not on this
        // device" on every try, for days, and every payment waited. Such a coin cannot be spent from the backup
        // either (createAction needs its txid), so leaving it out of the check holds back nothing spendable.
        if (typeof o.outpoint === 'string' && HAS_TXID.test(o.outpoint)) coins.push(normOutpoint(o.outpoint));
      }
    if (page.outputs.length < page_ || offset + page_ >= page.totalOutputs) break;
  }
  const assets: string[] = [];
  const listAssets = async (basket: string) => {
    for (let offset = 0; ; offset += page_) {
      const page = await bound(() => wallet.listOutputs({ basket, limit: page_, offset }), 'the wallet listing');
      for (const o of page.outputs)
        if (o.spendable !== false && typeof o.outpoint === 'string' && HAS_TXID.test(o.outpoint))
          assets.push(normOutpoint(o.outpoint));
      if (page.outputs.length < page_ || offset + page_ >= page.totalOutputs) break;
    }
  };
  // Side by side: the card's first number waits for this.
  const [{ totalActions }] = await Promise.all([
    bound(() => wallet.listActions({ labels: [], limit: 1 }), 'the wallet listing'),
    ...ASSET_BASKETS.map(listAssets),
  ]);
  return { outputs, spendableSats, actions: totalActions, coins, assets };
}

export const isEmpty = (s: StoreSummary) => s.outputs === 0 && s.actions === 0;

/** The device holds at least what the remote holds (it may hold more: its own unsynced work). */
export const covers = (local: StoreSummary, remote: StoreSummary) =>
  local.outputs >= remote.outputs && local.spendableSats >= remote.spendableSats && local.actions >= remote.actions;

/** "txid.vout" or "txid_vout" with a 64-hex txid. */
const HAS_TXID = /^[0-9a-f]{64}[._]\d+$/i;

const normOutpoint = (o: string) => (o.length > 64 && o[64] === '_' ? `${o.slice(0, 64)}.${o.slice(65)}` : o);

/**
 * Which of these outpoints ("txid.vout") the device's store holds, in any state. The inbound check (services/
 * inboundSync.ts) may leave a coin not spendable (spent here, waiting on the chain, quarantined): it is on the device,
 * so it is not "missing" (review 16 F5, 16b R1). Read from the store itself, so it holds across restarts.
 */
type DeviceStorage = {
  getAuth(): Promise<{ userId?: number }>;
  runAsStorageProvider<T>(fn: (sp: never) => Promise<T>): Promise<T>;
};
export const outpointsOnDevice =
  (storage: DeviceStorage) =>
  async (outpoints: string[]): Promise<Set<string>> => {
    const { userId } = await storage.getAuth();
    return storage.runAsStorageProvider(async (sp: never) => {
      const store = sp as { findOutputs(a: unknown): Promise<unknown[]> };
      const have = new Set<string>();
      for (const op of outpoints) {
        const [txid, vout] = normOutpoint(op).split('.');
        const found = await store.findOutputs({ partial: { userId, txid, vout: Number(vout) }, noScript: true });
        if (found.length) have.add(op);
      }
      return have;
    });
  };

/**
 * How many of the account's transactions the device's store holds, in ANY state (failed included). The backup's
 * count (listActions) leaves out only failed ones, so a payment this device failed (its own abandoned-payment sweep,
 * an abort, the chain check) while the backup still lists it ('unsigned', 'nosend', never pushed there) is on the
 * device, but the device's own listing doesn't count it. Owner's iPhone, 2 Dec 2026: every try ended "device still
 * holds less than the backup" for ever, and every payment waited.
 */
export const actionsOnDevice = (storage: DeviceStorage) => async (): Promise<number> => {
  const { userId } = await storage.getAuth();
  return storage.runAsStorageProvider(async (sp: never) =>
    (sp as { countTransactions(a: unknown): Promise<number> }).countTransactions({ partial: { userId } }),
  );
};

/** Thousands separators, for the reason a person reads. */
const n = (x: number) => x.toLocaleString('en-GB');

/**
 * Which count is short, in words (the notice shows it in brackets): "device still holds less than the backup: 3 of
 * 1,204 payments not on this device", "… 2 of 85 coins …", or the spendable total. Report dedupe strips digits.
 */
export function shortfall(
  local: StoreSummary,
  remote: StoreSummary,
  o: { actionsHeld?: number; missingCoins?: number; missingAssets?: number } = {},
): string {
  const parts: string[] = [];
  const held = Math.max(local.actions, o.actionsHeld ?? 0);
  if (held < remote.actions) parts.push(`${n(remote.actions - held)} of ${n(remote.actions)} payments`);
  if (o.missingCoins) parts.push(`${n(o.missingCoins)} of ${n(remote.coins?.length ?? 0)} coins`);
  if (o.missingAssets) parts.push(`${n(o.missingAssets)} of ${n(remote.assets?.length ?? 0)} tokens, NFTs and names`);
  if (parts.length) return `device still holds less than the backup: ${parts.join(' and ')} not on this device`;
  if (local.spendableSats < remote.spendableSats)
    return `device still holds less than the backup: ${n(local.spendableSats)} of ${n(remote.spendableSats)} sats`;
  if (local.outputs < remote.outputs)
    return `device still holds less than the backup: ${n(local.outputs)} of ${n(remote.outputs)} coins`;
  return 'device still holds less than the backup';
}

export type SwitchDeps = {
  remoteUrl: string;
  /**
   * The store being switched (the account's storage manager): one switch at a time per key (task 70 review, B1). A
   * call made while one runs joins it. Absent: keyed by remoteUrl.
   */
  key?: object;
  /** Name of the active store's endpoint, undefined when the device's own store is active. */
  activeRemoteUrl: () => string | undefined;
  setActiveStorage: (target: 'local' | string) => Promise<void>;
  summarize: () => Promise<StoreSummary>;
  /**
   * The backup's first read, with a page size and a deadline on each request (restoreProgress): its spendable total is
   * shown on the card at once (onPreview). Falls back to `summarize`.
   */
  summarizeBackup?: () => Promise<StoreSummary>;
  /** The backup's total, before the copy starts: display only (restoreProgress.ts), never spendable. */
  onPreview?: (remote: StoreSummary) => void;
  /** The copy is in and the coin checks are running. */
  onChecking?: () => void;
  /** Always last, whatever the outcome: the card goes back to the real balance. */
  onFinished?: () => void;
  /** One more merge of the remote into the (now local) active store. */
  pullRemote: () => Promise<void>;
  /** Which of these outpoints the device's store holds in any state (outpointsOnDevice). */
  deviceHolds?: (outpoints: string[]) => Promise<Set<string>>;
  /** How many of the account's transactions the device's store holds in any state (actionsOnDevice). */
  deviceActions?: () => Promise<number>;
  /**
   * Work through what the inbound check left for the chain to settle (inboundSync.admitPending), right after each copy
   * (review 16c, C6). `pendingActions`: transactions the backup counts that the device still holds as failed while the
   * chain is asked (C4); they count as present, as held coins do.
   */
  admit?: () => Promise<{ pendingActions?: number } | undefined | void>;
  /** After a verified switch: e.g. a device-sync pull. */
  onSwitched?: () => void;
  progress?: (message: string) => void;
  log?: (...args: unknown[]) => void;
};

export type SwitchResult =
  | {
      ok: true;
      remote: StoreSummary;
      local: StoreSummary;
      /** Coins the backup calls spendable that are on this device but can't be spent from it (yet): being checked. */
      held?: number;
    }
  | { ok: false; reason: string; remote?: StoreSummary; local?: StoreSummary; activeIsRemote: boolean };

/** The switch running for each store (SwitchDeps.key), so every caller joins it rather than start a second copy. */
const runningSwitches = new Map<unknown, { remoteUrl: string; run: Promise<SwitchResult> }>();

/**
 * A verified switch to this device is running (any store): its copy, its check, or putting the backup back. The device
 * store can be active in the middle of one and the backup made active again at its end, so a payment waits for it to
 * end and Retry never answers "Done" during one (RB, 12 Dec 2026: "Done. You can pay now.", then "still loading").
 */
export const verifiedSwitchRunning = (): boolean => runningSwitches.size > 0;

/**
 * Make the device's store active only once it holds everything the remote holds. On any failure the remote is
 * (made) active again, so the wallet keeps showing the remote's records.
 *
 * Never two at once for one store (task 70 review, B1: Recover-mined and Restore from backup started a second copy
 * beside the one a send or the open had started). A call while one runs for the same backup gets that run's result;
 * one for a different backup waits for it to finish, then runs.
 */
export function switchToLocalVerified(d: SwitchDeps): Promise<SwitchResult> {
  const key = d.key ?? d.remoteUrl;
  const cur = runningSwitches.get(key);
  if (cur && cur.remoteUrl === d.remoteUrl) {
    d.log?.('[restore] a switch to this device is already running: joining it');
    // The joiner's own onFinished (e.g. clearing the restore view) still runs when the shared run ends.
    return d.onFinished ? cur.run.finally(() => d.onFinished?.()) : cur.run;
  }
  const run = cur
    ? cur.run.then(
        () => switchOnce(d),
        () => switchOnce(d),
      )
    : switchOnce(d);
  const entry = { remoteUrl: d.remoteUrl, run };
  runningSwitches.set(key, entry);
  const clear = () => {
    if (runningSwitches.get(key) === entry) runningSwitches.delete(key);
  };
  run.then(clear, clear);
  return run;
}

/** One switch; onFinished always runs last, whatever the outcome. */
async function switchOnce(d: SwitchDeps): Promise<SwitchResult> {
  try {
    return await switchVerified(d);
  } finally {
    d.onFinished?.();
  }
}

async function switchVerified(d: SwitchDeps): Promise<SwitchResult> {
  const log = d.log ?? (() => undefined);
  const backToRemote = async (reason: string, remote?: StoreSummary, local?: StoreSummary): Promise<SwitchResult> => {
    log('[restore] staying on the backup store:', reason);
    try {
      if (d.activeRemoteUrl() !== d.remoteUrl) await d.setActiveStorage(d.remoteUrl);
    } catch (e) {
      log('[restore] could not make the backup active again:', e);
    }
    return { ok: false, reason, remote, local, activeIsRemote: d.activeRemoteUrl() === d.remoteUrl };
  };

  d.progress?.('Loading your wallet from backup…');
  // 1. The remote active: its counts are the target. A device already local-active flips (merge, never delete).
  try {
    if (d.activeRemoteUrl() !== d.remoteUrl) await d.setActiveStorage(d.remoteUrl);
  } catch (e) {
    // Remote unreachable: nothing changed on the device; leave things as they are.
    log('[restore] backup store unreachable:', e);
    return {
      ok: false,
      reason: activateFailure(e),
      activeIsRemote: d.activeRemoteUrl() === d.remoteUrl,
    };
  }
  let remote: StoreSummary;
  try {
    remote = await (d.summarizeBackup ?? d.summarize)();
  } catch (e) {
    return backToRemote(`could not read the backup: ${String(e)}`);
  }
  log('[restore] backup holds', remote);
  // Shown on the card before the copy starts (display only: nothing here spends or selects from it).
  try {
    d.onPreview?.(remote);
  } catch {
    /* a display problem never stops the restore */
  }

  // 2. Switch: the toolbox copies the remote into the device's store first.
  /**
   * Is the device's copy complete? The counts cover the backup's, or (when the counts fall short only because the
   * inbound check held coins back) every coin the backup holds as spendable is on the device in some state.
   */
  let heldActions = 0;
  const admit = async () => {
    const r = await d.admit?.().catch((e: unknown) => log('[restore] inbound admissions not worked through:', e));
    heldActions = (r && r.pendingActions) || 0;
  };
  /** Which count was short at the last check (the failure's reason). */
  let short = 'device still holds less than the backup';
  /** Coins the backup calls spendable that the device doesn't, at the last check. */
  let held = 0;
  const complete = async (found: StoreSummary): Promise<boolean> => {
    const local = { ...found, actions: found.actions + heldActions };
    // Matching totals don't say they are the same coins: each one the backup calls spendable is looked for by name.
    // Those the device lists itself are here; only the others need asking.
    const listed = new Set(found.coins ?? []);
    const unseen = (remote.coins ?? []).filter((c) => !listed.has(c));
    held = unseen.length;
    // Tokens, NFTs, names and locks carry almost no BSV, so no total above would show that one is missing.
    const own = new Set(found.assets ?? []);
    const assets = (remote.assets ?? []).filter((a) => !own.has(a));
    if (assets.length && d.deviceHolds) {
      const have = await d.deviceHolds(assets).catch(() => new Set<string>());
      const missingAssets = assets.filter((a) => !have.has(a)).length;
      if (missingAssets) {
        short = shortfall(local, remote, { missingAssets });
        return false;
      }
    }
    if (covers(local, remote) && (!unseen.length || !d.deviceHolds)) return true;
    // Payments: the device's own count in any state (2 Dec 2026). The merge never deletes, so a payment the backup
    // lists is on the device; the inbound check may hold it as failed, as it may hold a coin back. Its coins are what
    // money depends on, and they are checked one by one below.
    const actionsHeld = d.deviceActions ? await d.deviceActions().catch(() => 0) : 0;
    const actionsShort = Math.max(local.actions, actionsHeld) < remote.actions;
    if (!remote.coins || !d.deviceHolds || actionsShort) {
      short = shortfall(local, remote, { actionsHeld });
      return false;
    }
    const have = await d.deviceHolds(unseen).catch(() => new Set<string>());
    const missing = unseen.filter((c) => !have.has(c));
    if (missing.length) {
      short = shortfall(local, remote, { actionsHeld, missingCoins: missing.length });
      return false;
    }
    log('[restore] every backup payment and coin is on the device; some are held back by the inbound check', {
      listed: local.actions,
      held: actionsHeld,
      backup: remote.actions,
    });
    return true;
  };
  d.progress?.('Loading your wallet from backup… copying to this device');
  try {
    await d.setActiveStorage('local');
  } catch (e) {
    return backToRemote(`copy to this device failed: ${copyFailure(e)}`, remote);
  }

  // 3. Verify; one more pull if short.
  d.onChecking?.();
  await admit();
  let local = await d.summarize().catch(() => undefined);
  if (!local || !(await complete(local))) {
    log('[restore] device short after switch', local, 'pulling again');
    try {
      await d.pullRemote();
      await admit();
      local = await d.summarize();
    } catch (e) {
      return backToRemote(`second pull failed: ${copyFailure(e)}`, remote, local);
    }
  }
  if (!(await complete(local))) return backToRemote(short, remote, local);
  log('[restore] device verified', local);
  d.onSwitched?.();
  return { ok: true, remote, local, ...(held ? { held } : {}) };
}

/**
 * A switch the user asks for by hand, checked: the store switched to must list everything the one it replaces listed,
 * or the old one is made active again and the reason thrown. (A switch to this device goes through
 * switchToLocalVerified instead: there the inbound check may hold coins back.)
 */
export async function switchChecked(d: {
  target: string;
  previous: 'local' | string;
  setActiveStorage: (target: 'local' | string) => Promise<void>;
  summarize: () => Promise<StoreSummary>;
}): Promise<void> {
  const before = await d.summarize();
  await d.setActiveStorage(d.target);
  let reason: string;
  try {
    const after = await d.summarize();
    const there = new Set(after.coins ?? []);
    const missing = (before.coins ?? []).filter((c) => !there.has(c)).length;
    const assets = new Set(after.assets ?? []);
    const gone = (before.assets ?? []).filter((a) => !assets.has(a)).length;
    if (covers(after, before) && !missing && !gone) return;
    reason = missing
      ? `${n(missing)} of ${n(before.coins?.length ?? 0)} coins missing`
      : gone
        ? `${n(gone)} of ${n(before.assets?.length ?? 0)} tokens, NFTs and names missing`
        : 'some records missing';
  } catch (e) {
    reason = `it couldn't be read: ${String(e)}`;
  }
  await d.setActiveStorage(d.previous);
  throw new Error(
    `That storage doesn't have your whole wallet yet (${reason}), so nothing was changed. Try again later.`,
  );
}
