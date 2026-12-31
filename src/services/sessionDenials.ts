/**
 * Fewer prompts before play (TokenBlaster Assault playtest, 25 Oct 2026: five sheets before the game started).
 *
 * 1. Basket read denials, remembered for the browser session. A site that lists a basket the user said No to
 *    (listOutputs on "ordinals", "ordnance"…) used to get a fresh sheet every time its window regained focus. Now
 *    the No stands, per site and per basket, until the browser session ends (chrome.storage.session). Nothing is
 *    stored for longer, and a No is never turned into a Yes: the site's call is refused without a sheet.
 * 2. The site's manifest on its first identity-key request. The grouped (manifest.json) sheet used to open only
 *    from waitForAuthentication, so a site connecting with getPublicKey({ identityKey: true }) got one sheet per
 *    basket, label and protocol instead. Now its first identity-key request in a session shows the manifest as ONE
 *    sheet (docs/ONE-SHEET-PERMISSIONS.md); the manager asks only for what the site does not already hold.
 *
 * Pure apart from the injected store, so it can be unit tested.
 */

import { sameHost } from './permissionSite';

export const SESSION_DENIALS_KEY = 'bwx.basketReadDenials';
const MAX_KEYS = 500;

export type SessionStore = {
  load(): Promise<string[]>;
  save(keys: string[]): Promise<void>;
};

/** The host a site is tracked under: lower case, no scheme, path or default port. */
const site = (originator: string): string =>
  originator
    .trim()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/:443$/, '')
    .toLowerCase();

const keyFor = (originator: string, basket: string) => `${site(originator)}\n${basket.trim().toLowerCase()}`;

/** Read-only basket access: a listOutputs, nothing inserted or removed. */
export const isBasketRead = (r: { type?: string; basket?: unknown; usageType?: unknown }): boolean =>
  r.type === 'basket' && typeof r.basket === 'string' && r.basket.trim() !== '' && r.usageType === 'listing';

export class SessionBasketDenials {
  private keys = new Set<string>();
  private loaded: Promise<void> | undefined;

  constructor(private readonly store?: SessionStore) {}

  private ready(): Promise<void> {
    this.loaded ??= (this.store?.load() ?? Promise.resolve([]))
      .then((ks) => {
        for (const k of ks) if (typeof k === 'string') this.keys.add(k);
      })
      .catch(() => undefined);
    return this.loaded;
  }

  async has(originator: string | undefined, basket: unknown): Promise<boolean> {
    if (!originator || typeof basket !== 'string') return false;
    await this.ready();
    return this.keys.has(keyFor(originator, basket));
  }

  async add(originator: string | undefined, basket: unknown): Promise<void> {
    if (!originator || typeof basket !== 'string' || !basket.trim()) return;
    await this.ready();
    this.keys.add(keyFor(originator, basket));
    const all = [...this.keys].slice(-MAX_KEYS);
    this.keys = new Set(all);
    await this.store?.save(all).catch(() => undefined);
  }

  /** "Forget site" or a grant in Settings: the site may ask again. */
  async forget(originator: string): Promise<void> {
    await this.ready();
    // The whole host, whatever port each No was given on: Settings names a site without one.
    for (const k of [...this.keys]) if (sameHost(k.slice(0, k.indexOf('\n')), originator)) this.keys.delete(k);
    await this.store?.save([...this.keys]).catch(() => undefined);
  }
}

/** Whether a getPublicKey call should first show the site's manifest sheet. */
export const wantsManifestSheet = (
  params: { identityKey?: unknown } | undefined,
  originator: string | undefined,
  adminOriginator: string,
): originator is string => params?.identityKey === true && !!originator && originator !== adminOriginator;

/**
 * Shows a site's manifest sheet once per session. Calls that arrive while it is open wait for the same sheet; a
 * refusal is remembered for the session (the site's own requests still ask one by one, as they always did).
 */
export class ManifestOnce {
  private runs = new Map<string, Promise<void>>();

  run(originator: string, ask: () => Promise<unknown>): Promise<void> {
    const k = site(originator);
    let p = this.runs.get(k);
    if (!p) {
      p = ask().then(
        () => undefined,
        () => undefined,
      );
      this.runs.set(k, p);
    }
    return p;
  }

  /** The site's grants were removed (Forget site, Disconnect in Settings): its next connect may show it again. */
  forget(originator: string): void {
    this.runs.delete(site(originator));
  }
}

/**
 * How long a "Not now" to a one-signature request stands for that site (review of 1020b69c; 3 minutes, not 10, after
 * the review of fc614295: a real retry after a mistaken Not now must not be stuck for long, and a minutes-long pause
 * already ends a sheet loop: the site's next request a few minutes later is a single sheet, not a storm).
 */
