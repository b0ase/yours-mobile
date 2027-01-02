/**
 * Account syncing (docs/ACCOUNT-SYNC.md): the accounts the user keeps on all their devices, sealed with their main
 * account's key. Read the saved copy, add what is new here, merge names and labels, send back what is new from here.
 *
 * Nothing here can remove an account, change the keys of one already on the device, or switch accounts. Every failure
 * leaves the accounts as they were and is kept as `problem` for the status line.
 */
import { PrivateKey } from '@bsv/sdk';
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { AccountExistsError } from '../../services/accountErrors';
import type { Account } from '../../services/types/chromeStorage.types';
import {
  addSyncedAgentAccount,
  getAgentAccount as localAgent,
  getAgentLog,
  isAgentAccount,
  setAgentDailyCap,
  setAgentLabels,
  setAgentStopped,
  unmarkAgentAccount,
} from '../agents/agentAccounts';
import { forgetAccountAuthority } from '../agents/forgetAccount';
import { forgetProofs } from '../bidx/proofLog';
import { addSyncedPot, renamePot } from '../pots/pots';
import { addSyncedAccount, localMeta, openKeys, openStorage, type Open } from './accounts';
import { cleanMeta, emptyBundle, packKeys, type Bundle, type Meta } from './bundle';
import { deleteCopy, getCopy, putCopy, type SyncFetch } from './client';
import { ACCOUNT_SYNC_ENABLED, ACCOUNT_SYNC_ORIGIN } from './flag';
import { freeName, lowerCap, mergeMeta } from './merge';
import { SyncError, type SyncProblem } from './protocol';
import { openBundle, sealBundle } from './seal';
import { forgetSiteGrants } from '../../services/accountPermissionStore';
import { endCallsHere } from '../../services/callSessionAction';
import { mustBeAccepted, type Accepted } from '../forgot/removalConsent';
import { noteAccountRemoved, stateOf, updateState, type AccountSyncState } from './state';

export type SyncDeps = {
  store: ChromeStorageService;
  fetch?: SyncFetch;
  now?: () => number;
  enabled?: boolean;
  origin?: string;
};

export const accountSyncAvailable = (): boolean => ACCOUNT_SYNC_ENABLED && !!ACCOUNT_SYNC_ORIGIN;

const full = (d: SyncDeps) => ({
  store: d.store,
  fetch: d.fetch ?? ((u: string, i: RequestInit) => fetch(u, i)),
  now: d.now ?? Date.now,
  enabled: d.enabled ?? accountSyncAvailable(),
  origin: d.origin ?? ACCOUNT_SYNC_ORIGIN,
});
type Deps = ReturnType<typeof full>;

/** Between automatic syncs. A new account waiting to be sent doesn't wait for it. */
export const AUTO_EVERY_MS = 5 * 60_000;
const MAX_TRIES = 4;

// ── One at a time ──────────────────────────────────────────────────────────────────────────────────────────

const LOCK = 'bwx-account-sync';
let tail: Promise<unknown> = Promise.resolve();
let waiting = 0;

/** One sync at a time in this window and, where the browser has locks, in every window of the wallet. */
const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  const task = () => (typeof locks?.request === 'function' ? (locks.request(LOCK, run) as Promise<T>) : run());
  waiting++;
  const result = tail.then(task, task).finally(() => waiting--);
  tail = result.catch(() => undefined);
  return result;
};

// ── The main account ───────────────────────────────────────────────────────────────────────────────────────

const mainKeyOf = async (o: Open, address: string): Promise<PrivateKey> => {
  if (!o.accounts[address]) throw new SyncError('main-missing');
  const { identityWif } = await openKeys(o, address);
  if (!identityWif) throw new SyncError('main-missing');
  const key = PrivateKey.fromWif(identityWif);
  if (key.toPublicKey().toAddress() !== address) throw new SyncError('storage');
  return key;
};

/** Agent accounts and pots can't be the main account: an agent account's keys are made to be exported to agents. */
export const canBeMain = (id: string): boolean => !isAgentAccount(id);

/**
 * Whether an account on this device goes into the copy: ones made here with fresh words, agent accounts and pots
 * (only Add account makes those), and any other the user chose. An account restored or imported here may belong to
 * someone else, so it is never sent until the user says so. Nor is an agent account or pot that came from another main
 * account's copy: on a shared device that main account may be another person's. One the user left out stays out.
 */
