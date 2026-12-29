/**
 * The automatic backup (docs/WALLET-BACKUP.md): read the newest copy, merge it with this device record by record, write
 * the result back under the number that was read.
 *
 * What it must never do: write over a copy it couldn't open, start again by itself after the person deleted the backup,
 * read a loss as a delete, or say it worked when it didn't. Every failure leaves the device as it was and is kept as
 * `problem` for the status line.
 */
import { PrivateKey } from '@bsv/sdk';
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { openKeys, openStorage, type Open } from '../accountSync/accounts';
import { canBeMain, isIncluded } from '../accountSync/engine';
import { SyncError } from '../accountSync/protocol';
import { stateOf as syncStateOf } from '../accountSync/state';
import { addressBook } from './addressBook';
import {
  deleteCopies,
  getCopy,
  getHead,
  listCopies,
  putCopy,
  type BackupFetch,
  type CopyInfo,
  type Line,
} from './client';
import { WALLET_BACKUP_ORIGIN, walletBackupAvailable } from './flag';
import { countsOf, hasNews, isPayment, markOf, settle, type Device } from './local';
import { BackupError, type BackupProblem } from './protocol';
import {
  CONTACT,
  hashOf,
  hasShrunk,
  isLive,
  isNewer,
  recordsText,
  tally,
  type BackupRecord,
  type Records,
} from './records';
import { openRecords, sealRecords } from './seal';
import { looksLikeKeys } from './secrets';
import type { Account } from './sources';
import { stateOf, updateState, type WalletBackupState } from './state';

export type BackupDeps = {
  store: ChromeStorageService;
  fetch?: BackupFetch;
  now?: () => number;
  enabled?: boolean;
  origin?: string;
};
const full = (d: BackupDeps) => ({
  store: d.store,
  fetch: d.fetch ?? ((u: string, i: RequestInit) => fetch(u, i)),
  now: d.now ?? Date.now,
  enabled: d.enabled ?? walletBackupAvailable(),
  origin: d.origin ?? WALLET_BACKUP_ORIGIN,
});
type Deps = ReturnType<typeof full>;

const MAX_TRIES = 4;

// ── One at a time ──────────────────────────────────────────────────────────────────────────────────────────

const LOCK = 'bwx-wallet-backup';
let tail: Promise<unknown> = Promise.resolve();

/** One at a time in this window and, where the browser has locks, in every window of the wallet. */
const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  const task = () => (typeof locks?.request === 'function' ? (locks.request(LOCK, run) as Promise<T>) : run());
  const result = tail.then(task, task);
  tail = result.catch(() => undefined);
  return result;
};

const codeOf = (e: unknown): BackupProblem => {
  if (e instanceof BackupError) return e.code;
  // openStorage and openKeys (accountSync/accounts.ts) say why the wallet can't be read just now.
  if (e instanceof SyncError && (e.code === 'usb' || e.code === 'locked' || e.code === 'busy')) return e.code;
  return 'storage';
};

// ── Whose backup, and which accounts are in it ─────────────────────────────────────────────────────────────

/**
 * The main account of account syncing while that is on; otherwise the first account on this device that isn't an agent
 * account or a pot. Once picked it stays: when it is gone from the device the backup stops, and never moves by itself to
 * another account, which may be another person's.
 */
export const ownerOf = (o: Pick<Open, 'storage' | 'accounts'>, s: WalletBackupState): string => {
  const sync = syncStateOf(o.storage.accountSync);
  const address =
    (sync.on && sync.main?.address) || s.owner?.address || Object.keys(o.accounts).find((id) => canBeMain(id));
  if (!address || !o.accounts[address]) throw new BackupError('owner-missing');
  return address;
};

