/**
 * Team passes: a person approves once, and one browser may then sign their work for one team until a set time.
 *
 * The site makes a key of its own in the browser and asks the wallet to sign a short text naming it (a pass), or a text
 * that ends passes early (an end). Both are signed under [2, 'sign team work'] with counterparty 'anyone'. The last line
 * of a pass says it can't spend or sign anything else, so the wallet has to make that true: under this protocol it signs
 * exactly these two texts and nothing else, for the site that asks, after a fresh approval every time.
 *
 * - The text is read to a fixed grammar, made again from what was read and compared byte for byte, and it is the wallet's
 *   own copy that is signed (guardTeamPass). What the card says comes from the same reading.
 * - The site's address comes from the transport (Chrome's sender.origin, the native WebView's frame, the bApp frame), never
 *   from the text alone. A phone pairing's address is only claimed, so a pairing can't have one.
 * - The protocol is in reservedProtocolList.ts: every other call with it is refused, and no stored grant counts.
 *
 * Pure but for the guard at the end, which wraps the permissions manager.
 */
import { Random, Utils } from '@bsv/sdk';
import { isPairedHost } from './originKey';
import { canonicalOrigin, originsForOriginator } from './signInBinding';

export const TEAM_PASS_PROTOCOL_NAME = 'sign team work';
export const TEAM_PASS_PROTOCOL: readonly [number, string] = [2, 'sign team work'];

const PASS_HEAD = 'bwallet-team-pass|v1';
const END_HEAD = 'bwallet-team-pass-end|v1';
const PASS_LAST = "This can't spend money or sign anything else.";
/** SHA-256 of nothing: an end that keeps none of the work. */
export const KEEPS_NOTHING = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * From (a pass) and At (an end) are this close to the wallet's clock, either way, when it is asked and again when it is
 * allowed. So a card can be answered for up to 10 minutes: a text dated 5 minutes ahead is good until 5 minutes after.
 */
export const TEAM_PASS_SKEW_MS = 5 * 60 * 1000;
/** The longest a pass lasts. */
export const TEAM_PASS_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** No true text is this long. */
const MAX_BYTES = 1024;

export type TeamPass = {
  kind: 'pass';
  origin: string;
  /** What the site calls itself: its claim, never a fact. */
  app: string;
  team: string;
  browserKey: string;
  from: number;
  until: number;
  random: string;
};
export type TeamPassEnd = {
  kind: 'end';
  origin: string;
  team: string;
  /** One browser's key, or null when it ends all from before a time. */
  browserKey: string | null;
  before: number | null;
  keep: string;
  at: number;
  random: string;
};
export type TeamWords = TeamPass | TeamPassEnd;

const iso = (ms: number) => new Date(ms).toISOString();

/** The one text for these fields. */
export const teamWords = (t: TeamWords): string =>
  (t.kind === 'pass'
    ? [
        PASS_HEAD,
        `Origin: ${t.origin}`,
        `App: ${t.app}`,
        `For: team ${t.team}`,
        `Browser key: ${t.browserKey}`,
        `From: ${iso(t.from)}`,
        `Until: ${iso(t.until)}`,
        `Random: ${t.random}`,
        PASS_LAST,
      ]
    : [
        END_HEAD,
        `Origin: ${t.origin}`,
        `For: team ${t.team}`,
        `End: ${t.browserKey === null ? `all before ${iso(t.before ?? 0)}` : `browser key ${t.browserKey}`}`,
        `Keep: ${t.keep}`,
        `At: ${iso(t.at)}`,
        `Random: ${t.random}`,
      ]
  ).join('\n');

/** The keyID a text is signed under. The only place that says so. */
export const teamKeyID = (t: TeamWords): string => (t.kind === 'pass' ? t.browserKey : t.random).slice(0, 32);

const ORIGIN = String.raw`(https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[1-9]\d{0,4})?|http:\/\/(?:[a-z0-9-]+\.)*localhost(?::[1-9]\d{0,4})?)`;
const TEAM = '(t[0-9a-f]{31})';
const HEX64 = '([0-9a-f]{64})';
const HEX32 = '([0-9a-f]{32})';
const TIME = String.raw`(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)`;
const PASS = new RegExp(
  `^bwallet-team-pass\\|v1\\nOrigin: ${ORIGIN}\\nApp: ([A-Za-z0-9 ]{1,40})\\nFor: team ${TEAM}\\nBrowser key: ${HEX64}\\nFrom: ${TIME}\\nUntil: ${TIME}\\nRandom: ${HEX32}\\n`,
);
const END = new RegExp(
  `^bwallet-team-pass-end\\|v1\\nOrigin: ${ORIGIN}\\nFor: team ${TEAM}\\nEnd: (?:browser key ${HEX64}|all before ${TIME})\\nKeep: ${HEX64}\\nAt: ${TIME}\\nRandom: ${HEX32}$`,
);

