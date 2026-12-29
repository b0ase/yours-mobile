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
import { Capacitor } from '@capacitor/core';
import { openKeys, openStorage, type Open } from '../accountSync/accounts';
import { canBeMain, isIncluded } from '../accountSync/engine';
import { SyncError } from '../accountSync/protocol';
import { stateOf as syncStateOf } from '../accountSync/state';
import { addressBook, type AddressBook } from './addressBook';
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
import {
  chatHandle,
  claimHere,
  countsOf,
  forget,
  hasNews,
  heldHere,
  kindOf,
  isPayment,
  markOf,
  markSent,
  metaKey,
  isUnsent,
  note,
  saidHere,
  settle,
  type Device,
  type Meta,
} from './local';
import { POTS, SUBS } from './payments';
import { BackupError, type BackupProblem } from './protocol';
import {
  CONTACT,
  hashOf,
  hasShrunk,
  isLive,
  isNewer,
  recordsText,
  tally,
  tidy,
  RUN,
  type BackupRecord,
  type Records,
} from './records';
import { openRecords, sealRecords } from './seal';
import { looksLikeKeys } from './secrets';
import { isObject, type Account } from './sources';
import { KEPT } from './status';
import { oneAtATime, stateOf, updateState, type Owner, type WalletBackupState } from './state';

export type BackupDeps = {
  store: ChromeStorageService;
  fetch?: BackupFetch;
  now?: () => number;
  enabled?: boolean;
  origin?: string;
  /** What the person would call this device (tests). */
  device?: string;
};

const PLATFORM: Record<string, string> = {
  ios: 'an iPhone or iPad',
  android: 'an Android phone',
  web: 'a browser or computer',
};
const full = (d: BackupDeps) => ({
  store: d.store,
  fetch: d.fetch ?? ((u: string, i: RequestInit) => fetch(u, i)),
  now: d.now ?? Date.now,
  enabled: d.enabled ?? walletBackupAvailable(),
  origin: d.origin ?? WALLET_BACKUP_ORIGIN,
  device: d.device ?? PLATFORM[Capacitor.getPlatform()] ?? 'another device',
});
type Deps = ReturnType<typeof full>;

const MAX_TRIES = 4;

// ── One at a time ──────────────────────────────────────────────────────────────────────────────────────────

const exclusive = oneAtATime('bwx-wallet-backup');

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

const isIn = (o: Pick<Open, 'storage'>, s: WalletBackupState, owner: string | undefined, id: string): boolean =>
  id === owner || !!s.mine?.[id] || isIncluded(syncStateOf(o.storage.accountSync), id);

/**
 * The owner's own accounts. One restored or imported here may be someone else's, as for account syncing, until the person
 * says it is theirs.
 */
const accountsOf = (o: Open, s: WalletBackupState, owner: string): Account[] =>
  Object.entries(o.accounts)
    .filter(([id]) => isIn(o, s, owner, id))
    .flatMap(([id, a]) => (a.pubKeys?.identityPubKey ? [{ id, pub: a.pubKeys.identityPubKey }] : []));

const FIELDS = ['name', 'icon'] as const;
const metaOf = (o: Open): Meta =>
  new Map(
    Object.entries(o.accounts).flatMap(([id, a]) =>
      FIELDS.flatMap((f) => (typeof a[f] === 'string' ? [[metaKey(`Account.${f}`, id), a[f]] as const] : [])),
    ),
  );
/** Store the names and icons the merge changed, unless the person changed one meanwhile: theirs stays, as an edit. */
const saveMeta = async (d: Deps, owner: string, was: Meta, now: Meta): Promise<void> => {
  const changed = [...now].filter(([k, v]) => was.get(k) !== v);
  if (!changed.length) return;
  try {
    for (const [k, v] of changed) {
      const [field, id] = k.split('|');
      const f = field === 'Account.name' ? 'name' : 'icon';
      const { accounts } = await openStorage(d.store);
      if (accounts[id] && (accounts[id][f] ?? '') === (was.get(k) ?? ''))
        await d.store.updateNested('accounts', { [id]: { [f]: v } } as never);
    }
  } catch (e) {
    forget(
      owner,
      changed.map(([k]) => k),
    );
    throw e;
  }
  try {
    window.dispatchEvent(new Event('bwallet-name-changed'));
  } catch {
    /* no window */
  }
};

