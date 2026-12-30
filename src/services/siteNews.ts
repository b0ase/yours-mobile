import { hostKey } from './permissionSite';

/**
 * The last thing that happened to each site's connection: 'off' when it is no longer connected (services/connectedSites.ts
 * forget), 'on' when it is again. Kept in chrome.storage.local, so every open wallet page hears it, and one that opens
 * later reads it: a site's look comes off by this (mobile/theme/connectSiteTheme.ts takeSiteNews). `n` counts up, so a
 * page knows which it has seen.
 */
export const SITE_NEWS_KEY = 'bwx.siteNews';
const MAX = 500;
export type SiteNews = { n: number; sites: Record<string, [number, 'off' | 'on']> };

/** What is stored, or nothing yet: anything that isn't news is left out. */
export const readSiteNews = (raw: unknown): SiteNews => {
  const { n, sites } = (raw ?? {}) as { n?: unknown; sites?: unknown };
  const out: SiteNews = { n: typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0, sites: {} };
  if (sites && typeof sites === 'object' && !Array.isArray(sites))
    for (const [k, v] of Object.entries(sites))
      if (Array.isArray(v) && typeof v[0] === 'number' && (v[1] === 'off' || v[1] === 'on'))
        out.sites[k] = [v[0], v[1]];
  return out;
};

/** With this added. Undefined when there is nothing to tell: a site is only back after it was gone. */
export const withSiteNews = (raw: unknown, site: string, is: 'off' | 'on'): SiteNews | undefined => {
  const news = readSiteNews(raw);
  const key = hostKey(site);
  if (!key || (is === 'on' && news.sites[key]?.[1] !== 'off')) return undefined;
  const { [key]: _, ...rest } = news.sites;
  const n = news.n + 1;
  return {
    n,
    sites: Object.fromEntries(
      [...Object.entries(rest), [key, [n, is]] as [string, [number, 'off' | 'on']]].slice(-MAX),
    ),
  };
};

/** No longer connected, and not let in again since. */
export const siteIsOff = (raw: unknown, site: string): boolean => readSiteNews(raw).sites[hostKey(site)]?.[1] === 'off';
