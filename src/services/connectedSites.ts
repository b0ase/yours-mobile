import { sameSite, siteKey } from './siteBlockGate';
import { SITE_NEWS_KEY, withSiteNews } from './siteNews';

/**
 * Which sites are connected now, for a site's button that closes the wallet (services/walletToggle.ts): this account
 * gave the site its identity key, and it hasn't disconnected or been silent for a day since (needsReconnect in
 * services/reconnectGate.ts, the caller's to ask). Kept here because the permission store can't be read while the wallet
 * is locked. Taken off by Forget, Block and any permission taken back; the site's next identity key puts it on again.
 * Each time, the wallet's pages are told (services/siteNews.ts), so the site's look goes with it.
 */
export const CONNECTED_SITES_KEY = 'bwx.connectedSites';
const MAX = 500;
type Connected = Record<string, string>;

/** A stored permission to be told who the person is, that hasn't run out. */
export const isIdentityGrant = (g: { key?: unknown; expiry?: number }, now: number): boolean => {
  const key = g.key as { type?: string; protocolID?: [number, string] } | undefined;
  return (
    key?.type === 'protocol' && key.protocolID?.[1] === 'identity key retrieval' && (!g.expiry || g.expiry * 1000 > now)
  );
};

type Store = {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (o: Record<string, unknown>) => Promise<unknown>;
};

export class ConnectedSites {
  private queue: Promise<unknown> = Promise.resolve();
  /** Goes up each time a site is taken off, so an answer that was on its way then can't put it back. */
  private readonly taken = new Map<string, number>();
  constructor(private readonly store: () => Store) {}

  /** To be read before asking for the key, and given to `note` with the answer. */
  stamp(site: string): number {
    return this.taken.get(siteKey(site)) ?? 0;
  }

  private change<T>(
    f: (all: Connected) => { all?: Connected; news?: [site: string, is: 'off' | 'on']; result: T },
  ): Promise<T> {
    const run = this.queue.then(async () => {
      const raw = (await this.store().get(CONNECTED_SITES_KEY))[CONNECTED_SITES_KEY];
      const all: Connected = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw))
        for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') all[k] = v;
      const out = f(all);
      const news = out.news && withSiteNews((await this.store().get(SITE_NEWS_KEY))[SITE_NEWS_KEY], ...out.news);
      if (out.all || news)
        await this.store().set({
          ...(out.all ? { [CONNECTED_SITES_KEY]: out.all } : {}),
          ...(news ? { [SITE_NEWS_KEY]: news } : {}),
        });
      return out.result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  /** It was given `account`'s identity key just now. */
  note(site: string, account: string, stamp = this.stamp(site)): Promise<void> {
    return this.change((all) => {
      if (stamp !== this.stamp(site) || !site || !account || all[site] === account) return { result: undefined };
      const { [site]: _, ...rest } = all;
      return {
        all: Object.fromEntries([...Object.entries(rest), [site, account]].slice(-MAX)),
        news: [site, 'on'],
        result: undefined,
      };
    });
  }
  /** The person allowed it something, its identity key or not: its look may be worn again. */
  allowed(site: string, stamp = this.stamp(site)): Promise<void> {
    return this.change(() =>
      stamp === this.stamp(site) ? { news: [site, 'on'], result: undefined } : { result: undefined },
    );
  }
  /** However it is spelled, on any port: the same rule as taking its permissions away (siteBlockGate.ts sameSite). */
  forget(site: string): Promise<void> {
    this.taken.set(siteKey(site), this.stamp(site) + 1);
    return this.change((all) => {
      const rest = Object.entries(all).filter(([s]) => !sameSite(s, site));
      return {
        all: rest.length === Object.keys(all).length ? undefined : Object.fromEntries(rest),
        news: [site, 'off'],
        result: undefined,
      };
    });
  }
  has(site: string, account: string): Promise<boolean> {
    return this.change((all) => ({ result: !!site && !!account && all[site] === account }));
  }
}

/** Connected now, or not: anything that can't be read, and any site that isn't plainly open, is not. */
export const isConnectedNow = async (
  site: string,
  account: string,
  d: {
    sites: Pick<ConnectedSites, 'has' | 'note' | 'stamp'>;
    /** Block this site (siteBlockGate.ts readSiteBlock). */
    blockState: (site: string) => Promise<'blocked' | 'open' | 'unknown'>;
    /** Disconnected, or silent for a day (reconnectGate.ts). */
    needsReconnect: (site: string) => Promise<boolean>;
    /** It holds the permission to be told who the person is; false too while the wallet is locked. */
    holdsIdentity: (site: string) => Promise<boolean>;
  },
): Promise<boolean> => {
  try {
    if (!site || !account || (await d.blockState(site)) !== 'open' || (await d.needsReconnect(site))) return false;
    if (await d.sites.has(site, account)) return true;
    // Connected before this was kept.
    const stamp = d.sites.stamp(site);
    if (!(await d.holdsIdentity(site))) return false;
    await d.sites.note(site, account, stamp);
    return true;
  } catch {
    return false;
  }
};