export const ONCE_DENIAL_MS = 3 * 60_000;
/** The same for a team pass (services/teamPass.ts), which stands for hours: counted apart from one-signature requests. */
export const TEAM_DENIAL_MS = 10 * 60_000;
const TEAM = 'team:';
/**
 * Ending passes early is never held back by a No, but a site can't ask for ever: this many End cards that were not
 * allowed, inside TEAM_DENIAL_MS, and its next is refused without one.
 */
export const TEAM_END_TRIES = 3;
const TEAM_END = 'team-end:';
/**
 * And this many End cards for one site inside TEAM_DENIAL_MS, whatever the answers, so allowing them can't go on for
 * ever either. High enough to leave room for ending a stolen pass in several teams, one after another.
 */
export const TEAM_END_CARDS = 10;
const TEAM_END_CARD = 'team-end-card:';
/** What an End ends, as its text says (services/teamPass.ts TeamPassEnd). */
export type EndedPasses = {
  origin: string;
  team: string;
  browserKey: string | null;
  before: number | null;
  /** What it keeps: the hash in the text. */
  keep: string;
};
const TEAM_ENDED = 'team-ended:';
/** Later than any clock: gone when chrome.storage.session is, with the browser. */
const FOR_THE_SESSION = 8.64e15;
const endedTeam = (originator: string, account: string, e: { origin: string; team: string }): string =>
  `${TEAM_ENDED}${onceSiteKey(originator)}:${account} ${e.origin} ${e.team} `;
/** The whole effect of an End: whose, where, which passes and what is kept. For "all before", the time comes after it. */
const endedKey = (originator: string, account: string, e: EndedPasses): string =>
  `${endedTeam(originator, account, e)}${e.browserKey ?? 'before'} ${e.keep}${e.browserKey === null ? ' ' : ''}`;
/** A place in the cards-a-minute cap. */
export type SheetSlot = { readonly at: number };
/** chrome.storage.session key: survives the MV3 service worker restarting (about 30 s idle), not the browser session. */
export const ONCE_DENIALS_KEY = 'bwx.onceDenials';
/** Most one-signature sheets shown in any rolling minute, all sites together. More are refused without a sheet. */
export const ONCE_SHEETS_PER_MINUTE = 6;

/**
 * Hosting suffixes where every subdomain is a different owner's site (a free one each). A "Not now" there stays with
 * that one host, never the whole platform. Not the full public suffix list (none is bundled), so a suffix missing here
 * is grouped too broadly: siblings on it are refused for a few minutes, never allowed.
 */
const SHARED_HOSTING = [
  'vercel.app',
  'netlify.app',
  'github.io',
  'gitlab.io',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'appspot.com',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'replit.app',
  'repl.co',
  'glitch.me',
  'surge.sh',
  'deno.dev',
  'netlify.com',
  'azurewebsites.net',
  'cloudfront.net',
  'blogspot.com',
  'ngrok.io',
  'ngrok-free.app',
  'trycloudflare.com',
  'myshopify.com',
  'webflow.io',
  'neocities.org',
  // Whole host kept (below): buckets and services sit at different depths (bucket.s3.amazonaws.com,
  // bucket.s3.us-east-1.amazonaws.com, x.execute-api.eu-west-1.amazonaws.com).
  'amazonaws.com',
  'paired.invalid',
];

/** Shared-hosting suffixes whose hosts are each kept whole (phone pairings, AWS). */
const WHOLE_HOST = new Set(['paired.invalid', 'amazonaws.com']);

/**
 * Second-level public suffixes, where a registrable domain has three labels ("example.co.uk"). A short, hand-kept
 * subset of the public suffix list (none is bundled): the common commercial, organisation and network suffixes of
 * the larger country domains. A suffix missing here groups too broadly (example.xx.yy under xx.yy): siblings are
 * refused for a few minutes, never allowed (review of 276ee663: a rule "any 2-letter suffix after a short label"
 * let x.ev.io and y.ev.io rotate past a Not now).
 */
