import { normalizeOriginator, permissionKeyToString } from '@1sat/wallet';
import { AllowedByHand, type HandArea } from './allowedByHand';
import { inTurn } from './inTurn';
import { claimedApp, pinnedProtocol, pinStanding, type PinnedProtocol } from './pinnedProtocols';

/**
 * Who may get the keys to a person's own documents (pinnedProtocols.ts `outsiders`), and how they are asked.
 *
 * Our own app, and the browser says so: the usual card. Nothing here applies.
 *
 * Another site: one full-page warning, never a line on the usual card, and never through a bundle, a trusted site or an
 * earlier note: this sits on the permissions manager's own request step, before any of those.
 *   - Yes needs the person to type the site's address (pages/requests/OutsiderRequest.tsx). It is kept as an ordinary
 *     permission for that site and account, so it shows in Permissions, runs out as the others do and goes with
 *     Disconnect.
 *   - One warning per site per day, counted once its page is really on screen. After it, whatever the answer was, the site is told no without asking.
 *   - A request that said not to ask (seekPermission: false) never gets here: the manager refuses it.
 *   - Until the wallet has a page to ask on, the answer is no.
 *
 * A pairing that says it is our own app and can't prove it (`claimed`): one line on the usual card, that says so.
 *   - It counts only when the person ticked that line (`byHand`). Any other way of answering is refused here, whichever
 *     part of the wallet it came from.
 *   - The permission is the pairing's own, never the name's: another pairing with the same name starts with nothing. It
 *     ends with the pairing, or after CLAIMED_DAYS.
 *   - The first document it opens is mentioned, once.
 *
 * How a permission was given is kept by the wallet itself (allowedByHand.ts), never read from the permission's words:
 * a site supplies those. One with no such record doesn't count, and is taken away.
 */
export const WARN_EVERY_MS = 24 * 60 * 60_000;
export const CLAIMED_DAYS = 7;

/** Calls `shown` once the page is in front of the person. Throws when it can't be shown. */
export type OutsiderAsk = (
  site: { originator: string; app: string; can: string },
  shown: () => void,
) => Promise<boolean>;
let ask: OutsiderAsk = async () => false;
export const setOutsiderAsk = (fn: OutsiderAsk) => void (ask = fn);

/** A pairing that says it is one of our apps opened its first document. */
/** Done when it is written down: until then it isn't counted as said. */
export type OpenedNotice = (o: { account: string; originator: string; app: string; what: string }) => Promise<void>;
let opened: OpenedNotice = async () => {
  throw new Error('nowhere to write it yet');
};
export const setOpenedNotice = (fn: OpenedNotice) => void (opened = fn);

/**
 * Requests whose line the person ticked, while their answer is being given. The manager uses its request ids again, so
 * a tick is good for one permission and is gone when the answer is done.
 */
const ticked = new Map<string, Set<symbol>>();
const untick = (id: string, mark?: symbol): boolean => {
  const marks = ticked.get(id);
  const one = mark ?? marks?.values().next().value;
  const had = !!one && !!marks?.delete(one);
  if (marks && !marks.size) ticked.delete(id);
  return had;
};
export async function byHand<T>(requestIDs: readonly string[], answer: () => Promise<T>): Promise<T> {
  const mark = Symbol('ticked');
  for (const id of requestIDs) ticked.set(id, (ticked.get(id) ?? new Set()).add(mark));
  try {
    return await answer();
  } finally {
    for (const id of requestIDs) untick(id, mark);
  }
}

/** Warnings on screen now, and those of today that couldn't be written down, by account and site. */
const asking = new Map<string, Promise<boolean>>();
const unwritten = new Map<string, number>();

type GrantKey = {
  type: string;
  originator: string;
  privileged?: boolean;
  protocolLevel?: number;
  protocolName?: string;
  counterparty?: string;
};
type Grant = { key: GrantKey; expiry: number; grantedAt: number };
type Store = {
  findGrant(key: never): Promise<unknown>;
  putGrant(grant: never): Promise<unknown>;
  listGrants(filter?: { type?: 'protocol' }): Promise<Grant[]>;
  deleteGrant(key: never): Promise<unknown>;
  deleteAllForOriginator(originator: string): Promise<unknown>;
};
type Request = {
  type?: string;
  originator?: string;
  privileged?: boolean;
  protocolID?: unknown;
  counterparty?: string;
};

