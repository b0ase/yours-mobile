import { outsiderPin, type PinnedProtocol } from './pinnedProtocols';

/**
 * A site that isn't ours asks for the keys to a person's own documents (pinnedProtocols.ts `outsiders`). It gets one
 * full-page warning, never a line on the usual card, and never through a bundle, a trusted site or an earlier note:
 * this sits on the permissions manager's own request step, before any of those.
 *
 *   - Yes needs the person to type the site's address (pages/requests/OutsiderRequest.tsx). It is kept as an ordinary
 *     permission for that site and account, so it shows in Permissions, runs out as the others do and goes with
 *     Disconnect.
 *   - One warning per site per day. After it, whatever the answer was, the site is told no without asking.
 *   - A request that said not to ask (seekPermission: false) never gets here: the manager refuses it.
 *   - Until the wallet has a page to ask on, the answer is no.
 */
export const WARN_EVERY_MS = 24 * 60 * 60_000;

export type OutsiderAsk = (site: { originator: string; app: string; can: string }) => Promise<boolean>;
let ask: OutsiderAsk = async () => false;
export const setOutsiderAsk = (fn: OutsiderAsk) => void (ask = fn);

type GrantKey = {
  type: string;
  originator: string;
  privileged?: boolean;
  protocolLevel?: number;
  protocolName?: string;
  counterparty?: string;
};
type Grant = { key: GrantKey; expiry: number };
type Store = {
  findGrant(key: never): Promise<{ expiry: number } | undefined | null>;
  putGrant(grant: never): Promise<unknown>;
  listGrants(filter?: { type?: 'protocol' }): Promise<Grant[]>;
  deleteGrant(key: never): Promise<unknown>;
};
type Area = {
  get(k: string): Promise<Record<string, unknown>>;
  set(i: Record<string, unknown>): Promise<void>;
};
type Request = {
  type?: string;
  originator?: string;
  privileged?: boolean;
  protocolID?: unknown;
  counterparty?: string;
};

export const DENIED = 'Permission denied.';
const WARNED = (account: string) => `bwx-outsider-warned-v1:${account}`;
const SWEPT = (account: string) => `bwx-outsider-swept-v1:${account}`;

/** The site itself: a pairing's channel is left out, so pairing again doesn't bring a second warning. */
export const siteName = (originator: string) => originator.replace(/\.c[0-9a-f]{44}\.paired\.invalid(?=:|$)/, '');

const grantFor = (originator: string, [level, name]: readonly [number, string]): GrantKey => ({
  type: 'protocol',
  originator,
  privileged: false,
  protocolLevel: level,
  protocolName: name,
  counterparty: level === 1 ? '' : 'self',
});

/**
 * Permissions other sites were given for these names before the warning existed: taken back, once per account. Asked
 * again, such a site gets the warning. Returns how many went.
 */
export async function sweepOutsiderGrants(store: Store, area: Area, account: string, admin: string): Promise<number> {
  if ((await area.get(SWEPT(account)))[SWEPT(account)]) return 0;
  let n = 0;
  for (const { key } of await store.listGrants({ type: 'protocol' })) {
    if (key.type !== 'protocol' || key.originator === admin) continue;
    if (!outsiderPin([key.protocolLevel, key.protocolName], key.originator)) continue;
    await store.deleteGrant(key as never);
    n++;
  }
  await area.set({ [SWEPT(account)]: true });
  return n;
}