/** The owner's own accounts. One restored or imported here may be someone else's, as for account syncing. */
const accountsOf = (o: Open, owner: string): Account[] => {
  const sync = syncStateOf(o.storage.accountSync);
  return Object.entries(o.accounts)
    .filter(([id]) => id === owner || isIncluded(sync, id))
    .flatMap(([id, a]) => (a.pubKeys?.identityPubKey ? [{ id, pub: a.pubKeys.identityPubKey }] : []));
};
/** How many accounts here are left out, for the screen. */
export const leftOut = (o: Pick<Open, 'storage' | 'accounts'>, s: WalletBackupState): number => {
  const sync = syncStateOf(o.storage.accountSync);
  return Object.keys(o.accounts).filter((id) => id !== s.owner?.address && !isIncluded(sync, id)).length;
};

type Ready = { state: WalletBackupState; device: Device; line: Line };

/** Everything one try needs, read fresh: storage, the switch, the owner and its key. null: the backup is off. */
const ready = async (d: Deps): Promise<Ready | null> => {
  const o = await openStorage(d.store);
  let state = stateOf(o.storage.walletBackup);
  if (!state.on) return null;
  const address = ownerOf(o, state);
  const { identityWif } = await openKeys(o, address);
  if (!identityWif) throw new BackupError('owner-missing');
  const owner = PrivateKey.fromWif(identityWif);
  if (owner.toPublicKey().toAddress() !== address) throw new BackupError('storage');
  const key = owner.toPublicKey().toString();
  if (state.owner?.key !== key || !state.dev) {
    const dev =
      state.dev ?? [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
    // Another owner: this device's data moves to their backup, and nothing remembered about the last one's counts.
    const fresh = state.owner && state.owner.key !== key ? { n: null, counts: undefined, shrunk: null } : {};
    state = await updateState(d.store, (s) => ({ ...s, ...fresh, dev, owner: { address, key } }));
  }
  return {
    state,
    device: { owner: key, dev: state.dev as string, accounts: accountsOf(o, address), now: d.now() },
    line: { fetch: d.fetch, owner, origin: d.origin, now: d.now },
  };
};

// ── One backup ─────────────────────────────────────────────────────────────────────────────────────────────

export type Outcome = { on: boolean; arrived: number; mark?: string };

const off = (s: WalletBackupState): WalletBackupState => ({
  ...s,
  on: false,
  n: null,
  problem: null,
  startAgain: false,
  shrunk: null,
});

/** The address book's cards as records, keys-free like everything else. null: no address book yet. */
const readCards = async (owner: string): Promise<{ all: Records; held: Set<string> } | null> => {
  const book = addressBook();
  if (!book) return null;
  const all: Records = new Map();
  const held = new Set<string>();
  for (const c of await book.read(owner)) {
    const id = CONTACT + c.id;
    if (looksLikeKeys(c.v)) held.add(id);
    else all.set(id, { ...c, id });
  }
  return { all, held };
};

const cardsMark = (cards: Iterable<BackupRecord>): string =>
  hashOf([...cards].map((c) => [c.id, c.at, c.dev].join('|')).sort());

/** An older copy's records as edits made now. Nothing that came after it is taken away. */
const revive =
  (old: Records, d: Device) =>
  (merged: Records): Records => {
    const out = new Map(merged);
    for (const r of old.values()) {
      const m = out.get(r.id);
      if (!isLive(r) || (isLive(m) && (isPayment(r.id) || hashOf(m.v) === hashOf(r.v)))) continue;
      out.set(r.id, { ...r, at: Math.max(d.now, (m?.at ?? 0) + 1), dev: d.dev });
    }
    return out;
  };

const backUp = async (d: Deps, older?: number): Promise<Outcome> => {
  let arrived = 0;

  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const r = await ready(d);
    if (!r) return { on: false, arrived };
    const { state, device, line } = r;

    // Nothing new here and nothing new there: no need to fetch a whole copy.
    const book = addressBook();
    const quiet = attempt === 0 && older === undefined && !!state.n && !hasNews(device);
    if (quiet && (!book || cardsMark((await readCards(device.owner))?.all.values() ?? []) === state.cards)) {
      const mark = markOf(device.accounts);
      const head = await getHead(line);
      if (head.n === state.n && !head.deleted) {
        await updateState(d.store, (s) => ({ ...s, problem: null, lastSavedAt: d.now(), lastTriedAt: d.now() }));
        return { on: true, arrived, mark };
      }
    }

    const old = older === undefined ? null : await getCopy(line, older);
    const was = old?.bundle ? await openRecords(old.bundle, line.owner, old.n) : null;
    if (older !== undefined && !was) throw new BackupError('gone');

    const copy = await getCopy(line);
    if (copy.deleted && !state.startAgain) {
      // Deleted, here or on another device: stop too, or this one would put it straight back.
      await updateState(d.store, (s) => ({ ...off(s), offBecause: 'deleted' }));
      return { on: false, arrived };
    }
    if (state.n !== null && copy.n < state.n) throw new BackupError('older');
    const saved: Records = copy.bundle ? await openRecords(copy.bundle, line.owner, copy.n) : new Map();

    // Contacts first: they are read and written through the address book, which may take its time.
    const cards = await readCards(device.owner);
    const now = d.now();
    const at: Device = { ...device, now };
    const withCards = new Map(saved);
    for (const [id, c] of cards?.all ?? []) if (isNewer(c, withCards.get(id))) withCards.set(id, c);
    // The wallet may have been locked, or the backup turned off, while the copy was on its way.
    if (!(await ready(d))) return { on: false, arrived };

    const change = was ? revive(was, at) : undefined;
    const s = settle(at, withCards, change);
    arrived += s.arrived;
    if (book && cards) {
      const news = [...s.merged.values()].filter((c): c is BackupRecord => {
        if (!c.id.startsWith(CONTACT) || cards.held.has(c.id)) return false;
        return isNewer(c, cards.all.get(c.id));
      });

      if (news.length) {
        await book.merge(
          device.owner,
          news.map((c) => ({ ...c, id: c.id.slice(CONTACT.length) })),
        );
        arrived += news.length;
      }
    }

    const counts = countsOf(s.merged);
    // What the address book should say now. If it says anything else next time, that is news.
    const known = new Map(cards?.all);
    if (cards)
      for (const c of s.merged.values())
        if (c.id.startsWith(CONTACT) && !cards.held.has(c.id) && isNewer(c, known.get(c.id))) known.set(c.id, c);
    const done = {
      ...(cards ? { cards: cardsMark(known.values()) } : {}),
      problem: null,
      lastSavedAt: d.now(),
      lastTriedAt: d.now(),
      counts,
      startAgain: false,
    };
    if (copy.bundle && recordsText(s.merged) === recordsText(saved)) {
      await updateState(d.store, (x) => ({ ...x, ...done, n: copy.n }));
      return { on: true, arrived, mark: s.mark };
    }

    const before = tally(saved);
    const after = tally(s.merged);
    const shrunk = !!copy.bundle && hasShrunk(before, after);
    const sealed = await sealRecords(s.merged, line.owner, copy.n + 1);
    // USB security, a lock or the switch may have come in since: nothing is sent after any of them.
    const last = await ready(d);
    if (!last) return { on: false, arrived };
    if (last.device.owner !== device.owner) continue;
    if (await putCopy(line, copy.n, sealed, shrunk)) {
      await updateState(d.store, (x) => ({
        ...x,
        ...done,
        n: copy.n + 1,
        ...(shrunk ? { shrunk: { good: copy.n, before, after } } : {}),
      }));
      return { on: true, arrived, mark: s.mark };
    }
    // Another device saved first: read its copy, merge, try again.
  }
  throw new BackupError('busy');
};

