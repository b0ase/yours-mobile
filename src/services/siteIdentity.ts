/**
 * Your identity, and keys for one site only (docs/SITE-IDENTITY.md; RB, 14 Dec 2026).
 *
 * 1. Never fake. A site that asks for the identity key (BRC-100 getPublicKey with identityKey: true) gets the real one
 *    or a refusal. Nothing here ever hands back a different key in its place (Craig Wright, 5 Dec 2026: "Do not silently
 *    substitute a derived public key where the other party expects the BRC-100 master identity").
 * 2. Ask before sharing with a new site. On a third-party site that is new on this device, the identity line on the
 *    sheet says what sharing means, in plain words (newSiteIdentityLine). It is pre-ticked, so an ordinary sign-in is one
 *    tap, and it can be unticked: then the request gets the normal BRC-100 denial and the choice is kept, so later
 *    identity requests from that site are refused without a sheet until Revoke all for the site clears it. Family sites
 *    and every site already used on this device see the sheet exactly as before.
 * 3. A key for one site only, when the site asks for it openly (SITE_KEY_PROTOCOL, enforced by siteKeys.ts).
 *
 * Pure: background.ts reads and writes the records in chrome.storage.local.
 */

import { isFamilyHost } from './frameAccess';
import { permissionSite } from './permissionSite';
import { parseReconnectState } from './reconnectGate';

/**
 * The negotiated site-only key (docs/SITE-IDENTITY.md): level 2, counterparty 'self', keyID = the caller's own host.
 * The wallet refuses any other keyID, so one site can never derive, see or use another site's key.
 */
export const SITE_KEY_PROTOCOL = [2, 'site identity key'] as const;

/** The SDK derives from the name trimmed and lower-cased (KeyDeriver), so every spelling of it is this protocol. */
export const isSiteKeyProtocolName = (name: unknown): boolean =>
  typeof name === 'string' && name.trim().toLowerCase() === SITE_KEY_PROTOCOL[1];

/** A protocolID naming the site-only key, at any level (only level 2 is allowed: siteKeys.ts). */
export const isSiteKeyProtocol = (protocolID: unknown): boolean =>
  Array.isArray(protocolID) && protocolID.length === 2 && isSiteKeyProtocolName(protocolID[1]);

/** The sheet line for the identity key on a third-party site that is new on this device. */
export const newSiteIdentityLine = (host: string): string =>
  `Share your identity with ${host}. Sites that have it can recognise you across each other`;

/** The sheet line for the site-only key. */
export const siteKeyLine = (host: string): string =>
  `Use a key made only for ${host}. Other sites can't use it to recognise you`;

export type IdentityChoice = 'shared' | 'declined';
/** known: ask as before. new: the plain-words identity line. declined: refused without a sheet. */
export type IdentityStatus = 'known' | 'new' | 'declined';

/** Device-wide: which sites were used before this feature first ran (taken once). */
export const SITE_IDENTITY_SEED_KEY = 'bwx.siteIdentitySeed';
/** Per account: the choice made on a new site's identity line (account → site → choice). */
export const SITE_IDENTITY_CHOICES_KEY = 'bwx.siteIdentityChoices';

export interface SiteIdentitySeed {
  /** When the seed was taken (ms). Anything first seen or granted before it counts as already used. */
  since: number;
  /** Sites used on this device before `since` (identitySite form). */
  hosts: string[];
}

export type SiteIdentityChoices = Record<string, Record<string, IdentityChoice>>;

/** The key a site's choice is kept under: the permissions manager's own site key (hostname, lower case, no port). */
export const identitySite = (originator: string): string => permissionSite(originator);

const FAMILY_DOMAINS = ['bwalletx.com', 'bchatx.com'];
const FAMILY_EXACT = ['bitcoinchat.online', 'www.bitcoinchat.online', 'localhost', '127.0.0.1', '[::1]'];

/**
 * Our own sites: bwalletx.com and bchatx.com with every subdomain, the b*X theme sites and tokenblaster.lol
 * (frameAccess.ts isFamilyHost), bitcoinchat.online, and localhost for development. They never get the new question.
 */