const SECOND_LEVEL = new Set([
  ...['co', 'org', 'me', 'ltd', 'plc', 'net', 'ac', 'gov', 'nhs', 'sch'].map((x) => `${x}.uk`),
  ...['com', 'net', 'org', 'edu', 'gov', 'asn', 'id'].map((x) => `${x}.au`),
  ...['co', 'net', 'org', 'ac', 'govt', 'school', 'geek', 'kiwi'].map((x) => `${x}.nz`),
  ...['co', 'ne', 'or', 'ac', 'go', 'ad', 'ed', 'gr', 'lg'].map((x) => `${x}.jp`),
  ...['co', 'or', 'ne', 'ac', 'go', 're'].map((x) => `${x}.kr`),
  ...['com', 'net', 'org', 'gov', 'edu'].flatMap((x) =>
    ['br', 'cn', 'hk', 'sg', 'tw', 'mx', 'ar', 'tr', 'my', 'ph', 'vn', 'pk', 'ng', 'eg', 'ua', 'sa', 'co', 'pe'].map(
      (cc) => `${x}.${cc}`,
    ),
  ),
  ...['co', 'net', 'org', 'firm', 'gen', 'ind', 'ac', 'gov', 'edu'].map((x) => `${x}.in`),
  ...['co', 'org', 'net', 'ac', 'gov', 'web'].map((x) => `${x}.za`),
  ...['co', 'org', 'net', 'ac', 'gov'].map((x) => `${x}.il`),
  ...['co', 'or', 'ac', 'go', 'in', 'mi', 'net'].map((x) => `${x}.th`),
  ...['co', 'or', 'ac', 'go', 'web', 'my'].map((x) => `${x}.id`),
  ...['co', 'or'].map((x) => `${x}.at`),
  ...['com', 'org', 'nom'].map((x) => `${x}.es`),
  ...['com', 'net', 'org'].map((x) => `${x}.pl`),
  'gov.ie',
  'co.ke',
  'or.ke',
]);

/**
 * The key a one-signature "Not now" is kept under: the site's registrable domain, so a site can't escape it by moving
 * to another subdomain of its own (a.evil.example, b.evil.example). Without a public suffix list: two labels, or three
 * under a known second-level suffix (SECOND_LEVEL: "example.co.uk"); a host on a shared-hosting suffix keeps its own
 * label under it (one.vercel.app), a phone pairing or an AWS host its full name; an IP address or a single label is
 * kept whole.
 */
export const onceSiteKey = (originator: string): string => {
  const host = site(originator).replace(/:\d+$/, '').replace(/\.$/, '');
  if (!host || /^\d+(\.\d+){3}$/.test(host) || host.startsWith('[')) return host;
  if (SHARED_HOSTING.some((s) => host === s || host.endsWith(`.${s}`))) {
    const base = SHARED_HOSTING.find((s) => host === s || host.endsWith(`.${s}`))!;
    if (WHOLE_HOST.has(base)) return host;
    const own = host
      .slice(0, host.length - base.length - 1)
      .split('.')
      .pop();
    return own ? `${own}.${base}` : host;
  }
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const n = SECOND_LEVEL.has(parts.slice(-2).join('.')) ? 3 : 2;
  return parts.slice(-n).join('.');
};

export type OnceStore = {
  load(): Promise<[string, number][]>;
  save(entries: [string, number][]): Promise<void>;
};

/**
 * "Not now" to a one-signature request (services/sharedKeySigning.ts), remembered per registrable domain for
 * ONCE_DENIAL_MS, in chrome.storage.session so a service worker restart doesn't wipe it. A site could otherwise loop
 * SIGN ONCE sheets, one straight after each "Not now", until the user gave in. While a site's No stands, its next
 * one-signature requests are refused (the standard "Permission denied.") without a sheet. Cleared when the user opens
 * Permissions in the wallet or forgets the site. Never turned into a Yes. Also caps one-signature sheets at
 * ONCE_SHEETS_PER_MINUTE across all sites (memory only), so many different sites can't storm either.
 */
export class OnceDenials {
  private until = new Map<string, number>();
  private shown: SheetSlot[] = [];
  private loaded: Promise<void> | undefined;

  constructor(
    private readonly store?: OnceStore,
    private readonly now: () => number = Date.now,
  ) {}

  private ready(): Promise<void> {
    this.loaded ??= (this.store?.load() ?? Promise.resolve([]))
      .then((entries) => {
        for (const e of Array.isArray(entries) ? entries : [])
          if (Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'number')
            this.until.set(e[0], Math.max(this.until.get(e[0]) ?? 0, e[1]));
      })
      .catch(() => undefined);
    return this.loaded;
  }

  private async save(): Promise<void> {
    const t = this.now();
    for (const [k, v] of this.until) if (v <= t) this.until.delete(k);
    await this.store?.save([...this.until]).catch(() => undefined);
  }

  async note(originator: string | undefined): Promise<void> {
    if (!originator) return;
    await this.ready();
    this.until.set(onceSiteKey(originator), this.now() + ONCE_DENIAL_MS);
    await this.save();
  }

  async active(originator: string | undefined): Promise<boolean> {
    if (!originator) return false;
    await this.ready();
    const t = this.until.get(onceSiteKey(originator));
    return t !== undefined && this.now() < t;
  }

  /** "Not now" to a team pass. */
  async noteTeam(originator: string | undefined): Promise<void> {
    if (!originator) return;
    await this.ready();
    this.until.set(TEAM + onceSiteKey(originator), this.now() + TEAM_DENIAL_MS);
    await this.save();
  }