const run = async (d: Deps, older?: number): Promise<Outcome> => {
  try {
    return await backUp(d, older);
  } catch (e) {
    const problem = codeOf(e);
    // Never log the error itself: it could one day carry something from a copy.
    await updateState(d.store, (s) => ({ ...s, problem, lastTriedAt: d.now() })).catch(() => undefined);
    throw new BackupError(problem);
  }
};

const OFF: Outcome = { on: false, arrived: 0 };

/** Back up now. Rejects with a BackupError. Does nothing, and asks no server, while the feature is off. */
export const backUpNow = async (deps: BackupDeps): Promise<Outcome> => {
  const d = full(deps);
  return d.enabled ? exclusive(() => run(d)) : OFF;
};

/** The state as stored, without needing the wallet unlocked. */
export const readState = async (store: ChromeStorageService): Promise<WalletBackupState> =>
  stateOf((await store.getAndSetStorage())?.walletBackup);

/** For the runner: changes when anything saved from this device changes. null: can't tell just now. */
export const currentMark = async (deps: BackupDeps): Promise<string | null> => {
  try {
    const o = await openStorage(deps.store);
    const s = stateOf(o.storage.walletBackup);
    return s.on ? markOf(accountsOf(o, ownerOf(o, s))) : null;
  } catch {
    return null;
  }
};