/** The accounts here that are left out, for the screen. */
export const leftOut = (o: Pick<Open, 'storage' | 'accounts'>, s: WalletBackupState): string[] =>
  Object.keys(o.accounts).filter((id) => !isIn(o, s, s.owner?.address, id));
/** The same accounts as the address book names them: by identity key, and by the bChat name used there and nowhere else. */
const outOf = (o: Open, s: WalletBackupState, owner: string): Set<string> => {
  const out = leftOut(o, { ...s, owner: { address: owner, key: '' } });
  const names = new Set(Object.keys(o.accounts).flatMap((id) => (out.includes(id) ? [] : (chatHandle(id) ?? []))));
  return new Set(
    out.flatMap((id) => {
      const key = o.accounts[id].pubKeys?.identityPubKey?.toLowerCase();
      const name = chatHandle(id);
      return [...(key ? [key] : []), ...(name && !names.has(name) ? [`bchat:${name}`] : [])];
    }),
  );
};

/** What is remembered about one main account's backup, and says nothing about another's. */
const NEW_OWNER = {
  n: null,
  counts: undefined,
  kept: undefined,
  keptTold: undefined,
  shrunk: null,
  cards: undefined,
  mine: undefined,
  shared: undefined,
  askOnly: undefined,
  only: undefined,
  top: undefined,
  here: undefined,
  readBack: false,
} satisfies Partial<WalletBackupState>;

type Ready = { state: WalletBackupState; device: Device; line: Line };