/** What a text says, or null when it isn't exactly a pass or an end. Times are not judged here. */
export const readTeamWords = (text: string): TeamWords | null => {
  let t: TeamWords | null = null;
  const p = PASS.exec(text);
  if (p)
    t = {
      kind: 'pass',
      origin: p[1],
      app: p[2],
      team: p[3],
      browserKey: p[4],
      from: Date.parse(p[5]),
      until: Date.parse(p[6]),
      random: p[7],
    };
  const e = p ? null : END.exec(text);
  if (e)
    t = {
      kind: 'end',
      origin: e[1],
      team: e[2],
      browserKey: e[3] ?? null,
      before: e[4] === undefined ? null : Date.parse(e[4]),
      keep: e[5],
      at: Date.parse(e[6]),
      random: e[7],
    };
  if (!t) return null;
  const times = t.kind === 'pass' ? [t.from, t.until] : [t.at, t.before ?? 0];
  // Made again and compared: a date that doesn't exist, or anything the grammar let by, is not the one text.
  return times.every(Number.isFinite) && teamWords(t) === text ? t : null;
};

const norm = (name: string) => name.trim().toLowerCase();

/** Any spelling that gives this protocol's keys: the SDK trims and lower-cases the name (KeyDeriver). */
export const isTeamPassProtocol = (protocolID: unknown): boolean =>
  Array.isArray(protocolID) &&
  protocolID.length === 2 &&
  protocolID[0] === TEAM_PASS_PROTOCOL[0] &&
  typeof protocolID[1] === 'string' &&
  norm(protocolID[1]) === TEAM_PASS_PROTOCOL_NAME;

export const isTeamPassCall = (method: string, args: unknown): boolean =>
  method === 'createSignature' &&
  !!args &&
  typeof args === 'object' &&
  isTeamPassProtocol((args as { protocolID?: unknown }).protocolID);

export const TEAM_PASS_REFUSAL = 'This is not a team pass for the site asking';
export const TEAM_PASS_CLOCK_REFUSAL =
  "Check your computer's clock. The time in this request is more than 5 minutes away from the time here, so nothing was signed.";
export const TEAM_PASS_STALE_REFUSAL =
  'This was left open for more than 5 minutes, so nothing was signed. Ask for it again.';
export const TEAM_PASS_ACCOUNT_REFUSAL =
  'The account was changed while this was open, so nothing was signed. Ask for it again.';
export const TEAM_PASS_PAIRED_REFUSAL =
  "Team passes don't work over a phone link, because the wallet can't confirm which site is asking. Open the site where the wallet is.";
export const TEAM_PASS_OPEN_REFUSAL = 'A team request from this site is already open';
export const TEAM_PASS_ENDED_REFUSAL =
  'This sign-in was already ended here, so nothing was signed. To be sure, end all of them from before now.';
export const TEAM_PASS_MANY_REFUSAL =
  'This site has asked to end team sign-ins too many times. Try again in 10 minutes.';
export const TEAM_PASS_FRAMED_REFUSAL = 'Open this site on its own page to sign team work. Nothing was signed.';

/** services/reservedProtocols.ts PROTOCOL_REFUSED_CODE, said here too so this file stays free of the wallet's imports. */
export const TEAM_PASS_REFUSED_CODE = 'ERR_PROTOCOL_REFUSED';
export const TEAM_PASS_CLOCK_CODE = 'ERR_CLOCK';
/** services/refusalCodes.ts PROMPT_STALE_CODE. */
export const TEAM_PASS_STALE_CODE = 'ERR_PROMPT_STALE';

/** services/siteError.ts: nothing was done, and the site may ask again: once the open card is answered, or later. */
export const TEAM_PASS_OPEN_CODE = 'ERR_PROMPT_BUSY';

export type TeamPassRefusal = { error: string; code: string };
const no = (why: string): TeamPassRefusal => ({ error: `${TEAM_PASS_REFUSAL}: ${why}`, code: TEAM_PASS_REFUSED_CODE });

type Args = {
  protocolID?: unknown;
  keyID?: unknown;
  counterparty?: unknown;
  data?: unknown;
  hashToDirectlySign?: unknown;
  privileged?: unknown;
  seekPermission?: unknown;
};

