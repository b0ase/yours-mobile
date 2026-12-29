/**
 * Lines left unticked on a card the person allowed (owner, 27 Dec 2026): the same card does not come back on every page
 * load or call, and the choice stays visible and changeable.
 *
 * For each account and site, what was left unticked is kept here. When the site asks for the same thing again:
 *  - its call did not follow a tap on the page: refused with its own code, no card;
 *  - it followed a tap: asked again, on one card for that one thing, once the wait is over (it grows each time the
 *    person leaves it out again);
 *  - the wallet can't tell (a phone pairing, an app inside the wallet, an older page script): only the wait counts, a
 *    longer one.
 * Settings › Permissions lists every entry with "Let it ask again", and Revoke all forgets the site's entries.
 *
 * Whether a tap happened is used only to ask less often.
 *
 * Pure: services/leftOut.ts reads and writes the record.
 */
import {
  isCertificateCallRequest,
  isIdentityKeyRequest,
  isKeyLinkRequest,
  isOneUseRequest,
  isSignInRequest,
  type BundleRequest,
} from './permissionBundle';
import { permissionSite } from './permissionSite';

export const LEFT_UNTICKED_KEY = 'bwx.leftUnticked';

/** The wait before asking again after a tap: 1st, 2nd, later times. The first outlasts the tap that answered the sheet. */
export const WAIT_AFTER_TAP_MS = [15_000, 10 * 60_000, 60 * 60_000] as const;
/** The wait when the wallet can't tell whether the person tapped anything. */
export const WAIT_UNKNOWN_MS = [10 * 60_000, 60 * 60_000, 24 * 60 * 60_000] as const;
/** How long a call counts as following a tap. */
export const TAP_WINDOW_MS = 8_000;
const MAX_PER_SITE = 50;

export interface LeftUnticked {
  /** What was asked for (leftKey). */
  key: string;
  /** The line's words, as the card showed them. */
  text: string;
  /** When it was last left out (ms). */
  at: number;
  /** How many times. */
  times: number;
  /** The wallet's notice was shown for this many of them (leftOut.ts). */
  told?: number;
}
type Store = Record<string, Record<string, LeftUnticked[]>>;

/**
 * The same thing asked again has the same key, whatever its requestID. Undefined for what is never remembered here:
 * payments, one-signature requests, key links and certificate changes (each is its own act and asks every time),
 * sign-ins and the identity key (siteIdentity.ts), and the wallet's own lines.
 */
export const leftKey = (r: BundleRequest): string | undefined => {
  if (r.balanceRead) return 'read:balance';
  if (r.collectiblesRead) return 'read:collectibles';
  if (r.collectibleProof) return 'read:proof';
  if (r.mailRead) return 'read:mail';
  if (r.contactsRead) return 'read:contacts';
  if (r.callSession) return 'read:calls';
  if (r.type === 'spending' || r.reconnect || r.framePair || r.seal || r.contactSave) return undefined;
  if (isOneUseRequest(r) || isKeyLinkRequest(r) || isCertificateCallRequest(r)) return undefined;
  if (isIdentityKeyRequest(r) || isSignInRequest(r)) return undefined;
  const priv = r.privileged ? 'privileged:' : '';
  if (r.type === 'protocol' && Array.isArray(r.protocolID))
    return `${priv}protocol:${String(r.protocolID[0])}:${String(r.protocolID[1]).trim().toLowerCase()}:${r.counterparty ?? 'self'}`;
  if (r.type === 'basket' && r.basket) return `basket:${r.basket.trim().toLowerCase()}`;
  if (r.type === 'certificate' && r.certificate)
    return `${priv}certificate:${r.certificate.certType}:${r.certificate.verifier}:${[...r.certificate.fields].sort().join(',')}`;
  return undefined;
};

const parse = (v: unknown): Store => {
  const out: Store = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [account, sites] of Object.entries(v as Record<string, unknown>)) {
    if (!sites || typeof sites !== 'object' || Array.isArray(sites)) continue;
    out[account] = {};
    for (const [site, list] of Object.entries(sites as Record<string, unknown>))
      if (Array.isArray(list))
        out[account][site] = (list as (Partial<LeftUnticked> | null)[]).filter(
          (e): e is LeftUnticked =>
            typeof e?.key === 'string' &&
            typeof e.text === 'string' &&
            typeof e.at === 'number' &&
            typeof e.times === 'number',
        );
  }
  return out;
};

/** This account's entries, site by site. */
export const leftList = (all: unknown, account: string): { site: string; items: LeftUnticked[] }[] =>
  Object.entries(parse(all)[account] ?? {})
    .filter(([, items]) => items.length > 0)
    .map(([site, items]) => ({ site, items }))
    .sort((a, b) => a.site.localeCompare(b.site));

export const leftEntry = (
  all: unknown,
  account: string,
  originator: string,
  key: string | undefined,
): LeftUnticked | undefined =>
  key ? parse(all)[account]?.[permissionSite(originator)]?.find((e) => e.key === key) : undefined;