/** Install on the permissions manager innermost, so every other way of answering is outside it. */
export function guardOutsiders<T extends object>(
  manager: T,
  deps: {
    adminOriginator: string;
    account: string;
    store: Store;
    area: () => Area;
    expiry: () => number;
    now?: () => number;
  },
): T {
  const m = manager as T & {
    requestPermissionFlow?: (r: Request) => Promise<boolean>;
    enqueueAndFireEvent?: (r: Request, key: string) => Promise<boolean>;
    fetchManifestPermissions?: (originator: string) => Promise<Record<string, unknown>>;
    findProtocolToken?: (originator: string, privileged: boolean, protocolID: unknown, ...rest: unknown[]) => unknown;
  };
  const flow = m.requestPermissionFlow;
  const enqueue = m.enqueueAndFireEvent;
  const manifest = m.fetchManifestPermissions;
  const token = m.findProtocolToken;
  if (
    typeof token !== 'function' ||
    typeof flow !== 'function' ||
    typeof enqueue !== 'function' ||
    typeof manifest !== 'function'
  )
    throw new Error('guardOutsiders: the permissions manager is missing its request calls');
  const now = deps.now ?? Date.now;

  const holds = async (originator: string, p: readonly [number, string]) => {
    const g = await deps.store.findGrant(grantFor(originator, p) as never);
    return !!g && (g.expiry === 0 || g.expiry > Math.floor(now() / 1000));
  };

  const asking = new Map<string, Promise<boolean>>();
  const askOnce = (originator: string, pin: PinnedProtocol) => {
    const site = siteName(originator);
    const open = asking.get(site);
    if (open) return open;
    const run = (async () => {
      const at = WARNED(deps.account);
      const seen = { ...((await deps.area().get(at))[at] as Record<string, number> | undefined) };
      if (now() - (seen[site] ?? 0) < WARN_EVERY_MS) return false;
      for (const [k, t] of Object.entries(seen)) if (now() - t >= WARN_EVERY_MS) delete seen[k];
      // Noted before it is shown: closing the wallet instead of answering doesn't earn another one.
      await deps.area().set({ [at]: { ...seen, [site]: now() } });
      const { app, can, covers } = pin.outsiders!;
      if ((await ask({ originator, app, can })) !== true) return false;
      for (const p of covers)
        await deps.store.putGrant({
          key: grantFor(originator, p),
          expiry: deps.expiry(),
          grantedAt: now(),
          reason: `Allowed after a warning: this site isn’t ${app}`,
        } as never);
      return true;
    })().finally(() => asking.delete(site));
    asking.set(site, run);
    return run;
  };

  /** Null: not one of these, or let through before. Else the answer. */
  const decide = async (r: Request): Promise<true | null> => {
    if (r?.type !== 'protocol' || !r.originator || r.originator === deps.adminOriginator) return null;
    const pin = outsiderPin(r.protocolID, r.originator);
    if (!pin) return null;
    if (r.privileged) throw new Error(DENIED);
    if (await holds(r.originator, pin.protocolID)) return null;
    await askOnce(r.originator, pin);
    // What the warning covered is what counts, not that there was a yes: it may have been about names only.
    if (await holds(r.originator, pin.protocolID)) return r.counterparty && r.counterparty !== 'self' ? null : true;
    throw new Error(DENIED);
  };

  m.requestPermissionFlow = async (r) => (await decide(r)) ?? flow.call(manager, r);
  // A request that goes straight to the queue (a signature asked about every time, sharedKeySigning.ts).
  m.enqueueAndFireEvent = async (r, key) => {
    await decide(r);
    return enqueue.call(manager, r, key);
  };
  // Permissions once kept on chain (none are made now) don't stand in for the warning either.
  m.findProtocolToken = async (originator, privileged, protocolID, ...rest) =>
    outsiderPin(protocolID, originator) ? undefined : token.call(manager, originator, privileged, protocolID, ...rest);
  // A site's own list of what it wants on one card never carries these.
  m.fetchManifestPermissions = async (originator) => {
    const all = await manifest.call(manager, originator);
    const group = all?.groupPermissions as { protocolPermissions?: { protocolID?: unknown }[] } | null | undefined;
    const pact = all?.counterpartyPermissions as { protocols?: { protocolName?: unknown }[] } | null | undefined;
    return {
      ...all,
      ...(group?.protocolPermissions
        ? {
            groupPermissions: {
              ...group,
              protocolPermissions: group.protocolPermissions.filter((p) => !outsiderPin(p.protocolID, originator)),
            },
          }
        : {}),
      ...(pact?.protocols
        ? {
            counterpartyPermissions: {
              ...pact,
              protocols: pact.protocols.filter((p) => !outsiderPin([2, String(p.protocolName)], originator)),
            },
          }
        : {}),
    };
  };
  return manager;
}