/** The text, or null: printable ASCII and line feeds only, so nothing in it can hide or turn round what is beside it. */
const readText = (data: unknown): string | null => {
  if (!Array.isArray(data) || data.length === 0 || data.length > MAX_BYTES) return null;
  if (!data.every((b) => Number.isInteger(b) && (b === 10 || (b >= 32 && b <= 126)))) return null;
  return String.fromCharCode(...(data as number[]));
};

const near = (t: number, now: number) => Math.abs(t - now) <= TEAM_PASS_SKEW_MS;
const madeAt = (t: TeamWords) => (t.kind === 'pass' ? t.from : t.at);

/**
 * The pass or end this createSignature asks for, or why it is refused. `callerOrigin` MUST come from the transport.
 * Everything beside the text is fixed: the protocol to the letter, counterparty 'anyone', and the keyID the text gives.
 */
export const parseTeamPassRequest = (
  params: unknown,
  callerOrigin: string | undefined | null,
  now = Date.now(),
): TeamWords | TeamPassRefusal => {
  if (!isTeamPassCall('createSignature', params)) return no('not a team pass request');
  const a = params as Args;
  if ((a.protocolID as unknown[])[1] !== TEAM_PASS_PROTOCOL_NAME) return no('the protocol name must be exact');
  if (a.counterparty !== 'anyone') return no('counterparty must be anyone');
  if (a.hashToDirectlySign !== undefined) return no('its text is signed, never a hash');
  if (a.privileged) return no('it is never privileged');
  if (a.seekPermission === false) return no('it always asks');
  const origin = canonicalOrigin(callerOrigin);
  if (!origin) return no('the calling site is not known');
  if (isPairedHost(new URL(origin).hostname)) return { error: TEAM_PASS_PAIRED_REFUSAL, code: TEAM_PASS_REFUSED_CODE };
  const text = readText(a.data);
  const t = text === null ? null : readTeamWords(text);
  if (!t) return no('the text is not exactly a team pass or its end');
  if (t.origin !== origin) return no('the text names another site');
  if (a.keyID !== teamKeyID(t)) return no('the key does not match the text');
  if (t.kind === 'pass') {
    if (t.until <= t.from) return no('it ends before it begins');
    if (t.until - t.from > TEAM_PASS_MAX_MS) return no('it lasts longer than 7 days');
  } else if (t.before !== null && t.before > t.at + TEAM_PASS_SKEW_MS)
    return no('it ends passes that are still to come');
  if (!near(madeAt(t), now)) return { error: TEAM_PASS_CLOCK_REFUSAL, code: TEAM_PASS_CLOCK_CODE };
  return t;
};

export const isTeamPassRefusal = (r: TeamWords | TeamPassRefusal): r is TeamPassRefusal => 'error' in r;

/**
 * For the transports, which know the caller's whole origin: why this call is refused, or null when it is not a team pass
 * signature or is a true one. `inside`: the host of the page around a framed site, when there is one.
 */
export const teamPassRefusal = (
  method: string,
  args: unknown,
  callerOrigin: string | undefined | null,
  opts: { inside?: string } = {},
  now = Date.now(),
): TeamPassRefusal | null => {
  if (!isTeamPassCall(method, args)) return null;
  const r = parseTeamPassRequest(args, callerOrigin, now);
  if (isTeamPassRefusal(r)) return r;
  if (opts.inside !== undefined && opts.inside !== new URL(r.origin).host)
    return { error: TEAM_PASS_FRAMED_REFUSAL, code: TEAM_PASS_REFUSED_CODE };
  return null;
};

/* ---------- what the card says ---------- */

/** What the card is told: read from the text, and whose signature it will be. Only the wallet makes one. */
export type TeamPassSheet = { words: TeamWords; /** Identity key of the account that signs. */ account: string };

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** "24 hours", "7 days", "1 hour 30 minutes": never less than it is. */
export const lastsText = (ms: number): string => {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  if (mins > 48 * 60 && mins % (24 * 60) === 0) return count(mins / (24 * 60), 'day');
  const [h, m] = [Math.floor(mins / 60), mins % 60];
  return [h ? count(h, 'hour') : '', m ? count(m, 'minute') : ''].filter(Boolean).join(' ');
};

const when = (ms: number, locale?: string, timeZone?: string) =>
  new Date(ms).toLocaleString(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  });