  async teamActive(originator: string | undefined): Promise<boolean> {
    if (!originator) return false;
    await this.ready();
    return this.now() < (this.until.get(TEAM + onceSiteKey(originator)) ?? 0);
  }

  private marks(kind: string, originator: string): string[] {
    const p = `${kind}${onceSiteKey(originator)}:`;
    return [...this.until.keys()].filter((k) => k.startsWith(p));
  }
  /** One more of a kind of card for this site, counted for TEAM_DENIAL_MS. */
  private async mark(kind: string, originator: string | undefined): Promise<void> {
    if (!originator) return;
    await this.ready();
    const until = this.now() + TEAM_DENIAL_MS;
    let n = 0;
    const k = () => `${kind}${onceSiteKey(originator)}:${until}.${n}`;
    while (this.until.has(k())) n++;
    this.until.set(k(), until);
    await this.save();
  }
  private standing(kind: string, originator: string): number {
    return this.marks(kind, originator).filter((k) => this.now() < this.until.get(k)!).length;
  }

  /** An End card came to nothing: Not now, closed, or left until it ran out. */
  noteTeamEnd(originator: string | undefined): Promise<void> {
    return this.mark(TEAM_END, originator);
  }

  /** An End card is about to be drawn, whatever becomes of it. */
  noteTeamEndCard(originator: string | undefined): Promise<void> {
    return this.mark(TEAM_END_CARD, originator);
  }

  /** This account ended these passes: signed, not only allowed. Kept until the browser is closed. */
  async noteEnded(originator: string | undefined, account: string, what: EndedPasses): Promise<void> {
    if (!originator) return;
    await this.ready();
    const k = endedKey(originator, account, what);
    // For "all before": the latest time ended up to stands beside it.
    this.until.set(
      what.browserKey === null ? `${k}${Math.max(what.before ?? 0, this.endedBefore(k))}` : k,
      FOR_THE_SESSION,
    );
    await this.save();
  }
  /** A pass was signed: a new one may be ended, so what was ended for its key, or before any time, no longer counts. */
  async notePass(
    originator: string | undefined,
    account: string,
    pass: { origin: string; team: string; browserKey: string },
  ): Promise<void> {
    if (!originator) return;
    await this.ready();
    const team = endedTeam(originator, account, pass);
    for (const k of [...this.until.keys()])
      if (k.startsWith(`${team}${pass.browserKey} `) || k.startsWith(`${team}before `)) this.until.delete(k);
    await this.save();
  }
  private endedBefore(k: string): number {
    return Math.max(-1, ...[...this.until.keys()].filter((x) => x.startsWith(k)).map((x) => Number(x.slice(k.length))));
  }

  /**
   * Why this site gets no End card now, or null. 'ended' only when the very same End was signed already (for "all
   * before", up to that time or a later one) and no pass has been signed since. In doubt the card is shown: a pass that
   * can't be ended is worse than one card more, and TEAM_END_CARDS stops a loop.
   */
  async teamEndRefusal(
    originator: string | undefined,
    account: string,
    what: EndedPasses,
  ): Promise<'held' | 'ended' | 'many' | null> {
    if (!originator) return null;
    await this.ready();
    const k = endedKey(originator, account, what);
    if (what.browserKey === null ? this.endedBefore(k) >= (what.before ?? 0) : this.until.has(k)) return 'ended';
    if (this.standing(TEAM_END, originator) >= TEAM_END_TRIES) return 'held';
    return this.standing(TEAM_END_CARD, originator) >= TEAM_END_CARDS ? 'many' : null;
  }

  /** A one-signature sheet is about to be shown: its place, or null when ONCE_SHEETS_PER_MINUTE showed in the last minute. */
  takeSlot(): SheetSlot | null {
    const at = this.now();
    this.shown = this.shown.filter((x) => at - x.at < 60_000);
    if (this.shown.length >= ONCE_SHEETS_PER_MINUTE) return null;
    const slot = { at };
    this.shown.push(slot);
    return slot;
  }
  allowSheet(): boolean {
    return this.takeSlot() !== null;
  }

  /**
   * The person allowed an End card: its own place is free again, and no other's, however long the card was open. Ending
   * a taken pass in several teams, then making a new one, must not run into the cap.
   */
  returnSlot(slot: SheetSlot): void {
    this.shown = this.shown.filter((x) => x !== slot);
  }

  async forget(originator: string): Promise<void> {
    await this.ready();
    this.until.delete(onceSiteKey(originator));
    this.until.delete(TEAM + onceSiteKey(originator));
    for (const kind of [TEAM_END, TEAM_END_CARD, TEAM_ENDED])
      for (const k of this.marks(kind, originator)) this.until.delete(k);
    await this.save();
  }

  async clear(): Promise<void> {
    await this.ready();
    this.until.clear();
    await this.save();
  }
}