export const isIncluded = (s: AccountSyncState, id: string): boolean =>
  !s.leftOut?.[id] &&
  (!!s.made[id] ||
    !!s.chosen[id] ||
    !!s.known[id] ||
    (isAgentAccount(id) && (!s.arrived?.[id] || s.arrived[id] === s.main?.address)));

/** Which main account each synced account that wasn't made here belongs with. Before 5.2.79 only `chosen` said so. */
const arrivedWith = (s: AccountSyncState): Record<string, string> => ({
  ...(s.main &&
    Object.fromEntries(
      Object.keys({ ...s.chosen, ...s.known })
        .filter((id) => !s.made[id])
        .map((id) => [id, s.main!.address]),
    )),
  ...s.arrived,
});

/** What this device remembers once `mainId` is the main account. A different one starts afresh: everything that isn't
 *  the device's own is asked about again, and a copy left under the last one is remembered so it can still be deleted. */
export const withMain = (s: AccountSyncState, mainId: string): AccountSyncState => {
  const left = (s.left ?? []).filter((id) => id !== mainId);
  const was = s.main?.address;
  if (!was || was === mainId) return { ...s, left };
  return {
    ...s,
    main: { address: mainId, key: '' },
    known: {},
    chosen: {},
    // Made here while the last one was the main account: theirs, so asked about again, never sent on its own.
    made: {},
    // Accounts removed here stay away, unless this is a different main account (another set of accounts).
    removed: {},
    takeOut: {},
    outSeen: {},
    arrived: { ...Object.fromEntries(Object.keys(s.made).map((id) => [id, was])), ...arrivedWith(s) },
    left: s.on || s.copyKept ? [...left.filter((id) => id !== was), was] : left,
  };
};

// ── One sync ───────────────────────────────────────────────────────────────────────────────────────────────

const applyLocal = async (store: ChromeStorageService, id: string, was: Meta, next: Meta, now: number) => {
  const change: Partial<Account> = {};
  if (next.name !== was.name) change.name = next.name;
  if (next.icon && next.icon !== was.icon) change.icon = next.icon;
  if (Object.keys(change).length)
    await store.updateNested('accounts', { [id]: change as Account }).catch(() => {
      throw new SyncError('busy');
    });
  if (!next.agent) {
    if (was.agent) unmarkAgentAccount(id);
    return;
  }
  if (!was.agent) addSyncedAgentAccount({ identityAddress: id, ...agentRecord(next.agent) }, now);
  else {
    if (JSON.stringify(next.agent.labels) !== JSON.stringify(was.agent.labels)) setAgentLabels(id, next.agent.labels);
    if (next.agent.dailyCapUsd !== was.agent.dailyCapUsd) setAgentDailyCap(id, next.agent.dailyCapUsd);
    if (next.agent.stopped && !was.agent.stopped) setAgentStopped(id, true, now);
  }
  if (next.pot) {
    if (!was.pot) addSyncedPot({ identityAddress: id, ...next.pot });
    else if (next.pot.name !== was.pot.name) renamePot(id, next.pot.name);
  }
};

const agentRecord = ({ kind, ...a }: NonNullable<Meta['agent']>) => ({
  ...a,
  ...(kind === 'pot' ? { kind: 'pot' as const } : {}),
});

const omit = <T>(r: Record<string, T>, id: string): Record<string, T> => {
  const { [id]: _gone, ...rest } = r;
  return rest;
};

const without = (r: Record<string, true> | undefined, ids: string[]): Record<string, true> =>
  ids.reduce((left, id) => omit(left, id), r ?? {});

/**
 * Forget what this device noted about accounts that are gone, so a lost one arrives again from the copy like any other
 * (a phone can lose its accounts). One the user removed is in `removed` (state.ts noteAccountRemoved) and stays away,
 * until they bring it back or add it themselves.
 */
const noteMissing = (s: AccountSyncState, accounts: Record<string, Account>) => {
  let out = s;
  for (const id of Object.keys(s.known)) {
    if (accounts[id]) continue;
    out = {
      ...out,
      known: omit(out.known, id),
      base: omit(out.base, id),
      pausedHere: omit(out.pausedHere, id),
    };
  }
  for (const id of Object.keys(out.removed)) if (accounts[id]) out = { ...out, removed: omit(out.removed, id) };
  return out;
};

