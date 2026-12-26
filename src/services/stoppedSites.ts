/**
 * Sites the user revoked, forgot or blocked, for the parts of the wallet the background can't reach. Subscriptions
 * live with the wallet page (mobile/pots/pots.ts), so the background leaves the site and the time here, and the page
 * cancels that site's subscriptions before it next pays anything (mobile/pots/stopSiteSubs.ts).
 */
import { siteKey } from './siteBlockGate';

export const STOPPED_SITES_KEY = 'bwxStoppedSites';
const MAX_SITES = 500;

type KV = {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
};

/** Site (hostname) → when it was last stopped (ms). */
export const readStoppedSites = async (kv: Pick<KV, 'get'>): Promise<Record<string, number>> => {
  const v = (await kv.get(STOPPED_SITES_KEY))[STOPPED_SITES_KEY];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number'));
};

let writing: Promise<unknown> = Promise.resolve();
export const noteStoppedSite = (kv: KV, originator: string, now = Date.now()): Promise<void> => {
  const run = writing.then(async () => {
    const all = { ...(await readStoppedSites(kv)), [siteKey(originator)]: now };
    const kept = Object.entries(all)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_SITES);
    await kv.set({ [STOPPED_SITES_KEY]: Object.fromEntries(kept) });
  });
  writing = run.catch(() => undefined);
  return run;
};