export const isFamilyIdentitySite = (originator: string): boolean => {
  const h = identitySite(originator);
  if (!h) return false;
  if (FAMILY_EXACT.includes(h)) return true;
  if (FAMILY_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`))) return true;
  return isFamilyHost(h);
};

const MAX_SEED_HOSTS = 2000;

/**
 * The one-time seed: every site this device used before `since`, from the connection log (bwxConnectionLog, first seen
 * before it), the reconnect records (bwx.reconnectGate, seen or disconnected before it) and approved frame pairs
 * (bwxFramePairs, both sides). Existing permission grants are checked per account at ask time (grantedBefore).
 */
export const buildSeed = (
  since: number,
  sources: { connectionLog?: unknown; reconnect?: unknown; framePairs?: unknown },
): SiteIdentitySeed => {
  const hosts = new Set<string>();
  const add = (o: unknown) => {
    if (typeof o !== 'string') return;
    const h = identitySite(o);
    if (h) hosts.add(h);
  };
  const before = (t: unknown) => typeof t !== 'number' || !Number.isFinite(t) || t < since;
  const log = sources.connectionLog;
  if (log && typeof log === 'object' && !Array.isArray(log))
    for (const [host, e] of Object.entries(log as Record<string, unknown>))
      if (before((e as { firstSeen?: unknown } | null)?.firstSeen)) add(host);
  const r = parseReconnectState(sources.reconnect);
  for (const [host, t] of [...Object.entries(r.off), ...Object.entries(r.seen)]) if (t < since) add(host);
  if (Array.isArray(sources.framePairs))
    for (const k of sources.framePairs) if (typeof k === 'string') for (const side of k.split('|')) add(side);
  return { since, hosts: [...hosts].slice(0, MAX_SEED_HOSTS) };
};

export const parseSeed = (v: unknown): SiteIdentitySeed | null => {
  const o = v as { since?: unknown; hosts?: unknown } | null;
  if (!o || typeof o !== 'object' || typeof o.since !== 'number' || !Array.isArray(o.hosts)) return null;
  return { since: o.since, hosts: o.hosts.filter((h): h is string => typeof h === 'string') };
};

/** The account held a grant for this site from before the seed (a grant without a time is an old one). */
export const grantedBefore = (grants: readonly { grantedAt?: unknown }[], since: number): boolean =>
  grants.some((g) => typeof g.grantedAt !== 'number' || g.grantedAt < since);

const parseChoices = (v: unknown): SiteIdentityChoices => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: SiteIdentityChoices = {};
  for (const [account, sites] of Object.entries(v as Record<string, unknown>)) {
    if (!sites || typeof sites !== 'object' || Array.isArray(sites)) continue;
    const kept: Record<string, IdentityChoice> = {};
    for (const [site, c] of Object.entries(sites as Record<string, unknown>))
      if (c === 'shared' || c === 'declined') kept[site] = c;
    out[account] = kept;
  }
  return out;
};

export const choiceFor = (all: unknown, account: string, originator: string): IdentityChoice | undefined =>
  parseChoices(all)[account]?.[identitySite(originator)];

/** Records (or with null, forgets) one account's choice for a site. Returns the new record (pure). */
export const withChoice = (
  all: unknown,
  account: string,
  originator: string,
  choice: IdentityChoice | null,
): SiteIdentityChoices => {
  const next = parseChoices(all);
  const site = identitySite(originator);
  if (!account || !site) return next;
  const mine = { ...(next[account] ?? {}) };
  if (choice) mine[site] = choice;
  else delete mine[site];
  next[account] = mine;
  return next;
};

/** Revoke all for a site: its choice is forgotten for the given accounts, or for every account when none are named. */
export const forgetChoice = (all: unknown, originator: string, accounts?: readonly string[]): SiteIdentityChoices => {
  const next = parseChoices(all);
  const site = identitySite(originator);
  for (const account of accounts ?? Object.keys(next)) {
    if (!next[account]?.[site]) continue;
    const mine = { ...next[account] };
    delete mine[site];
    next[account] = mine;
  }
  return next;
};

/**
 * What an identity-key request from this site gets. Family sites, a site this account already shared with, a site in
 * the seed and a site with a grant from before the seed: as before ('known'). A site whose identity line was unticked:
 * 'declined' (refused without a sheet). Otherwise the plain-words line ('new'). No seed (it could not be read): 'new',
 * so the user is asked rather than told nothing.
 */
export const identityStatus = (o: {
  originator: string;
  choice?: IdentityChoice;
  seed: SiteIdentitySeed | null;
  hadOldGrant: boolean;
}): IdentityStatus => {
  if (isFamilyIdentitySite(o.originator)) return 'known';
  if (o.choice === 'declined') return 'declined';
  if (o.choice === 'shared') return 'known';
  if (o.seed?.hosts.includes(identitySite(o.originator))) return 'known';
  if (o.hadOldGrant) return 'known';
  return 'new';
};