/**
 * Accounts taken out of the copy. Here: left out of the next save, and named in it. On another device: left out there
 * too, so it isn't sent back. Including one again, on either, puts it back for all.
 */
const applyTakenOut = (s: AccountSyncState, read: Bundle): { state: AccountSyncState; remote: Bundle } => {
  // One that isn't in the copy has nothing to be taken out of.
  const asked: Record<string, true> = {};
  for (const id of Object.keys(s.takeOut ?? {})) if (read.accounts[id]) asked[id] = true;
  const seen = s.outSeen ?? {};
  const accounts = Object.fromEntries(Object.entries(read.accounts).filter(([id]) => !asked[id]));
  const out: Record<string, true> = { ...asked };
  let { leftOut = {}, known, base, pausedHere } = s;
  for (const id of Object.keys(read.out ?? {})) {
    if (seen[id] && !leftOut[id] && !asked[id]) continue; // included again here since
    out[id] = true;
  }
  for (const id of Object.keys(out)) {
    leftOut = { ...leftOut, [id]: true };
    [known, base, pausedHere] = [omit(known, id), omit(base, id), omit(pausedHere, id)];
  }
  // Included again on another device.
  for (const id of Object.keys(seen)) if (!out[id] && accounts[id]) leftOut = omit(leftOut, id);
  return {
    state: { ...s, leftOut, known, base, pausedHere, outSeen: out },
    remote: { v: 1, accounts, ...(Object.keys(out).length ? { out } : {}) },
  };
};

const reconcile = async (d: Deps, o: Open, start: AccountSyncState, mainId: string, read: Bundle) => {
  const now = d.now();
  const taken = applyTakenOut(start, read);
  const { remote } = taken;
  let s = noteMissing(taken.state, o.accounts);
  const next: Bundle = { ...remote, accounts: { ...remote.accounts } };
  const skipped: string[] = [];
  let added = 0;
  const seen = (id: string, meta: Meta, pausedHere: boolean) => {
    s = {
      ...s,
      known: { ...s.known, [id]: true },
      base: { ...s.base, [id]: meta },
      pausedHere: pausedHere ? { ...s.pausedHere, [id]: true } : omit(s.pausedHere, id),
    };
  };

  // 1. Accounts on both: names, labels, cap, Stop. Their keys are never looked at.
  for (const [id, e] of Object.entries(remote.accounts)) {
    if (id === mainId || !o.accounts[id]) continue;
    const local = localMeta(id, o.accounts[id]);
    let base: Meta | undefined = s.base[id];
    // This device lost its agent records (a phone can clear them): that isn't the user making it a normal account.
    // It comes back from the copy, stopped.
    if (base?.agent && !local.agent && !getAgentLog(id).length) base = { ...base, agent: null };
    const m = mergeMeta(base, local, e.meta, !!s.pausedHere[id]);
    // Not made here and an agent account in this copy: it stays tied to this main account (isIncluded). Written down
    // before the agent record is, so being cut off in between never leaves an agent account without it.
    if (e.meta.agent && !s.made[id] && !s.arrived?.[id]) {
      s = { ...s, arrived: { ...s.arrived, [id]: mainId } };
      await updateState(d.store, (cur) => ({ ...cur, arrived: { ...cur.arrived, [id]: mainId } }));
    }
    await applyLocal(d.store, id, local, m.local, now);
    next.accounts[id] = { ...e, meta: cleanMeta(m.remote) };
    seen(id, e.meta, m.pausedHere);
  }

  // 2. Accounts from the user's other devices.
  const arrivals = Object.entries(remote.accounts)
    .filter(([id]) => id !== mainId && !o.accounts[id] && !s.removed[id])
    .sort(([, a], [, b]) => a.order - b.order);
  const names = Object.values((await openStorage(d.store)).accounts).map((a) => a.name ?? '');
  for (const [id, e] of arrivals) {
    const name = freeName(e.meta.name, names);
    // An account this device lost can have left its agent record behind, running and with an old cap. Before its keys
    // are back: stopped, and the lower cap of the two.
    const stale = localAgent(id);
    if (stale) {
      setAgentStopped(id, true, now);
      if (e.meta.agent) {
        setAgentLabels(id, e.meta.agent.labels);
        // Only when it changes: setting it also forgets that a pot is still waiting for a price to size its cap.
        const cap = lowerCap(stale.dailyCapUsd, e.meta.agent.dailyCapUsd);
        if (cap !== stale.dailyCapUsd) setAgentDailyCap(id, cap);
      }
    }
    try {
      await addSyncedAccount(d.store, mainId, id, e, name, e.meta.icon);
    } catch (err) {
      if (err instanceof AccountExistsError) continue; // added meanwhile: merged on the next sync
      if (err instanceof SyncError) {
        // Stop here, keeping the note of those already added.
        await saveProgress(d, s, skipped);
        throw err;
      }
      skipped.push(id); // its keys don't give this account: left in the copy, never added
      continue;
    }
    names.push(name);
    added++;
    // The keys are in first: until this runs the account is an ordinary one, which no agent may spend from.
    const { agent, pot } = e.meta;
    if (agent) addSyncedAgentAccount({ identityAddress: id, ...agentRecord(agent) }, now);
    else if (stale) unmarkAgentAccount(id); // made a normal account on another device meanwhile
    if (pot) addSyncedPot({ identityAddress: id, ...pot });
    next.accounts[id] = { ...e, meta: { ...e.meta, name } };
    seen(id, e.meta, !!agent && !agent.stopped);
    // It came from the user's own copy, so it needs no second yes if syncing is turned off and on again.
    s = { ...s, chosen: { ...s.chosen, [id]: true }, arrived: { ...s.arrived, [id]: mainId } };
  }

  // 3. Accounts from here that the copy doesn't have.
  let order = Math.max(0, ...Object.values(remote.accounts).map((e) => e.order));
  for (const [id, account] of Object.entries(o.accounts)) {
    if (id === mainId || remote.accounts[id] || !isIncluded(s, id)) continue;
    const keys = packKeys(id, await openKeys(o, id));
    if (!keys) {
      skipped.push(id);
      continue;
    }
    next.accounts[id] = { ...keys, order: ++order, meta: cleanMeta(localMeta(id, account)) };
    s = { ...s, known: { ...s.known, [id]: true } };
  }
  // One included again goes in under its own name, not as taken out.
  if (next.out) {
    next.out = Object.fromEntries(Object.entries(next.out).filter(([id]) => !next.accounts[id]));
    if (!Object.keys(next.out).length) delete next.out;
  }
  return { state: s, next, skipped, added };
};

