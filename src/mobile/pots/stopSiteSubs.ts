/**
 * Revoke all, Forget site and Block this site end the site's subscriptions too (services/stoppedSites.ts). Only ones
 * made before the site was stopped: a subscription the user approves later is a new one.
 */
import { readStoppedSites, writeSubscribedSites } from '../../services/stoppedSites';
import { sameSite, siteKey } from '../../services/siteBlockGate';
import { cancelSub, listSubs, type Subscription } from './pots';

const running = (s: Subscription) => s.status === 'active' || s.status === 'lowFunds' || s.status === 'paused';

/** The site's subscriptions that can still charge. */
export const siteSubs = (site: string): Subscription[] =>
  listSubs().filter((s) => running(s) && sameSite(s.payee.origin, site));

/** For a "revoke this site?" question: says that its subscriptions stop too. Empty when it has none. */
export const siteSubsLine = (site: string): string => {
  const n = siteSubs(site).length;
  return !n ? '' : n === 1 ? ' Its subscription stops too.' : ` Its ${n} subscriptions stop too.`;
};

/** The Block button on a sheet: says so when the site has subscriptions, which end with the block. */
export const blockSiteLabel = (subs: number): string =>
  !subs ? 'Block this site' : `Block and stop its subscription${subs === 1 ? '' : 's'}`;

/** Keep each site's count where the sheets can read it (services/stoppedSites.ts). */
export const noteSubscribedSites = (kv: Parameters<typeof writeSubscribedSites>[0]): Promise<void> => {
  const counts: Record<string, number> = {};
  for (const s of listSubs().filter(running))
    if (s.payee.origin) counts[siteKey(s.payee.origin)] = (counts[siteKey(s.payee.origin)] ?? 0) + 1;
  return writeSubscribedSites(kv, counts);
};

/** Cancel what stopped sites still had running. Returns those cancelled. Throws when the list can't be read. */
export async function applyStoppedSites(kv: Parameters<typeof readStoppedSites>[0]): Promise<Subscription[]> {
  const stopped = Object.entries(await readStoppedSites(kv));
  if (!stopped.length) return [];
  const gone = listSubs().filter(
    (s) => running(s) && stopped.some(([site, at]) => s.start <= at && sameSite(s.payee.origin, site)),
  );
  for (const s of gone) cancelSub(s.id);
  return gone;
}