/** Records lines left unticked now. Returns the new record. */
export const withLeft = (
  all: unknown,
  account: string,
  originator: string,
  lines: readonly { key: string; text: string }[],
  now: number,
): Store => {
  const next = parse(all);
  const site = permissionSite(originator);
  if (!account || !site || lines.length === 0) return next;
  const mine = (next[account] ??= {});
  const keys = new Set(lines.map((l) => l.key));
  const before = mine[site] ?? [];
  mine[site] = [
    ...before.filter((e) => !keys.has(e.key)),
    ...lines.map((l) => ({ ...l, at: now, times: (before.find((e) => e.key === l.key)?.times ?? 0) + 1 })),
  ].slice(-MAX_PER_SITE);
  return next;
};

/**
 * A card that came back for one of these was refused again (Not now, or closed): the wait starts over and grows. `askedAt` is when that card was raised, so an answer that was already counted is not counted twice.
 */
export const refusedAgain = (
  all: unknown,
  account: string,
  originator: string,
  key: string | undefined,
  askedAt: number,
  now: number,
): Store => {
  const e = leftEntry(all, account, originator, key);
  return e && e.at < askedAt ? withLeft(all, account, originator, [{ key: e.key, text: e.text }], now) : parse(all);
};

/** A card that came back was left to expire: the wait starts over. Not counted, since it may never have been noticed. */
export const waitsAgain = (all: unknown, account: string, originator: string, key: string, now: number): Store => {
  const next = parse(all);
  const site = permissionSite(originator);
  const list = next[account]?.[site];
  if (list) next[account][site] = list.map((e) => (e.key === key ? { ...e, at: now } : e));
  return next;
};

/** Forgets entries: the given keys, or all of the site's. For every account when none is named. */
export const withoutLeft = (all: unknown, originator: string, account?: string, keys?: readonly string[]): Store => {
  const next = parse(all);
  const site = permissionSite(originator);
  for (const a of account === undefined ? Object.keys(next) : [account]) {
    const list = next[a]?.[site];
    if (!list) continue;
    const rest = keys ? list.filter((e) => !keys.includes(e.key)) : [];
    if (rest.length) next[a][site] = rest;
    else delete next[a][site];
  }
  return next;
};

/** Should the site's repeat of this request be refused without a sheet? `tapped`: undefined when it can't be told. */
export const staysLeftOut = (e: LeftUnticked, tapped: boolean | undefined, now: number): boolean => {
  if (tapped === false) return true;
  const waits = tapped ? WAIT_AFTER_TAP_MS : WAIT_UNKNOWN_MS;
  // A clock set back never keeps an entry waiting longer than its wait.
  return Math.abs(now - e.at) < waits[Math.min(Math.max(e.times, 1), waits.length) - 1];
};

/** The notice for this entry was shown: not again until it is left out once more. */
export const noticed = (all: unknown, account: string, originator: string, key: string): Store => {
  const next = parse(all);
  const list = next[account]?.[permissionSite(originator)];
  if (list) next[account][permissionSite(originator)] = list.map((e) => (e.key === key ? { ...e, told: e.times } : e));
  return next;
};

/**
 * Which sites' calls followed a tap on the page, as their page scripts said. Time a card of ours was open does not
 * count: a person reading it has not stopped asking for what they tapped.
 */
export class SiteTaps {
  private readonly sites = new Map<
    string,
    { tapAt?: number; said: boolean | undefined; cards: number; since: number }
  >();
  constructor(private readonly now: () => number = Date.now) {}

  private of(originator: string) {
    const site = permissionSite(originator);
    let s = this.sites.get(site);
    if (!s) this.sites.set(site, (s = { said: undefined, cards: 0, since: 0 }));
    return s;
  }

  /** One call from a site. `tap` is what its page script sent: undefined when it sent nothing. */
  note(originator: string | undefined, tap: unknown): void {
    if (!originator) return;
    const s = this.of(originator);
    s.said = typeof tap === 'boolean' ? tap : undefined;
    if (tap === true) {
      s.tapAt = this.now();
      s.since = this.now();
    }
  }

  /** A card for this site opened. Call what it returns when that card is settled. */
  cardOpen(originator: string): () => void {
    const s = this.of(originator);
    if (s.cards++ === 0) s.since = this.now();
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      if (--s.cards === 0 && s.tapAt !== undefined) s.tapAt += this.now() - s.since;
    };
  }

  /** true: this site's latest call followed a tap. undefined: the wallet can't tell. */
  recent(originator: string): boolean | undefined {
    const s = this.sites.get(permissionSite(originator));
    if (!s) return undefined;
    if (s.tapAt !== undefined && (s.cards > 0 ? s.since : this.now()) - s.tapAt < TAP_WINDOW_MS) return true;
    return s.said === undefined ? undefined : false;
  }
}