/** Everything one try needs, read fresh: storage, the switch, the owner and its key. null: the backup is off. */
const ready = async (d: Deps): Promise<Ready | null> => {
  const o = await openStorage(d.store);
  let state = stateOf(o.storage.walletBackup);
  // Not before the person has been told there is a backup (WalletBackupNote.tsx).
  if (!state.on || !state.noticedAt) return null;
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
    const was = state.owner && state.owner.key !== key ? state.owner : null;
    const fresh = was
      ? {
          ...NEW_OWNER,
          olds: [...(state.olds ?? []).filter((x) => x.key !== key && x.key !== was.key), was],
        }
      : {};
    state = await updateState(d.store, (s) => ({ ...s, ...fresh, dev, owner: { address, key } }));
  }
  return {
    state,
    device: {
      owner: key,
      dev: state.dev as string,
      device: d.device,
      accounts: accountsOf(o, state, address),
      out: outOf(o, state, address),
      meta: metaOf(o),
      now: d.now(),
    },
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

const nameOf = (c: BackupRecord): string => {
  const { nick, name } = (isObject(c.v) ? c.v : {}) as { nick?: unknown; name?: unknown };
  const said = [nick, name].find((n): n is string => typeof n === 'string' && !!n.trim());
  return said && !looksLikeKeys(said) ? said.trim().slice(0, 40) : KEPT.contacts;
};
/** What the status line says was left out. Nobody is told twice about the same one. */
const keptOf = (s: WalletBackupState, cards: Map<string, string> | undefined, items: Set<string>) => {
  const kept = Object.fromEntries([...(cards ?? []), ...[...items].map((id) => [id, KEPT[kindOf(id)]] as const)]);
  const told = s.keptTold?.filter((id) => kept[id]);
  return { kept: Object.keys(kept).length ? kept : undefined, keptTold: told?.length ? told : undefined };
};

/** The address book's cards as records, keys-free like everything else. null: no address book yet. */
const readCards = async (d: Device): Promise<{ all: Records; held: Map<string, string> } | null> => {
  const book = addressBook();
  if (!book) return null;
  const all: Records = new Map();
  const held = new Map<string, string>();
  for (const card of await book.read(d.owner)) {
    // The screen says these accounts are left out, so their people are too.
    const c = d.out.size ? book.without(card, d.out) : card;
    if (!c) continue;
    const id = CONTACT + c.id;
    // Its dates too: they carry what was typed apart.
    if (looksLikeKeys([c.v, c.f])) held.set(id, nameOf(c));
    else all.set(id, { ...c, id });
  }
  return { all, held };
};

/** The same text for the same card, whatever order its fields are in: the book may give them back in another one. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : isObject(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sorted(v[k])]),
        )
      : v;
const cardHash = (c: BackupRecord): string => hashOf(sorted(c));
const cardsMark = (cards: Records): string => hashOf([...cards.values()].map(cardHash).sort());

const isCard = (id: string): boolean => id.startsWith(CONTACT);
const bare = (r: BackupRecord): BackupRecord => ({ ...r, id: r.id.slice(CONTACT.length) });
/** `saved` with the cards of `local` in it, merged by the address book. One it leaves out of its answer is kept. */
const mergeCards = (book: AddressBook, saved: Records, local: Records): Records => {
  const out = new Map([...local, ...saved]);
  const there = [...saved.values()].filter((r) => isCard(r.id));
  for (const c of book.mergeRecs(there.map(bare), [...local.values()].map(bare)))
    out.set(CONTACT + c.id, { ...c, id: CONTACT + c.id });
  return out;
};

/** An older copy's records as edits made now. Nothing that came after it is taken away. */
const revive =
  (old: Records, d: Device) =>
  (merged: Records): Records => {
    const book = addressBook();
    const out = new Map(merged);
    for (const r of old.values()) {
      const m = out.get(r.id);
      // Who runs a pot is about now, not then.
      if (!isLive(r) || r.id.endsWith(RUN) || (isLive(m) && (isPayment(r.id) || hashOf(m.v) === hashOf(r.v)))) continue;
      if (!isCard(r.id)) out.set(r.id, { ...r, at: Math.max(d.now, (m?.at ?? 0) + 1), dev: d.dev });
      // By the book's own rules. With no book on this device contacts stay as they are.
      else if (book) out.set(r.id, { ...book.restore(m && bare(m), bare(r), { now: d.now, dev: d.dev }), id: r.id });
    }
    return out;
  };

/**
 * What a run is for. `older`: bring that copy's things back. `from`: the newest can't be opened, start from that one.
 * `lower`: the server lost its newest copies, and the person said to go on from what it still has.
 */
type Ask = { older?: number; from?: number; lower?: true };

const openPicked = async (line: Line, n: number): Promise<Records> => {
  const c = await getCopy(line, n);
  if (!c.bundle) throw new BackupError('gone');
  return openRecords(c.bundle, line.owner, c.n).catch((e: unknown) => {
    throw e instanceof BackupError && e.code === 'damaged' ? new BackupError('unreadable') : e;
  });
};

const backUp = async (d: Deps, ask: Ask): Promise<Outcome> => {
  let arrived = 0;
  const picked = ask.older ?? ask.from;

  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const r = await ready(d);
    if (!r) return { on: false, arrived };
    const { state, device, line } = r;

    // Nothing new here and nothing new there: no need to fetch a whole copy.
    const book = addressBook();
    const quiet =
      attempt === 0 &&
      picked === undefined &&
      !ask.lower &&
      !!state.n &&
      !hasNews(device) &&
      !(state.olds?.length && !state.readBack);
    const quietCards = quiet && book ? await readCards(device) : null;
    if (quiet && (!book || cardsMark(quietCards?.all ?? new Map()) === state.cards)) {
      const mark = markOf(device);
      const head = await getHead(line);
      if (head.n === state.n && head.n >= (state.top ?? 0) && !head.deleted) {
        const items = heldHere(device);
        await updateState(d.store, (s) => ({
          ...s,
          ...keptOf(s, quietCards?.held, items),
          problem: null,
          lastSavedAt: d.now(),
          lastTriedAt: d.now(),
        }));
        return { on: true, arrived, mark };
      }
    }

    const was = picked === undefined ? null : await openPicked(line, picked);

    const copy = await getCopy(line);
    if (copy.deleted && !state.startAgain) {
      // Deleted, here or on another device: stop too, or this one would put it straight back.
      await updateState(d.store, (s) => ({
        ...off(s),
        offBecause: 'deleted',
        deletedElsewhere: 'new',
        top: Math.max(s.top ?? 0, copy.n),
      }));
      return { on: false, arrived };
    }
    // A copy the person picked to start from: they know the newest is gone or can't be opened.
    const goOn = ask.lower || ask.from !== undefined;
    if (!goOn && copy.n < Math.max(state.n ?? 0, state.top ?? 0)) throw new BackupError('older');
    let damaged = false;
    const saved: Records = copy.bundle
      ? await openRecords(copy.bundle, line.owner, copy.n).catch((e: unknown) => {
          if (!was || ask.from === undefined || !(e instanceof BackupError) || e.code !== 'damaged') throw e;
          damaged = true;
          return was;
        })
      : new Map();

    // Contacts first: they are read and written through the address book, which may take its time.
    const cards = await readCards(device);
    const now = d.now();
    const at: Device = { ...device, now };
    const withCards = book && cards ? mergeCards(book, saved, cards.all) : saved;
    // The wallet may have been locked, or the backup turned off, while the copy was on its way.
    const fresh = await ready(d);
    if (!fresh) return { on: false, arrived };
    if (fresh.device.owner !== device.owner) continue;
    at.accounts = fresh.device.accounts;
    at.meta = fresh.device.meta;

    const names = new Map(at.meta);
    const change = was && ask.older !== undefined ? revive(was, at) : undefined;
    const s = settle(at, withCards, change);
    arrived += s.arrived;
    await saveMeta(d, device.owner, names, at.meta);
    await noteCopy(d, device.owner, copy.n, saved);
    // What the address book should say now. If it says anything else next time, that is news.
    const known = new Map(cards?.all);
    if (book && cards) {
      const mine = tidy(cards.all, now);
      const news = [...s.merged.values()].filter((c) => {
        const have = mine.get(c.id);
        return isCard(c.id) && !cards.held.has(c.id) && (!have || cardHash(have) !== cardHash(c));
      });
      if (news.length) {
        await book.write(device.owner, news.map(bare));
        // The book may keep less of a card than it was given (a field only a newer wallet has): what it says then is no
        // edit. One edited since is.
        const since = (await readCards(device))?.all;
        for (const c of news) {
          const has = since?.get(c.id);
          const was = known.get(c.id);
          // Here it belongs only to an account that is left out: it stays in the backup, and is no news from here.
          if (!has && !book.without(bare(c), device.out)) {
            known.delete(c.id);
            continue;
          }
          // More than it was given (what it had kept of somebody who is back) is an edit, though its date is no later.
          const less = has && cardHash(book.mergeRecs([bare(c)], [bare(has)])[0]) === cardHash(bare(c));
          const kept = less && has.at === c.at && has.dev === c.dev ? has : c;
          if (!was || cardHash(was) !== cardHash(kept)) arrived++;
          known.set(c.id, kept);
        }
      }
    }

    const counts = countsOf(s.merged);
    const done = {
      ...(cards ? { cards: cardsMark(known) } : {}),
      problem: null,
      lastSavedAt: d.now(),
      lastTriedAt: d.now(),
      counts,
      startAgain: false,
    };
    if (copy.bundle && !damaged && recordsText(s.merged) === recordsText(saved)) {
      markSent(device.owner, s.rev);
      await updateState(d.store, (x) => ({
        ...x,
        ...done,
        n: copy.n,
        readBack: true,
        ...keptOf(x, cards?.held, s.held),
        ...(goOn ? { top: copy.n } : {}),
      }));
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
      markSent(device.owner, s.rev);
      const readBack = state.olds?.length ? await isThere(line, copy.n + 1, s.merged) : state.readBack;
      await updateState(d.store, (x) => ({
        ...x,
        ...done,
        ...keptOf(x, cards?.held, s.held),
        n: copy.n + 1,
        top: copy.n + 1,
        readBack,
        ...(shrunk ? { shrunk: { good: damaged ? (ask.from as number) : copy.n, before, after } } : {}),
      }));
      return { on: true, arrived, mark: s.mark };
    }
    // Another device saved first: read its copy, merge, try again.
  }
  throw new BackupError('busy');
};