/** The card in words. Every one is the wallet's own, but for the site's address and the name it gives itself. */
export const teamPassCard = (t: TeamWords, locale?: string, timeZone?: string) => {
  // A page on this computer may be plain http, and then it says so. Every other one is https.
  const host = t.origin.startsWith('http:') ? t.origin : new URL(t.origin).host;
  if (t.kind === 'end')
    return {
      host,
      title: ['End your team sign-ins on ', '?'] as const,
      lines: [
        t.before === null ? "One browser's sign-in" : `All of them from before ${when(t.before, locale, timeZone)}`,
        'In one team only. Do the same in your other teams.',
        t.keep !== KEEPS_NOTHING
          ? 'Keeps only the work you chose'
          : `None of the work signed with ${t.before === null ? 'it' : 'them'} will count`,
        "This can't be undone",
      ],
      button: 'End',
    };
  const lasts = lastsText(t.until - t.from);
  const app = t.app.trim();
  return {
    host,
    title: ['Let ', ' sign your team work?'] as const,
    lines: [
      `For ${lasts}, from ${when(t.from, locale, timeZone)} until ${when(t.until, locale, timeZone)}`,
      "One team on this site. It can't spend money or sign anything else",
      ...(app ? [`The site calls itself "${app}"`] : []),
      "Disconnecting won't end it. End it on the site",
    ],
    // An odd length is said whole on the line above.
    button: lasts.length <= 10 ? `Allow for ${lasts}` : 'Allow',
  };
};

/* ---------- the wallet's own question ---------- */

/** What a team request says to the permissions manager. Only TeamAsks.make puts one together. */
export type TeamAskRequest = {
  type: 'protocol';
  originator: string;
  displayOriginator: string;
  privileged: false;
  protocolID: [number, string];
  counterparty: 'anyone';
  usageType: 'signing';
  renewal: false;
  oneUse: true;
  oneUseCall: 'createSignature';
  teamPass: TeamPassSheet;
};
type Ask = {
  site: string;
  /** Everything the request says, and the text and key that will be signed. */
  exact: string;
  /** The card is for this very object: a copy, however true, is not it. */
  sheet: TeamPassSheet;
  /** The request is void from here: its text is more than TEAM_PASS_SKEW_MS old. */
  until: number;
  shown: boolean;
};

const exactly = (r: Record<string, unknown>): string => {
  const words = (r.teamPass as TeamPassSheet).words;
  return JSON.stringify([
    r.type,
    r.originator,
    r.displayOriginator,
    r.privileged,
    r.protocolID,
    r.counterparty,
    r.usageType,
    r.oneUse,
    r.oneUseCall,
    (r.teamPass as TeamPassSheet).account,
    teamKeyID(words),
    teamWords(words),
  ]);
};

/**
 * The team requests the wallet itself is asking about now. The protocol is the wallet's own, so no card is ever drawn for
 * it (background.ts showPermissionPrompt) but for one of these: its id is random, made here and given to nobody but the
 * permissions manager; it is good for one card, for that one request, until the answer (yes, no, closed or failed) or
 * until the text is too old, whichever is first. One at a time for each site, passes and ends together.
 */
export class TeamAsks {
  private readonly asks = new Map<string, Ask>();
  /** Told of every text that was signed, for the site that asked and the account that signed (background.ts). */
  signed: (words: TeamWords, site: string, account: string) => Promise<void> = async () => undefined;

  /** A new question for this site, or null while one of its own is open. `site` is what counts as one site. */
  make(prefix: string, site: string, request: TeamAskRequest, now: number): string | null {
    for (const [id, a] of this.asks) if (now > a.until) this.asks.delete(id);
    if ([...this.asks.values()].some((a) => a.site === site)) return null;
    const id = `${prefix}team:${Utils.toHex(Random(32))}`;
    this.asks.set(id, {
      site,
      exact: exactly(request),
      sheet: request.teamPass,
      until: madeAt(request.teamPass.words) + TEAM_PASS_SKEW_MS,
      shown: false,
    });
    return id;
  }

  /** May a card be drawn for this request? Once only, and only for the one that was made. */
  show(request: object, now = Date.now()): boolean {
    const r = request as Record<string, unknown>;
    const a = this.asks.get(String(r.requestID));
    if (!a || a.shown || now > a.until || r.teamPass !== a.sheet || exactly(r) !== a.exact) return false;
    a.shown = true;
    return true;
  }

  /** The question is over, whatever the answer. True when its card was drawn and it had not run out. */
  end(id: string, now: number): boolean {
    const a = this.asks.get(id);
    this.asks.delete(id);
    return !!a && a.shown && now <= a.until;
  }
}
export const teamAsks = new TeamAsks();

/* ---------- inside the wallet ---------- */

type Fn = (args: unknown, originator?: string) => Promise<unknown>;
type Manager = {
  createSignature?: Fn;
  enqueueAndFireEvent?: (request: Record<string, unknown>, key: string) => Promise<boolean>;
  prepareOriginator?: (originator: string) => { normalized: string };
  underlying?: { createSignature?: Fn };
};