export const DENIED = 'Permission denied.';
const denied = () => Object.assign(new Error(DENIED), { code: 'ERR_PERMISSION_DENIED' });
const WARNED = (account: string) => `bwx-outsider-warned-v1:${account}`;
/** v2: also what v1 left, permissions under another counterparty, spelling or keyring. */
const SWEPT = (account: string) => `bwx-outsider-swept-v2:${account}`;

/** The site itself: a pairing's channel is left out, so pairing again doesn't bring a second warning. */
export const siteName = (originator: string) => originator.replace(/\.c[0-9a-f]{44}\.paired\.invalid(?=:|$)/, '');

const idOf = (key: GrantKey) => permissionKeyToString(key as never);
/** The key as the permissions manager builds it for a person's own use. */
const keyFor = (originator: string, [level, name]: readonly [number, string]): GrantKey => ({
  type: 'protocol',
  originator: normalizeOriginator(originator),
  privileged: false,
  protocolLevel: level,
  protocolName: name,
  counterparty: level === 1 ? '' : 'self',
});
/** Keys to documents, asked for by somebody who isn't known to be the app they belong to. */
const watched = (protocolID: unknown, originator: string) => {
  const standing = pinnedProtocol(protocolID)?.outsiders && pinStanding(protocolID, originator);
  return standing === 'claimed' || standing === 'other' ? standing : null;
};

/** Every permission like that, whatever its counterparty, spelling or keyring, that the person didn't give by hand. */
const strays = (all: Grant[], kept: Record<string, number>, admin: string, originator?: string) =>
  all.filter(({ key, grantedAt }) => {
    if (key.type !== 'protocol' || key.originator === admin) return false;
    const site = normalizeOriginator(key.originator);
    if (originator !== undefined && site !== originator) return false;
    return !!watched([key.protocolLevel, key.protocolName], site) && kept[idOf(key)] !== grantedAt;
  });

/**
 * Permissions given for these names before the wallet asked this way: taken back, once per account. Asked again, the
 * site gets the warning, or its line on the card. Returns how many went.
 */
export async function sweepOutsiderGrants(store: Store, area: HandArea, account: string, admin: string) {
  if ((await area.get(SWEPT(account)))[SWEPT(account)]) return 0;
  const kept = await new AllowedByHand(account, () => area).load().catch(() => ({}));
  const gone = strays(await store.listGrants({ type: 'protocol' }), kept, admin);
  for (const { key } of gone) await store.deleteGrant(key as never);
  await area.set({ [SWEPT(account)]: true });
  return gone.length;
}