/** Whether copy `n` is on the server, opens, and says what was put in it. */
const isThere = async (line: Line, n: number, what: Records): Promise<boolean> => {
  try {
    const c = await getCopy(line, n);
    return !!c.bundle && recordsText(await openRecords(c.bundle, line.owner, n)) === recordsText(what);
  } catch {
    return false;
  }
};

const run = async (d: Deps, ask: Ask = {}): Promise<Outcome> => {
  try {
    return await backUp(d, ask);
  } catch (e) {
    const problem = codeOf(e);
    // Never log the error itself: it could one day carry something from a copy.
    // A copy the person picked that can't be used says nothing about the backup itself.
    const about = problem === 'unreadable' || problem === 'gone';
    await updateState(d.store, (s) => ({ ...s, ...(about ? {} : { problem }), lastTriedAt: d.now() })).catch(
      () => undefined,
    );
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

let looked: { who: string; mark: string } | null = null;
/**
 * For the runner: date what was edited since the last look, network or not. `mark` changes when anything saved from this
 * device changes; `unsent`: something here still has to reach the server. null: can't tell just now.
 */
export const look = async (deps: BackupDeps): Promise<{ mark: string; unsent: boolean } | null> => {
  const d = full(deps);
  if (!d.enabled) return null;
  try {
    const o = await openStorage(d.store);
    const s = stateOf(o.storage.walletBackup);
    if (!s.dev || !s.owner) return { mark: '', unsent: false }; // never ran here: nothing to compare with
    const address = ownerOf(o, s);
    if (address !== s.owner.address) return { mark: '', unsent: true };
    const accounts = accountsOf(o, s, address);
    const device = {
      owner: s.owner.key,
      dev: s.dev,
      device: d.device,
      accounts,
      out: new Set<string>(),
      meta: metaOf(o),
      now: d.now(),
    };
    const mark = markOf(device);
    // Reading every item takes a moment: only when something is different.
    const who = s.owner.key + s.dev;
    const same = looked?.who === who && looked.mark === mark;
    const unsent = same ? isUnsent(s.owner.key) : note(device);
    looked = { who, mark };
    return { mark, unsent };
  } catch {
    return null;
  }
};

/** The person has been told. From now on a backup may leave the device. */
export const markNoticed = async (deps: BackupDeps): Promise<void> => {
  const d = full(deps);
  if (d.enabled && !(await readState(d.store)).noticedAt)
    await updateState(d.store, (s) => ({ ...s, noticedAt: s.noticedAt ?? d.now() }));
};

/** "This one is mine too": an account restored or imported here goes in as well. */
export const includeInBackup = async (deps: BackupDeps, id: string): Promise<Outcome> => {
  const d = full(deps);
  if (!d.enabled) return OFF;
  return exclusive(async () => {
    await updateState(d.store, (s) => ({ ...s, mine: { ...s.mine, [id]: true } }));
    return run(d);
  });
};

/** The newest copy can't be opened: start from copy `n` and what is on this device. Every copy stays where it is. */
export const startFrom = async (deps: BackupDeps, n: number): Promise<Outcome> => {
  const d = full(deps);
  return d.enabled ? exclusive(() => run(d, { from: n })) : OFF;
};

/**
 * The server gives an older copy than this device has seen, and stays with it: what it has and what is on this device
 * become the newest one. Every copy it still has stays. Another device that saw the lost ones asks the same until the
 * number has passed theirs.
 */
export const startAgainHere = async (deps: BackupDeps): Promise<Outcome> => {
  const d = full(deps);
  return d.enabled ? exclusive(() => run(d, { lower: true })) : OFF;
};

const dropOld = async (d: Deps, address: string): Promise<void> => {
  try {
    await deleteCopies(await lineFor(d, address));
  } catch (e) {
    throw new BackupError(codeOf(e));
  }
  await updateState(d.store, (s) => ({ ...s, olds: s.olds?.filter((x) => x.address !== address) }));
};

/** Whether an old main account's copies may go: the new one's was saved and read back. */
export const deletableOlds = (o: Pick<Open, 'accounts'>, s: WalletBackupState): Owner[] =>
  s.readBack && s.n ? (s.olds ?? []).filter((x) => o.accounts[x.address] && x.address !== s.owner?.address) : [];

/** Delete every copy of a main account used before. The new one's is opened once more first. */
export const deleteOldCopies = async (deps: BackupDeps, address: string): Promise<void> => {
  const d = full(deps);
  if (!d.enabled) return;
  return exclusive(async () => {
    const s = await readState(d.store);
    if (!s.readBack || s.owner?.address === address || !s.olds?.some((x) => x.address === address)) return;
    try {
      const line = await lineFor(d);
      const c = await getCopy(line);
      if (!c.bundle) throw new BackupError('gone');
      await openRecords(c.bundle, line.owner, c.n);
    } catch (e) {
      throw new BackupError(codeOf(e));
    }
    await dropOld(d, address);
  });
};

export const keepOldCopies = async (store: ChromeStorageService, address: string): Promise<void> => {
  await updateState(store, (s) => ({ ...s, olds: s.olds?.filter((x) => x.address !== address) }));
};

const runId = (p: Payment): string => `${p.subId ? SUBS : POTS}|${p.potId}|${p.subId ?? ''}${RUN}`;
/** Written by another device, as far as the record says. */
const isForeign = (r: BackupRecord, s: WalletBackupState): boolean =>
  isCard(r.id) ? !['', '?', addressBook()?.device() ?? r.dev].includes(r.dev.split('~')[0]) : r.dev !== s.dev;
const devOf = (r: BackupRecord): string => r.dev.split('~')[0];
/** No answer means wait: another device may be paying. */
const mustWait = (s: WalletBackupState): boolean => !!s.shared && !s.only;
/** Remember the number of a copy, and whether anything in it is from another device. */
const noteCopy = async (d: Deps, owner: string, n: number, all: Records): Promise<WalletBackupState> => {
  const change = (x: WalletBackupState): WalletBackupState => {
    // A slow answer about the main account before this one: its numbers say nothing about this one's.
    if (x.owner && x.owner.key !== owner) return x;
    const foreign = [...all.values()].filter((r) => isForeign(r, x));
    const shared = x.shared || foreign.length > 0 || undefined;
    // They said there was no other device, and one has written since.
    const { only: said } = x;
    const only = said && foreign.some((r) => !(r.at <= (said[devOf(r)] ?? -1))) ? undefined : said;
    const askOnly = x.askOnly ?? (shared && !x.shared && !x.top && !x.n ? true : undefined);
    // Without an owner yet nobody can say whose number it is.
    const top = x.owner ? Math.max(x.top ?? 0, n) : x.top;
    return shared === x.shared && only === said && askOnly === x.askOnly && top === x.top
      ? x
      : { ...x, top, shared, only, askOnly };
  };
  const s = await readState(d.store);
  return change(s) === s ? s : updateState(d.store, change);
};
/** The newest copy, for a question about payments. Null: there is none. Throws when what came is no answer. */
const askCopy = async (d: Deps): Promise<{ all: Records; s: WalletBackupState; owner: string } | null> => {
  const { top = 0 } = await readState(d.store);
  const line = await lineFor(d);
  const c = await getCopy(line);
  if (c.n < top) throw new BackupError('older');
  if (!c.bundle) return null;
  const all = await openRecords(c.bundle, line.owner, c.n);
  const owner = line.owner.toPublicKey().toString();
  return { all, s: await noteCopy(d, owner, c.n, all), owner };
};
/** What a claim says: which device, in the person's words. Null: nobody's, or this device's own. */
const claimOf = (r: BackupRecord | undefined, s: WalletBackupState): string | null =>
  isLive(r) && isObject(r.v) && r.v.dev !== s.dev
    ? typeof r.v.name === 'string'
      ? r.v.name.slice(0, 40)
      : 'another device'
    : null;

export type Payment = { potId: string; subId?: string };
export type Elsewhere = { state: 'no' } | { state: 'unknown' } | { state: 'yes'; device: string };
/** Before Resume: whether the newest copy says another device has any of these running. Changes nothing. */
export const runningElsewhere = async (deps: BackupDeps, payments: readonly Payment[]): Promise<Elsewhere> => {
  const d = full(deps);
  if (!d.enabled) return { state: 'no' };
  const before = await readState(d.store);
  // No backup, so nothing here came from one; or it was deleted elsewhere, and nobody can say any more.
  if (!before.on) return { state: before.shared && before.deletedElsewhere ? 'unknown' : 'no' };
  if (!before.noticedAt) return { state: 'no' };
  try {
    const found = await askCopy(d);
    if (!found) return { state: mustWait(before) ? 'unknown' : 'no' };
    for (const p of payments) {
      const device = claimOf(found.all.get(runId(p)), found.s);
      if (device) return { state: 'yes', device };
    }
    return { state: 'no' };
  } catch {
    return { state: 'unknown' };
  }
};

/** A payment isn't kept waiting longer than this for one answer. */
const CHECK_MS = 8_000;
/**
 * 'unknown': no answer, and another device may be paying it. `ask`: that device says it runs this and nothing says this
 * one took it over since, though it runs here too. Only the person can say which one should.
 */
export type Taken = 'no' | 'yes' | 'unknown' | { ask: string };
/**
 * Before a payment this device makes by itself: whether another device took it over since. The later claim counts, not
 * just the name in the copy: this device may have taken it over itself and not have saved that yet.
 */
export const takenElsewhere = async (deps: BackupDeps, p: Required<Payment>, waitMs = CHECK_MS): Promise<Taken> => {
  const d = full(deps);
  if (!d.enabled) return 'no';
  const ids = [runId({ potId: p.potId }), runId(p)];
  let before: WalletBackupState;
  try {
    before = await readState(d.store);
  } catch {
    return 'unknown';
  }
  const noAnswer: Taken = mustWait(before) ? 'unknown' : 'no';
  if (!before.on) {
    // The person turned it off here: nothing to ask. Deleted elsewhere: who runs what was never heard, so they say it once.
    const lost = before.shared && before.deletedElsewhere && before.owner && !before.here?.[ids[1]];
    try {
      return lost && saidHere(before.owner!.key, ids[1]) ? { ask: 'another device' } : 'no';
    } catch {
      return 'unknown';
    }
  }
  if (!before.noticedAt) return 'no';
  const check = async (): Promise<Taken> => {
    await look(deps); // dates a Resume tapped just now
    const found = await askCopy(d);
    if (!found) return noAnswer;
    const { all, s, owner } = found;
    let ask: string | null = null;
    for (const id of ids) {
      const r = all.get(id);
      const device = claimOf(r, s);
      if (!r || !device) continue;
      const here = saidHere(owner, id);
      if (!here || here.dev !== s.dev) ask = device;
      else if (isNewer(r, { ...r, ...here })) return 'yes';
    }
    return ask ? { ask } : 'no';
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Taken>((r) => (timer = setTimeout(() => r(noAnswer), waitMs)));
  return Promise.race([check().catch(() => noAnswer), late]).finally(() => clearTimeout(timer));
};

/**
 * "Is this your only device?", asked once where the first copy had things from another one: after a reinstall that is this
 * device as it was. No: as before. Yes needs the newest copy, to know what counts as later. Rejects when it can't be read.
 */
export const answerOnly = async (deps: BackupDeps, yes: boolean): Promise<void> => {
  const d = full(deps);
  if (!d.enabled) return;
  if (!yes) {
    await updateState(d.store, (s) => ({ ...s, askOnly: undefined, only: undefined }));
    return;
  }
  let found: Awaited<ReturnType<typeof askCopy>>;
  try {
    found = await askCopy(d);
  } catch (e) {
    throw new BackupError(codeOf(e));
  }
  await updateState(d.store, (s) => {
    if (found && s.owner?.key !== found.owner) return s;
    const only: Record<string, number> = {};
    for (const r of found?.all.values() ?? [])
      if (isForeign(r, s)) only[devOf(r)] = Math.max(only[devOf(r)] ?? 0, r.at);
    return { ...s, askOnly: undefined, only };
  });
};

/** The person's word that this device runs these. The others hear of it from the next copy, and before they pay. */
export const runHere = async (deps: BackupDeps, payments: readonly Payment[]): Promise<void> => {
  const d = full(deps);
  if (!d.enabled) return;
  const ids = payments.map(runId);
  const s = await readState(d.store);
  if (!s.on) {
    await updateState(d.store, (x) => ({
      ...x,
      here: { ...x.here, ...Object.fromEntries(ids.map((id) => [id, true as const])) },
    }));
    return;
  }
  // The first time here there is nothing yet to set this device's word against.
  if (!s.owner || ids.some((id) => !saidHere(s.owner!.key, id))) await backUpNow(deps);
  const { owner } = await readState(d.store);
  if (!owner) throw new BackupError('storage');
  claimHere(owner.key, ids);
  looked = null;
  await look(deps);
  await backUpNow(deps).catch(() => undefined); // tried again by itself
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
      ...(s.owner && !o.accounts[s.owner.address] ? { ...NEW_OWNER, owner: undefined } : {}),
      n: null,
      problem: null,
      offBecause: null,
      deletedElsewhere: null,
      here: undefined,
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
    await updateState(d.store, (s) => ({
      ...off(s),
      offBecause: o.deleteSaved ? 'deleted' : null,
      deletedElsewhere: null,
      // Nothing is left there that a lower number could be older than.
      ...(o.deleteSaved ? { top: undefined } : {}),
    }));
  });
};

/** The owner's key, switch on or off: to list the copies, or delete them. */
const lineFor = async (d: Deps, address?: string): Promise<Line> => {
  const o = await openStorage(d.store, { usbOk: true });
  if (address && !o.accounts[address]) throw new BackupError('owner-missing');
  const { identityWif } = await openKeys(o, address ?? ownerOf(o, stateOf(o.storage.walletBackup)));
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
    const r = await run(d, { older: n });
    if (r.on) await updateState(d.store, (s) => ({ ...s, shrunk: null }));
    return r;
  });
};

/** The message on Home about what was left out was closed. */
export const toldKept = async (store: ChromeStorageService): Promise<void> => {
  await updateState(store, (s) => ({ ...s, keptTold: Object.keys(s.kept ?? {}) }));
};

/** The message on Home that the backup was deleted was closed. */
export const toldDeleted = async (store: ChromeStorageService): Promise<void> => {
  await updateState(store, (s) => ({ ...s, deletedElsewhere: s.deletedElsewhere && 'told' }));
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
  const s = await readState(d.store);
  // Later nobody here could: its key goes with it.
  if (s.olds?.some((x) => x.address === id)) await exclusive(() => dropOld(d, id));
  if (s.owner?.address === id) await turnOff(deps, { deleteSaved: true });
};