/** Write what a sync worked out, keeping anything the screens changed meanwhile (made, chosen). */
const saveProgress = (d: Deps, s: AccountSyncState, skipped: string[], extra: Partial<AccountSyncState> = {}) =>
  updateState(d.store, (cur) => ({
    ...s,
    made: { ...cur.made, ...s.made },
    chosen: { ...cur.chosen, ...s.chosen },
    lastTriedAt: d.now(),
    skipped,
    ...extra,
  }));

export type SyncOutcome = { on: boolean; added: number };

/** `turningOn`: the user just asked for a copy, so one deleted earlier is no reason to stop. */
const syncOnce = async (d: Deps, turningOn: boolean): Promise<SyncOutcome> => {
  let added = 0;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    // Read again on every try: storage, the state and the lock may all have changed.
    const o = await openStorage(d.store);
    const state = stateOf(o.storage.accountSync);
    if (!state.on || !state.main) return { on: false, added };
    const mainId = state.main.address;
    const main = await mainKeyOf(o, mainId);

    const copy = await getCopy(d.fetch, main, d.origin, d.now());
    if (copy.deleted && (state.version !== null || !turningOn)) {
      // Deleted from another device: stop here too, or this one would put it straight back. Also when its first sync
      // never got through: nobody can say then that turning it on came after the delete.
      await updateState(d.store, (s) => ({ ...turnedOff(s), offBecause: 'deleted' }));
      return { on: false, added };
    }
    if (state.version !== null && copy.version < state.version) throw new SyncError('older');
    if (copy.version > 0 && !copy.bundle && !copy.deleted) throw new SyncError('server');
    const remote = copy.bundle ? await openBundle(copy.bundle, main, copy.version) : emptyBundle();

    const r = await reconcile(d, o, state, mainId, remote);
    added += r.added;
    const saved = { problem: null, lastSyncedAt: d.now() };
    if (copy.bundle && JSON.stringify(r.next) === JSON.stringify(remote)) {
      await saveProgress(d, r.state, r.skipped, { version: copy.version, takeOut: {}, ...saved });
      return { on: true, added };
    }
    await saveProgress(d, r.state, r.skipped, copy.bundle ? { version: copy.version } : {});

    const sealed = await sealBundle(r.next, main, copy.version + 1);
    // USB security, a lock or Turn off may have come in since: nothing is sent after any of them.
    const last = await openStorage(d.store);
    if (!stateOf(last.storage.accountSync).on) return { on: false, added };
    if (await putCopy(d.fetch, main, d.origin, copy.version, sealed, d.now())) {
      const base = Object.fromEntries(
        Object.entries(r.next.accounts)
          .filter(([id]) => r.state.known[id])
          .map(([id, e]) => [id, e.meta]),
      );
      await updateState(d.store, (s) => ({ ...s, base, version: copy.version + 1, takeOut: {}, ...saved }));
      return { on: true, added };
    }
    // Another device saved first: read its copy, merge, try again.
  }
  throw new SyncError('busy');
};