export const teamPassError = (r: TeamPassRefusal) =>
  Object.assign(new Error(r.error), {
    code: r.code,
    name: r.code,
    status: r.code === TEAM_PASS_CLOCK_CODE || r.code === TEAM_PASS_OPEN_CODE ? 409 : 403,
  });

/**
 * Outside guardReservedProtocols, which refuses everything under this protocol: a site's true pass or end is asked about
 * here on a request of its own ("once:", sharedKeySigning.ts, so no stored grant answers it and nothing is stored) and
 * signed on the base wallet, from the wallet's own copy of the text. Checked again after the approval: the card may have
 * been open a long time, or the account changed under it.
 */
export function guardTeamPass<T extends object>(
  manager: T,
  deps: {
    adminOriginator: string;
    oncePrefix: string;
    /** Identity key of this wallet's account. */
    account: string;
    /** Identity key of the account that is open now. */
    openAccount: () => string;
    /** What counts as one site (sessionDenials.ts onceSiteKey): it may have one team request open at a time. */
    siteKey?: (site: string) => string;
    asks?: TeamAsks;
    now?: () => number;
  },
): T {
  const m = manager as T & Manager;
  const original = m.createSignature;
  if (
    typeof original !== 'function' ||
    typeof m.enqueueAndFireEvent !== 'function' ||
    typeof m.prepareOriginator !== 'function'
  )
    throw new Error(
      'guardTeamPass: the permissions manager is missing createSignature/enqueueAndFireEvent/prepareOriginator',
    );
  const now = deps.now ?? Date.now;
  const asks = deps.asks ?? teamAsks;
  /** The manager knows a site by host and port, so a local site may be http or https; the transport checked which. */
  const read = (args: unknown, originator: string | undefined): TeamWords | TeamPassRefusal => {
    let last = parseTeamPassRequest(args, undefined, now());
    for (const o of originsForOriginator(originator)) {
      last = parseTeamPassRequest(args, o, now());
      if (!isTeamPassRefusal(last)) return last;
    }
    return last;
  };
  m.createSignature = async (args: unknown, originator?: string) => {
    if (originator === deps.adminOriginator || !isTeamPassCall('createSignature', args))
      return original.call(manager, args, originator);
    const words = read(args, originator);
    if (isTeamPassRefusal(words)) throw teamPassError(words);
    let site = '';
    try {
      site = m.prepareOriginator!.call(manager, originator as string).normalized;
    } catch {
      /* an address the manager takes from nobody */
    }
    if (!site) throw teamPassError(no('the calling site is not known'));
    const base = m.underlying?.createSignature;
    if (typeof base !== 'function') throw new Error('guardTeamPass: the underlying wallet has no createSignature');
    const request: TeamAskRequest = {
      type: 'protocol',
      originator: site,
      displayOriginator: originator as string,
      privileged: false,
      protocolID: [...TEAM_PASS_PROTOCOL],
      counterparty: 'anyone',
      usageType: 'signing',
      renewal: false,
      oneUse: true,
      oneUseCall: 'createSignature',
      teamPass: { words, account: deps.account },
    };
    const id = asks.make(deps.oncePrefix, deps.siteKey?.(site) ?? site, request, now());
    if (id === null) throw teamPassError({ error: TEAM_PASS_OPEN_REFUSAL, code: TEAM_PASS_OPEN_CODE });
    let granted: boolean;
    let asked = false;
    try {
      granted = await m.enqueueAndFireEvent!.call(manager, request, id);
    } finally {
      asked = asks.end(id, now());
    }
    if (granted !== true)
      throw Object.assign(new Error('Permission denied.'), { code: 'ERR_PERMISSION_DENIED', status: 403 });
    if (deps.openAccount() !== deps.account)
      throw teamPassError({ error: TEAM_PASS_ACCOUNT_REFUSAL, code: TEAM_PASS_STALE_CODE });
    // `asked`: a yes to a card nobody drew, or to one that has run out, is no yes.
    if (!asked || !near(madeAt(words), now()))
      throw teamPassError({ error: TEAM_PASS_STALE_REFUSAL, code: TEAM_PASS_STALE_CODE });
    const result = await base.call(
      m.underlying,
      {
        protocolID: [...TEAM_PASS_PROTOCOL],
        keyID: teamKeyID(words),
        counterparty: 'anyone',
        data: Array.from(teamWords(words), (c) => c.charCodeAt(0)),
      },
      originator,
    );
    await asks.signed(words, site, deps.account).catch(() => undefined);
    return result;
  };
  return manager;
}
