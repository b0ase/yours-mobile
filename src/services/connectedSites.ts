/**
 * Which sites are connected now, for a site's button that closes the wallet (services/walletToggle.ts): this account
 * gave the site its identity key, and it hasn't disconnected or been silent for a day since (needsReconnect in
 * services/reconnectGate.ts, the caller's to ask). Kept here because the permission store can't be read while the wallet
 * is locked. Taken off by Forget, Block and any permission taken back; the site's next identity key puts it on again.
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
  constructor(private readonly store: () => Store) {}

  private change<T>(f: (all: Connected) => { all?: Connected; result: T }): Promise<T> {
    const run = this.queue.then(async () => {
      const raw = (await this.store().get(CONNECTED_SITES_KEY))[CONNECTED_SITES_KEY];
      const all: Connected = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw))
        for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') all[k] = v;
      const out = f(all);
      if (out.all) await this.store().set({ [CONNECTED_SITES_KEY]: out.all });
      return out.result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  /** It was given `account`'s identity key just now. */
  note(site: string, account: string): Promise<void> {
    return this.change((all) => {
      if (!site || !account || all[site] === account) return { result: undefined };
      const { [site]: _, ...rest } = all;
      return { all: Object.fromEntries([...Object.entries(rest), [site, account]].slice(-MAX)), result: undefined };
    });
  }
  forget(site: string): Promise<void> {
    return this.change((all) => {
      if (!(site in all)) return { result: undefined };
      const { [site]: _, ...rest } = all;
      return { all: rest, result: undefined };
    });
  }
  has(site: string, account: string): Promise<boolean> {
    return this.change((all) => ({ result: !!site && !!account && all[site] === account }));
  }
}