/** The switch, on. After a delete this is the person's word that a new backup may start. */
export const turnOn = async (deps: BackupDeps): Promise<Outcome> => {
  const d = full(deps);
  if (!d.enabled) return OFF;
  return exclusive(async () => {
    const o = await openStorage(d.store).catch((e: unknown) => {
      throw new BackupError(codeOf(e));
    });
    await updateState(d.store, (s) => ({
      ...s,
      on: true,
      // The owner is gone from this device: turning it on is the person choosing the one that is here now.
      owner: s.owner && o.accounts[s.owner.address] ? s.owner : undefined,
      n: null,
      problem: null,
      offBecause: null,
      startAgain: true,
    }));
    return run(d);
  });
};

/**
 * The switch, off. With `deleteCopies` every copy goes first; if that fails nothing changes and the reason is thrown, so
 * "deleted" is only ever said when it is. Other devices then stop too.
 */
export const turnOff = async (deps: BackupDeps, o: { deleteSaved: boolean }): Promise<void> => {
  const d = full(deps);
  if (!d.enabled) return;
  return exclusive(async () => {
    if (o.deleteSaved)
      try {
        await deleteCopies(await lineFor(d));
      } catch (e) {
        throw new BackupError(codeOf(e));
      }
    await updateState(d.store, (s) => ({ ...off(s), offBecause: o.deleteSaved ? 'deleted' : null }));
  });
};

/** The owner's key, switch on or off: to list the copies, or delete them. */
const lineFor = async (d: Deps): Promise<Line> => {
  const o = await openStorage(d.store, { usbOk: true });
  const { identityWif } = await openKeys(o, ownerOf(o, stateOf(o.storage.walletBackup)));
  if (!identityWif) throw new BackupError('owner-missing');
  return { fetch: d.fetch, owner: PrivateKey.fromWif(identityWif), origin: d.origin, now: d.now };
};

export const olderCopies = async (deps: BackupDeps): Promise<CopyInfo[]> => {
  const d = full(deps);
  if (!d.enabled) return [];
  try {
    return await listCopies(await lineFor(d));
  } catch (e) {
    throw new BackupError(codeOf(e));
  }
};

/** Put back what copy `n` had. What was added since stays; what is on both goes back to how it was then. */
export const bringBack = async (deps: BackupDeps, n: number): Promise<Outcome> => {
  const d = full(deps);
  if (!d.enabled) return OFF;
  return exclusive(async () => {
    const r = await run(d, n);
    if (r.on) await updateState(d.store, (s) => ({ ...s, shrunk: null }));
    return r;
  });
};

/** "That's right": the smaller backup is what the person meant. */
export const acceptShrunk = async (store: ChromeStorageService): Promise<void> => {
  await updateState(store, (s) => ({ ...s, shrunk: null }));
};

/**
 * Delete account: when this account's key locks the backup, the backup goes too, and stays off here. Throws when it can't
 * be deleted.
 */
export const deleteBackupOf = async (deps: BackupDeps, id: string): Promise<void> => {
  const d = full(deps);
  if (!d.enabled) return;
  if ((await readState(d.store)).owner?.address === id) await turnOff(deps, { deleteSaved: true });
};