/** Install on the permissions manager innermost, so every other way of answering is outside it. */
export function guardOutsiders<T extends object>(
  manager: T,
  deps: {
    adminOriginator: string;
    account: string;
    store: Store;
    area: () => HandArea;
    expiry: () => number;
    now?: () => number;
  },
): T {
  type Fn = (args: unknown, originator?: string) => Promise<unknown>;
  const m = manager as T & {
    requestPermissionFlow?: (r: Request) => Promise<boolean>;
    enqueueAndFireEvent?: (r: Request, key: string) => Promise<boolean>;
    fetchManifestPermissions?: (originator: string) => Promise<Record<string, unknown>>;
    ensureProtocolPermission?: (a: Request) => Promise<boolean>;
    findProtocolToken?: (originator: string, privileged: boolean, protocolID: unknown, ...rest: unknown[]) => unknown;
    grantPermission?: (p: { requestID: string; expiry?: number; ephemeral?: boolean }) => Promise<unknown>;
    denyPermission?: (requestID: string) => Promise<unknown>;
    pendingSingle?: Map<string, Request>;
    decrypt?: Fn;
  };
  const {
    requestPermissionFlow: flow,
    enqueueAndFireEvent: enqueue,
    fetchManifestPermissions: manifest,
    findProtocolToken: token,
    ensureProtocolPermission: ensure,
    grantPermission: grant,
    denyPermission: deny,
    decrypt,
  } = m;
  if (!token || !flow || !enqueue || !manifest || !ensure || !grant || !deny || !decrypt || !m.pendingSingle)
    throw new Error('guardOutsiders: the permissions manager is missing its request calls');
  const now = deps.now ?? Date.now;
  const seconds = () => Math.floor(now() / 1000);
  const { store } = deps;
  const hand = new AllowedByHand(deps.account, deps.area);

  // The record of a permission goes with the permission, however it ends.
  const deleteGrant = store.deleteGrant;
  const deleteAll = store.deleteAllForOriginator;
  const forget = (gone: (key: string) => boolean) =>
    hand.drop(gone).catch(() => console.warn('[outsiderWarning] an ended permission is still on record'));
  store.deleteGrant = async (key) => {
    await deleteGrant.call(store, key);
    if (watched([(key as GrantKey).protocolLevel, (key as GrantKey).protocolName], (key as GrantKey).originator))
      await forget((k) => k === idOf(key));
  };
  store.deleteAllForOriginator = async (originator) => {
    const n = await deleteAll.call(store, originator);
    await forget((k) => k.startsWith(`proto:${normalizeOriginator(originator)}:`));
    return n;
  };

  const siteOf = (r: { originator?: string }) =>
    r?.originator && r.originator !== deps.adminOriginator ? normalizeOriginator(r.originator) : '';
  /** Only the person's own use of the everyday keys can be allowed. Level 1 keys have no counterparty. */
  const forSelf = (r: Request) =>
    !r.privileged && ((r.protocolID as [number])?.[0] === 1 || !r.counterparty || r.counterparty === 'self');

  const holds = async (site: string, p: readonly [number, string]) => {
    const key = keyFor(site, p);
    const g = (await store.findGrant(key as never)) as Grant | null | undefined;
    if (!g || (g.expiry !== 0 && g.expiry <= seconds())) return false;
    // Unreadable is not known, and not known is no.
    const kept = await hand.load().catch(() => null);
    return !!kept && kept[idOf(key)] === g.grantedAt;
  };
  /** On record first: a permission without its record is taken away again, a record without its permission is nothing. */
  const keep = async (site: string, covers: PinnedProtocol['protocolID'][], expiry: number, reason: string) => {
    const at = now();
    const keys = covers.map((p) => keyFor(site, p));
    await hand.keep(keys.map(idOf), at);
    for (const key of keys) await store.putGrant({ key, expiry, grantedAt: at, reason } as never);
  };

  const askOnce = (originator: string, pin: PinnedProtocol) => {
    const site = siteName(originator);
    const at = WARNED(deps.account);
    const mine = `${at} ${site}`;
    const open = asking.get(mine);
    if (open) return open;
    const run = (async () => {
      const read = async () => ({ ...((await deps.area().get(at))[at] as Record<string, number> | undefined) });
      const seen = await inTurn(at, read).catch(() => null);
      if (!seen || now() - Math.max(seen[site] ?? 0, unwritten.get(mine) ?? 0) < WARN_EVERY_MS) return false;
      // Counted when it is on screen, before any answer: closing the wallet instead doesn't earn another one, and a
      // page that never came up doesn't use up the day.
      let counted: Promise<void> | undefined;
      const count = () => {
        // First here, so it holds while the wallet is open even if it can't be written down.
        if (!counted) unwritten.set(mine, now());
        return (counted ??= inTurn(at, async () => {
          // Read again: another site's warning may have been counted while this one was on screen.
          const all = await read();
          for (const [k, t] of Object.entries(all)) if (now() - t >= WARN_EVERY_MS) delete all[k];
          await deps.area().set({ [at]: { ...all, [site]: now() } });
        }).then(() => void unwritten.delete(mine)));
      };
      const { app, can, covers } = pin.outsiders!;
      const yes = await ask({ originator, app, can }, () => void count().catch(() => undefined));
      if (yes !== true) return false;
      try {
        await count();
        await keep(originator, [...covers], deps.expiry(), `Allowed after a warning: this site isn’t ${app}`);
        return true;
      } catch {
        return false; // it couldn't be written down
      }
    })().finally(() => asking.delete(mine));
    asking.set(mine, run);
    return run;
  };

  /** True: let through before, or just now. Null: not for here, or a line on the usual card. Else it throws. */
  const decide = async (r: Request): Promise<true | null> => {
    const site = r?.type === 'protocol' ? siteOf(r) : '';
    const standing = site && watched(r.protocolID, site);
    if (!standing) return null;
    if (!forSelf(r)) throw denied();
    const pin = pinnedProtocol(r.protocolID)!;
    if (await holds(site, pin.protocolID)) return true;
    if (standing === 'claimed') return null;
    await askOnce(site, pin);
    // What the warning covered is what counts, not that there was a yes: it may have been about names only.
    if (await holds(site, pin.protocolID)) return true;
    throw denied();
  };

  // The manager looks at what is kept before it asks anybody, so what doesn't count here is taken away first.
  m.ensureProtocolPermission = async (a) => {
    const site = siteOf(a);
    if (site && watched(a.protocolID, site)) {
      const kept = await hand.load().catch(() => null);
      if (!kept) throw denied();
      for (const { key } of strays(await store.listGrants({ type: 'protocol' }), kept, deps.adminOriginator, site))
        await store.deleteGrant(key as never);
    }
    return ensure.call(manager, a);
  };
  m.requestPermissionFlow = async (r) => (await decide(r)) ?? flow.call(manager, r);
  // A request that goes straight to the queue (a signature asked about every time, sharedKeySigning.ts).
  m.enqueueAndFireEvent = async (r, key) => {
    await decide(r);
    return enqueue.call(manager, r, key);
  };

  m.grantPermission = async (p) => {
    const r = m.pendingSingle!.get(p?.requestID);
    const site = r?.type === 'protocol' ? siteOf(r) : '';
    if (!r || !site || !watched(r.protocolID, site)) return grant.call(manager, p);
    // Allowed before, by the warning or by hand, and asked again because this call always asks: this once, nothing kept.
    if (forSelf(r) && (await holds(site, pinnedProtocol(r.protocolID)!.protocolID))) {
      m.pendingSingle!.delete(p.requestID);
      return grant.call(manager, { ...p, ephemeral: true });
    }
    const app = claimedApp(r.protocolID, site);
    const byThem = untick(p.requestID);
    if (!app || !byThem || !forSelf(r)) {
      await deny.call(manager, p.requestID).catch(() => undefined);
      throw denied();
    }
    if (p.ephemeral !== true) {
      const most = seconds() + CLAIMED_DAYS * 24 * 3600;
      const until = p.expiry && p.expiry > 0 ? Math.min(p.expiry, most) : most;
      try {
        await keep(site, [...app.covers], until, `It says it is ${app.app}, which can’t be checked`);
      } catch {
        await deny.call(manager, p.requestID).catch(() => undefined);
        throw denied();
      }
    }
    // Kept above, so the manager only lets the call go on.
    m.pendingSingle!.delete(p.requestID);
    return grant.call(manager, { ...p, ephemeral: true });
  };

  /** Pairings whose note is being written, or is known to be. */
  const told = new Set<string>();
  const sayOpened = async (site: string, app: string, what: string) => {
    if (told.has(site)) return;
    told.add(site);
    try {
      if (await hand.told(site)) return;
      // The note first, and only then that it was made: closing the wallet in between makes it twice, never not at all.
      await opened({ account: deps.account, originator: site, app, what });
      await hand.tell(site, now());
    } catch {
      told.delete(site); // the next document tries again
    }
  };
  m.decrypt = async (args, originator) => {
    const r = await decrypt.call(manager, args, originator);
    const protocolID = (args as Request)?.protocolID;
    const site = siteOf({ originator });
    const app = site ? claimedApp(protocolID, site) : undefined;
    const what = app && pinnedProtocol(protocolID)?.opens;
    if (app && what) void sayOpened(site, app.app, what);
    return r;
  };

  // Permissions once kept on chain (none are made now) don't stand in for asking either.
  m.findProtocolToken = async (originator, privileged, protocolID, ...rest) =>
    originator !== deps.adminOriginator && watched(protocolID, normalizeOriginator(originator))
      ? undefined
      : token.call(manager, originator, privileged, protocolID, ...rest);
  // A site's own list of what it wants on one card never carries these.
  m.fetchManifestPermissions = async (originator) => {
    const all = await manifest.call(manager, originator);
    const site = normalizeOriginator(originator);
    const group = all?.groupPermissions as { protocolPermissions?: { protocolID?: unknown }[] } | null | undefined;
    const pact = all?.counterpartyPermissions as { protocols?: { protocolName?: unknown }[] } | null | undefined;
    return {
      ...all,
      ...(group?.protocolPermissions
        ? {
            groupPermissions: {
              ...group,
              protocolPermissions: group.protocolPermissions.filter((p) => !watched(p.protocolID, site)),
            },
          }
        : {}),
      ...(pact?.protocols
        ? {
            counterpartyPermissions: {
              ...pact,
              protocols: pact.protocols.filter((p) => !watched([2, String(p.protocolName)], site)),
            },
          }
        : {}),
    };
  };
  return manager;
}