const codeOf = (e: unknown): SyncProblem => (e instanceof SyncError ? e.code : 'storage');

/** Ends the wait of the sync under way (this window's) for the server: it stops as if offline, and runs again later. */
let cutShort: (() => void) | undefined;

const run = async (deps: Deps, turningOn = false): Promise<SyncOutcome> => {
  const cut = new Promise<never>((_, reject) => {
    cutShort = () => reject(new SyncError('offline'));
  });
  cut.catch(() => undefined);
  const d: Deps = { ...deps, fetch: (url, init) => Promise.race([deps.fetch(url, init), cut]) };
  try {
    return await syncOnce(d, turningOn);
  } catch (e) {
    const problem = codeOf(e);
    // The status line only: accounts are untouched. Never log the error itself (it could one day carry a key).
    await updateState(d.store, (s) => ({ ...s, problem, lastTriedAt: d.now() })).catch(() => undefined);
    throw new SyncError(problem);
  }
};

/** Sync now (a tap). Rejects with a SyncError. Does nothing, and asks no server, while the feature is off. */
export const syncNow = async (deps: SyncDeps): Promise<SyncOutcome> => {
  const d = full(deps);
  if (!d.enabled) return { on: false, added: 0 };
  return exclusive(() => run(d));
};

/** On unlock and when the app comes back: quiet, and at most every AUTO_EVERY_MS. */
export const autoSync = async (deps: SyncDeps): Promise<void> => {
  const d = full(deps);
  if (!d.enabled || waiting > 0) return;
  try {
    const o = await openStorage(d.store);
    const s = stateOf(o.storage.accountSync);
    if (!s.on || !s.main) return;
    const mainId = s.main.address;
    // One that can't be sent (skipped) is not "waiting": it would ask the server every time the app comes back.
    const unsent = Object.keys(o.accounts).some(
      (id) => id !== mainId && !s.known[id] && !s.skipped?.includes(id) && isIncluded(s, id),
    );
    const since = d.now() - (s.lastTriedAt ?? 0);
    // A clock set back must not stop it for good.
    if (since >= 0 && since < AUTO_EVERY_MS && !(unsent && !s.problem)) return;
    await exclusive(() => run(d));
  } catch {
    /* kept as `problem` for the status line */
  }
};

// ── Turning it on and off ──────────────────────────────────────────────────────────────────────────────────

const turnedOff = (s: AccountSyncState): AccountSyncState => ({
  ...s,
  arrived: arrivedWith(s),
  on: false,
  version: null,
  base: {},
  known: {},
  pausedHere: {},
  problem: null,
  offBecause: null,
  copyKept: false,
  skipped: [],
});

/** An account the saved copy holds, as the person knows it. */
export type InCopy = { id: string; name: string };
/**
 * What is in the copy under this main account already, before syncing is turned on: from another device, or from this
 * one before it was turned off. Nothing is changed here or there. Empty when there is none (or it was deleted).
 */
export const accountsInCopy = async (deps: SyncDeps, mainId: string): Promise<InCopy[]> => {
  const d = full(deps);
  if (!d.enabled) return [];
  return exclusive(async () => {
    const main = await mainKeyOf(await openStorage(d.store), mainId);
    const copy = await getCopy(d.fetch, main, d.origin, d.now());
    if (!copy.bundle) return [];
    const { accounts } = await openBundle(copy.bundle, main, copy.version);
    return Object.entries(accounts)
      .filter(([id]) => id !== mainId)
      .sort(([, a], [, b]) => a.order - b.order)
      .map(([id, e]) => ({ id, name: e.meta.name }));
  });
};

/**
 * "Keep my accounts on all my devices", with `mainId`'s key. `include`: accounts the user ticked. `leaveOut`: ones that
 * came ticked and the user unticked (on a shared device an account made here can be someone else's), or that the copy
 * already holds and the user doesn't want in it: those are taken out of it by the same save. When the first sync
 * fails it stays on and is tried again; the caller gets the reason.
 */
export const turnOn = async (
  deps: SyncDeps,
  mainId: string,
  include: string[] = [],
  leaveOut: string[] = [],
): Promise<SyncOutcome> => {
  const d = full(deps);
  if (!d.enabled) return { on: false, added: 0 };
  return exclusive(async () => {
    const o = await openStorage(d.store);
    if (!canBeMain(mainId)) throw new SyncError('main-missing');
    const key = (await mainKeyOf(o, mainId)).toPublicKey().toString();
    await updateState(d.store, (before) => {
      const s = withMain(before, mainId);
      return {
        ...turnedOff(s),
        on: true,
        main: { address: mainId, key },
        chosen: { ...s.chosen, ...Object.fromEntries(include.map((id) => [id, true as const])) },
        leftOut: Object.fromEntries(
          [...Object.keys(s.leftOut ?? {}).filter((id) => !include.includes(id)), ...leaveOut].map((id) => [id, true]),
        ),
        takeOut: { ...without(s.takeOut, include), ...Object.fromEntries(leaveOut.map((id) => [id, true as const])) },
        lastSyncedAt: undefined,
        lastTriedAt: undefined,
      };
    });
    return run(d, true);
  });
};

/**
 * Turn off on this device, and with `deleteSaved` delete the copy from the server first. If that fails nothing
 * changes and the reason is thrown, so "deleted" is only ever said when it is.
 */
export const turnOff = async (deps: SyncDeps, o: { deleteSaved: boolean }): Promise<void> => {
  const d = full(deps);
  return exclusive(async () => {
    if (o.deleteSaved && d.enabled) {
      const opened = await openStorage(d.store, { usbOk: true });
      const { main } = stateOf(opened.storage.accountSync);
      if (!main) throw new SyncError('main-missing');
      await deleteCopy(d.fetch, await mainKeyOf(opened, main.address), d.origin, d.now());
    }
    const deleted = o.deleteSaved && d.enabled;
    await updateState(d.store, (s) => ({
      ...turnedOff(s),
      ...(deleted ? { takeOut: {}, outSeen: {} } : {}),
      copyKept: !deleted && (s.on || !!s.copyKept),
    }));
  });
};

/** True when a copy locked with this device's main account is (as far as it knows) on the server. */
export const hasSavedCopy = (s: AccountSyncState): boolean => !!s.main && (s.on || !!s.copyKept);

/** The same, counting copies left under earlier main accounts. */
export const hasAnyCopy = (s: AccountSyncState): boolean => hasSavedCopy(s) || !!s.left?.length;

/**
 * Before the USB security key goes on (every copy), and before a main account is deleted (`onlyFor`: that account's copy
 * and no other): the copy must go. It opens with the main account's key alone, which would walk around the USB key.
 * Throws when one can't be deleted. A copy left under a main account that is no longer on this device can only be
 * deleted once that account is back, and it can hold accounts that are still here: before the USB key goes on that is
 * an error, checked before anything is deleted.
 */
export const deleteSavedCopyIfAny = async (deps: SyncDeps, onlyFor?: string): Promise<boolean> => {
  const d = full(deps);
  if (!d.enabled) return false;
  const s = stateOf((await d.store.getAndSetStorage())?.accountSync);
  if (!onlyFor && s.left?.length) {
    const { accounts } = await openStorage(d.store, { usbOk: true });
    if (s.left.some((id) => !accounts[id])) throw new SyncError('old-copy');
  }
  let deleted = false;
  for (const id of (s.left ?? []).filter((x) => !onlyFor || x === onlyFor))
    deleted =
      (await exclusive(async () => {
        const o = await openStorage(d.store, { usbOk: true });
        await deleteCopy(d.fetch, await mainKeyOf(o, id), d.origin, d.now());
        await updateState(d.store, (x) => ({ ...x, left: x.left?.filter((y) => y !== id) }));
        return true;
      })) || deleted;
  if (!hasSavedCopy(s) || (onlyFor && s.main?.address !== onlyFor)) return deleted;
  await turnOff(deps, { deleteSaved: true });
  return true;
};

/** Include an account that was restored or imported here. */
export const includeAccount = async (deps: SyncDeps, id: string): Promise<SyncOutcome> => {
  const d = full(deps);
  if (!d.enabled) return { on: false, added: 0 };
  return exclusive(async () => {
    await updateState(d.store, (s) => ({
      ...s,
      chosen: { ...s.chosen, [id]: true },
      leftOut: omit(s.leftOut ?? {}, id),
      takeOut: omit(s.takeOut ?? {}, id),
    }));
    return run(d);
  });
};

/**
 * Take an account out of the saved copy. It stays on every device that has it, with its keys; only the copy forgets it,
 * and no device sends it again until the user includes it. When the save fails it is kept and done by the next one.
 */
export const takeOut = async (deps: SyncDeps, id: string): Promise<SyncOutcome> => {
  const d = full(deps);
  if (!d.enabled) return { on: false, added: 0 };
  return exclusive(async () => {
    await updateState(d.store, (s) =>
      !s.on || s.main?.address === id
        ? s
        : {
            ...s,
            leftOut: { ...s.leftOut, [id]: true },
            takeOut: { ...s.takeOut, [id]: true },
            chosen: omit(s.chosen, id),
            known: omit(s.known, id),
            base: omit(s.base, id),
            pausedHere: omit(s.pausedHere, id),
          },
    );
    return run(d);
  });
};

/**
 * Take an account off this device because the user said so. EVERY deliberate removal goes through here: syncing puts
 * back an account that goes missing any other way. Always in turn with syncs, never beside one, so neither can write
 * over the other; one that is waiting for the server is cut short first, so a slow server doesn't hold this up. Safe
 * to run again. Works the same with the feature off. The main account's saved copy is the caller's to delete first
 * (deleteSavedCopyIfAny). `accepted`: the answered warning about its 12 words (forgot/removalConsent.ts).
 */
export const removeAccountHere = async (
  store: ChromeStorageService,
  id: string,
  accepted: Accepted | null,
): Promise<void> => {
  mustBeAccepted(accepted, id);
  cutShort?.();
  return exclusive(async () => {
    // While this device still has its records: our phone app stops calling as it (services/callSession.ts).
    const me = store.getAllAccounts().find((a) => a.addresses?.identityAddress === id)?.pubKeys?.identityPubKey;
    if (me) await endCallsHere(me);
    await noteAccountRemoved(store, id);
    await store.removeNested('accounts', id);
    // Its keys are gone: so is everything that let an agent, a standing order or a paired computer act for it.
    forgetAccountAuthority(id);
    // And what it allowed websites to do, and its own records: bIDX's list of who saw its ID card.
    await forgetSiteGrants(id).catch((e: unknown) => console.warn('[accountSync] could not clear site approvals:', e));
    await forgetProofs(id).catch((e: unknown) => console.warn('[accountSync] could not clear the share list:', e));
  });
};

/** Bring back an account that was removed from this device. */
export const bringBack = async (deps: SyncDeps, id: string): Promise<SyncOutcome> => {
  const d = full(deps);
  if (!d.enabled) return { on: false, added: 0 };
  return exclusive(async () => {
    // Removed by a version that kept them: sites ask again.
    if (!d.store.getAllAccounts().some((a) => a.addresses?.identityAddress === id)) await forgetSiteGrants(id);
    await updateState(d.store, (s) => ({ ...s, removed: omit(s.removed, id) }));
    return run(d);
  });
};
