/**
 * `window.CWI.getCallSession({ key, me })` (29 Dec 2026): bPhoneX, our own phone app, makes and answers calls as the person.
 *
 * The page makes a key it can't copy out of the browser. The wallet signs one text for our calls server, "this key may
 * make calls as me until then", under a protocol no site can use, and sends it there itself. The page gets the session's
 * id, which is no secret, and signs every request with its own key. It never sees the wallet's signature.
 *
 * The person's side is the usual one (services/siteRead.ts): one line, never pre-ticked, kept for that site and account,
 * removed by Disconnect and Forget site.
 *
 * Every session has an end code only this wallet has (`CallSession.code`). It ends that one session and can do nothing
 * else, so it is kept on the device in the open: a locked wallet has no keys, and it must still be able to end what it
 * started. A lock or an account switch ends the sessions but lets a call go on; Disconnect, Forget site, Block and End
 * hang up.
 *
 * The texts and routes are the calls server's: docs/wallet-call-apps-wire.md in b0ase/bit-sign. callSession.test.ts holds
 * its worked example.
 */
import { SiteReadMemory, runSiteRead, type SiteReadDeps } from './siteRead';
import {
  isCallSessionOrigin,
  readCallSessionRequest,
  type CallAppRow,
  type PageKey,
  type RunningCall,
} from './callSessionAction';
import { sameHost } from './permissionSite';
import { CALL_SESSION_BASKET } from './reservedBaskets';

export * from './callSessionAction';
export { CALL_SESSION_BASKET };

export const CALL_APP_SIGN_PROTOCOL: [2, string] = [2, 'bwallet call apps'];
export const CALL_APP_SIGN_KEY_ID = '1';
/** The server's name in the signed text. Fixed: a signature made for another server is no good there. */
export const CALL_APP_HOST = 'www.bchatx.com';
export const CALL_APPS_PATH = '/api/bitsign/wallet-calls/app-sessions';
export const CALL_SESSION_MS = 60 * 60_000;
/** The server closes a call after this long, so nothing is left to hang up later than that. */
const CALL_MAX_MS = 4 * 60 * 60_000;
/** An open that took longer than this was cut off (the browser stopped the wallet). */
const OPENING_MS = 30_000;

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const randomHex = (n: number): string => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (b: Uint8Array): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource)));
const bytes = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/** SHA-256 of the page key's SPKI bytes, hex. Chrome throws when the two numbers are not a point on the curve. */
export const pageKeyHash = async (key: PageKey): Promise<string> => {
  const k = await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  return sha256(new Uint8Array(await crypto.subtle.exportKey('spki', k)));
};
export const endCodeHash = (code: string): Promise<string> => sha256(bytes(code));

export type OpenBody = {
  identity_key: string;
  key: PageKey;
  app: string;
  via: 'extension';
  claimed_origin: string;
  incoming: boolean;
  /** The person allowed it just now, in this wallet. A leave given earlier is false. */
  fresh: boolean;
  name: string;
  device: string;
  device_name: string;
  end_hash: string;
  expires: number;
  nonce: string;
  timestamp: number;
};
/** The text the wallet signs. The order and every word are the server's. */
export const openMessage = (b: OpenBody, pageKey: string): string =>
  [
    'bwallet-call-apps',
    'v1',
    'open',
    `identityKey=${b.identity_key}`,
    `pageKey=${pageKey}`,
    `app=${b.app}`,
    `host=${CALL_APP_HOST}`,
    'scope=calls',
    `via=${b.via}`,
    `claimedOrigin=${b.claimed_origin}`,
    `incoming=${b.incoming ? 'yes' : 'no'}`,
    `fresh=${b.fresh ? 'yes' : 'no'}`,
    `name=${encodeURIComponent(b.name)}`,
    `device=${b.device}`,
    `deviceName=${encodeURIComponent(b.device_name)}`,
    `endHash=${b.end_hash}`,
    `expires=${b.expires}`,
    `nonce=${b.nonce}`,
    `timestamp=${b.timestamp}`,
  ].join('|');

/** 'locked' and 'switched' let a call go on; 'ended' and 'disconnected' hang it up. */
export type EndReason = 'locked' | 'switched' | 'ended' | 'disconnected';
const hangsUp = (r: EndReason) => r === 'ended' || r === 'disconnected';

/** One session this wallet opened, or asked for. */
export type CallSession = {
  /** The end code (32 bytes, hex). */
  code: string;
  me: string;
  app: string;
  page: string;
  expires: number;
  /** Set once the server said yes. */
  session?: string;
  /** Asked for at this time, and not answered yet. */
  opening?: number;
  /** To be ended, or ended with a call that goes on (`call`). */
  ending?: { reason: EndReason; call?: true };
};

export type CallHttp = (path: string, body: unknown) => Promise<{ status: number; data: unknown }>;
export type CallSessionsDeps = {
  load: () => Promise<unknown>;
  save: (all: CallSession[]) => Promise<void>;
  /** POST to the calls server, with no bearer. Rejects when it can't be reached. */
  post: CallHttp;
  now?: () => number;
};
export type OpenAsk = {
  me: string;
  app: string;
  key: PageKey;
  name: string;
  device: string;
  deviceName: string;
  sign: (message: string) => Promise<string>;
  /** The person allowed it just now, on the sheet; not under the leave they gave earlier. */
  fresh: boolean;
  /** Is `me` still the account that is open? Asked right before each signature. */
  current: () => boolean;
};
export type Opened = { session: string; me: string; name: string; expiresAt: string; api: string };
export type OpenAnswer =
  | { ok: true; opened: Opened; endCode: string }
  | { ok: false; error: string; code: string; endedElsewhere?: true };

const CHANGED: Extract<OpenAnswer, { ok: false }> = {
  ok: false,
  error: 'The account changed. Ask again.',
  code: 'ACCOUNT_CHANGED',
};
const FAILED = 'The calls server could not be reached. Try again.';
/** What the server's own refusals become for the page. */
const said = (status: number, data: unknown): { error: string; code: string } => {
  const d = (data ?? {}) as { error?: unknown; code?: unknown };
  const error = typeof d.error === 'string' && d.error ? d.error : FAILED;
  if (d.code === 'TOO_MANY_SESSIONS' || d.code === 'NOT_READY') return { error, code: d.code };
  // An older server has no such route.
  if (status === 404) return { error: 'Calls from an app are not switched on yet.', code: 'NOT_READY' };
  return { error, code: 'ERROR' };
};

/** The sessions this wallet opened, on this device, for every account. */
export class CallSessions {
  private readonly now: () => number;
  private writes: Promise<unknown> = Promise.resolve();
  private opens: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: CallSessionsDeps) {
    this.now = deps.now ?? Date.now;
  }

  async all(): Promise<CallSession[]> {
    await this.writes.catch(() => undefined);
    return this.read();
  }
  private async read(): Promise<CallSession[]> {
    const v = await this.deps.load().catch(() => null);
    return Array.isArray(v) ? (v as CallSession[]).filter((s) => typeof s?.code === 'string') : [];
  }
  private update(fn: (all: CallSession[]) => CallSession[]): Promise<void> {
    const run = this.writes.catch(() => undefined).then(async () => this.deps.save(fn(await this.read())));
    this.writes = run;
    return run;
  }
  private edit = (code: string, fn: (s: CallSession) => CallSession | null): Promise<void> =>
    this.update((all) =>
      all.flatMap((s) => {
        const next = s.code === code ? fn(s) : s;
        return next ? [next] : [];
      }),
    );

  /** One at a time, so that a session and its newest end code never part. */
  open(ask: OpenAsk): Promise<OpenAnswer> {
    const run = this.opens.catch(() => undefined).then(() => this.ask(ask));
    this.opens = run;
    return run;
  }

  private async ask(a: OpenAsk): Promise<OpenAnswer> {
    const page = await pageKeyHash(a.key);
    const code = randomHex(32);
    const end_hash = await endCodeHash(code);
    const mine = (s: CallSession) => s.me === a.me && s.app === a.app && !s.ending;
    // null: another account is open now, so nothing is signed or sent.
    const send = async (at: number) => {
      if (!a.current()) return null;
      const body: OpenBody = {
        identity_key: a.me,
        key: a.key,
        app: a.app,
        via: 'extension',
        claimed_origin: a.app,
        incoming: true,
        fresh: a.fresh,
        name: a.name,
        device: a.device,
        device_name: a.deviceName,
        end_hash,
        expires: at + CALL_SESSION_MS,
        nonce: randomHex(16),
        timestamp: at,
      };
      return this.deps.post(CALL_APPS_PATH, { ...body, signature: await a.sign(openMessage(body, page)) });
    };
    if (!a.current()) return CHANGED;
    // Written down first: an answer that is lost on the way leaves nothing this wallet can't end.
    const asked = this.now();
    await this.update((all) => [
      ...all,
      { code, me: a.me, app: a.app, page, expires: asked + CALL_SESSION_MS, opening: asked },
    ]);
    let r: { status: number; data: unknown } | null;
    try {
      r = await send(asked);
      const late = r?.data as { code?: unknown; now?: unknown } | null;
      // This computer's clock is off: once more, by the server's.
      if (r?.status === 401 && late?.code === 'CLOCK' && typeof late.now === 'number') r = await send(late.now);
    } catch {
      await this.edit(code, ({ opening: _, ...s }) => s); // it may have been opened: kept until it has run out
      return { ok: false, error: FAILED, code: 'ERROR' };
    }
    if (!r) {
      await this.edit(code, () => null);
      return CHANGED;
    }
    const d = (r.data ?? {}) as Record<string, unknown>;
    if (r.status < 200 || r.status > 299 || typeof d.session !== 'string' || typeof d.expires_at !== 'string') {
      if (r.status >= 400 && r.status < 500) await this.edit(code, () => null);
      else await this.edit(code, ({ opening: _, ...s }) => s);
      return { ok: false, ...said(r.status, d) };
    }
    const session = d.session;
    await this.update((all) =>
      all.flatMap((s) => {
        if (s.code === code) {
          const { opening: _, ...rest } = s;
          return [{ ...rest, session }];
        }
        return mine(s) && !s.opening ? [] : [s]; // this browser's older one: longer now, or replaced
      }),
    );
    // Ended while it was being opened (a lock, a disconnect): the server knows the code now.
    const ending = (await this.all()).find((s) => s.code === code)?.ending;
    if (ending) {
      await this.end((s) => s.code === code, ending.reason);
      return { ok: false, error: 'The wallet was locked or changed. Ask again.', code: 'ACCOUNT_CHANGED' };
    }
    // The person ended this browser's last one, perhaps from another of their devices: only a new Allow starts another.
    // The server's word, not the page's or this device's: the page can bring a new key, and a lock forgets the old one.
    // It is told every time until an open says `fresh`. Ending this one is our own tidying up, hence 'locked'.
    if (!a.fresh && (d.previous === 'ended' || d.previous === 'disconnected')) {
      await this.end((s) => s.code === code, 'locked');
      return {
        ok: false,
        error: 'This was ended in your wallet. Ask again to start it.',
        code: 'ERR_PERMISSION_DENIED',
        endedElsewhere: true,
      };
    }
    return {
      ok: true,
      endCode: code,
      opened: {
        session,
        me: a.me,
        name: typeof d.name === 'string' ? d.name : a.name,
        expiresAt: d.expires_at,
        api: typeof d.api === 'string' ? d.api : `https://${CALL_APP_HOST}/api/bitsign/wallet-calls`,
      },
    };
  }

  /**
   * Ends sessions. Never throws: what can't be sent now is sent later (`tick`), and an hour is the most a session has.
   * A reason that hangs up is never weakened by a lock that comes after it.
   */
  async end(which: (s: CallSession) => boolean, reason: EndReason): Promise<void> {
    const hit: string[] = [];
    await this.update((all) =>
      all.map((s) => {
        if (!which(s)) return s;
        hit.push(s.code);
        const was = s.ending;
        return { ...s, ending: was && hangsUp(was.reason) ? was : { ...was, reason } };
      }),
    ).catch(() => undefined);
    await Promise.all(hit.map((code) => this.sendEnd(code)));
  }

  private async sendEnd(code: string): Promise<void> {
    const s = (await this.all()).find((x) => x.code === code);
    if (!s?.ending || (s.opening && this.now() - s.opening < OPENING_MS)) return; // `ask` sends it once it is open
    const { reason } = s.ending;
    const r = await this.deps.post(`${CALL_APPS_PATH}/end`, { end_code: code, reason }).catch(() => null);
    if (!r || r.status >= 500 || r.status === 429) return;
    const calls = (r.data as { calls?: unknown } | null)?.calls;
    const goesOn = r.status < 300 && !hangsUp(reason) && Array.isArray(calls) && calls.length > 0;
    await this.edit(code, (x) => {
      if (x.ending?.reason !== reason) return x; // a stronger one came meanwhile and is on its way
      return goesOn ? { ...x, ending: { reason, call: true } } : null;
    }).catch(() => undefined);
  }

  /**
   * Every half minute: ends what belongs to an account that isn't open (`open`: the key of the one that is, or null when
   * the wallet is locked) or has no leave any more (`allowed`), sends again what couldn't be sent, and looks whether
   * calls that went on are over.
   */
  async tick(open: string | null, allowed: (app: string) => Promise<boolean> = async () => true): Promise<void> {
    const now = this.now();
    const over = (s: CallSession) => now > s.expires + CALL_MAX_MS;
    const all = await this.all();
    if (!all.length) return;
    if (all.some(over)) await this.update((x) => x.filter((s) => !over(s)));
    const left = all.filter((s) => !over(s));
    const opening = (s: CallSession) => !!s.opening && now - s.opening < OPENING_MS;
    const fresh = left.filter((s) => !s.ending && !opening(s));
    const away = new Set(fresh.filter((s) => s.me !== open).map((s) => s.code));
    // Its hour is over; a call it was in may not be.
    const out = new Set(fresh.filter((s) => s.me === open && s.expires < now).map((s) => s.code));
    if (away.size) await this.end((s) => away.has(s.code), open ? 'switched' : 'locked');
    if (out.size) await this.end((s) => out.has(s.code), 'locked');
    if (open) await this.endWithoutLeave(open, allowed);
    await Promise.all(left.filter((s) => s.ending).map((s) => this.sendEnd(s.code)));
  }

  /** The leave to call was taken away, however that happened: its sessions go with it, and a call is hung up. */
  async endWithoutLeave(me: string, allowed: (app: string) => Promise<boolean>): Promise<void> {
    const mine = (await this.all()).filter((s) => s.me === me && !s.opening);
    for (const app of new Set(mine.map((s) => s.app)))
      if (!(await allowed(app))) await this.end((s) => s.me === me && s.app === app && !s.opening, 'disconnected');
  }

  /** Are the calls that went on still going? */
  async look(): Promise<void> {
    await Promise.all((await this.all()).filter((s) => s.ending?.call).map((s) => this.sendEnd(s.code)));
  }

  /** The calls that went on after their session ended. */
  async running(): Promise<RunningCall[]> {
    return Promise.all(
      (await this.all())
        .filter((s) => s.ending?.call)
        // Named by the code's hash: the code itself stays in the background.
        .map(async (s) => ({ id: await endCodeHash(s.code), app: s.app })),
    );
  }
  async hangUp(id: string): Promise<void> {
    const all = await this.all();
    const hashes = await Promise.all(all.map((s) => endCodeHash(s.code)));
    const code = all[hashes.indexOf(id)]?.code;
    if (code) await this.end((s) => s.code === code, 'ended');
  }
}

/* ── window.CWI.getCallSession ───────────────────────────────────────────────────────── */

/** How long an Allow on the connect card stands for the call session it was given for. */
export const PRESSED_MS = 5 * 60_000;
export class CallSessionMemory extends SiteReadMemory<OpenAnswer> {
  /** Account and site → an Allow just given on the connect card (connectWith.ts): which unlock it belongs to, and when. */
  private readonly presses = new Map<string, { session: number; at: number }>();
  constructor() {
    super(0);
  }
  press(origin: string, account: string, session: number, at = Date.now()) {
    this.presses.set(`${account}\n${origin}`, { session, at });
  }
  /** The person allowed calls on the connect card, in this same unlock, and no session has been opened with it yet. */
  pressed(origin: string, account: string, session: number, now = Date.now()): boolean {
    const p = this.presses.get(`${account}\n${origin}`);
    return !!p && p.session === session && now - p.at >= 0 && now - p.at < PRESSED_MS;
  }
  usedPress(origin: string, account: string) {
    this.presses.delete(`${account}\n${origin}`);
  }
  override forget(origin: string) {
    super.forget(origin);
    for (const site of [...this.presses.keys()])
      if (sameHost(site.slice(site.lastIndexOf('\n') + 1), origin)) this.presses.delete(site);
  }
}
type Failure = { success: false; error: string; code: string };
export type CallSessionResult = { success: true; data: Opened } | Failure;
export type CallSessionDeps = Omit<SiteReadDeps<OpenAnswer>, 'read' | 'session'> & {
  /** Changes with every lock and every switch of account. */
  session: () => number;
  sessions: Pick<CallSessions, 'open' | 'end'>;
  /** Everything about this wallet the server is told. */
  who: () => Promise<Omit<OpenAsk, 'app' | 'key' | 'fresh' | 'current'>>;
  owner: () => string;
  /** Takes the site's grant away: the next time asks again. */
  revoke: (origin: string) => Promise<void>;
};

/** `from`: where Chrome says the call came from (its origin, and whether it is the page itself, not a frame). */
export const runCallSession = async (
  from: { originator?: string; origin?: string; topFrame: boolean },
  params: unknown,
  deps: CallSessionDeps,
  walletName: string,
  memory: CallSessionMemory,
  again = false,
): Promise<CallSessionResult> => {
  // Before any sheet: no other site can even make the wallet ask.
  const { originator, origin: app } = from;
  if (!originator || !from.topFrame || !isCallSessionOrigin(app))
    return { success: false, error: 'Only bPhoneX can make calls as you', code: 'ORIGIN' };
  const asked = readCallSessionRequest(params);
  if (!asked || !(await pageKeyHash(asked.key).catch(() => '')))
    return {
      success: false,
      error:
        'Send { key: { kty, crv, x, y }, me }: the public half of a P-256 key, and the identity key of the account it is for',
      code: 'INVALID_REQUEST',
    };
  const { sessions, who, owner, revoke, ...flow } = deps;
  if (await flow.locked()) return { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' };
  // The page keeps a key for each account. One account's key is never shown to the server by another: that would tie the
  // two together there. So before anything else, and again right before it is signed.
  const { key, me } = asked;
  const mine = owner();
  // Away and back again while the sheet is up counts as a change too: what was read meanwhile may be the other's.
  const since = flow.session();
  const current = () => owner().toLowerCase() === me && flow.session() === since;
  if (!current()) return { success: false, error: CHANGED.error, code: CHANGED.code };
  let opened = '';
  // An Allow on the connect card a moment ago is the person's own, like one on this call's own sheet.
  const account = flow.account();
  let fresh = memory.pressed(originator, account, since);
  const read = async () => {
    const captured = await who();
    // `captured` is what gets signed, and with whose keys: it must be that account itself, not only the open one.
    const same = () => captured.me === me && current();
    if (!same()) return CHANGED;
    const r = await sessions.open({ ...captured, app, key, fresh, current: same });
    if (r.ok) {
      opened = r.endCode;
      memory.usedPress(originator, account);
    }
    return r;
  };
  // Given only after an Allow on the sheet, also when several calls shared it.
  const grant: typeof flow.grant = async (...args) => {
    await flow.grant(...args);
    fresh = true;
  };
  const r = await runSiteRead(originator, { ...flow, grant, read }, walletName, memory, (v) => v);
  if (r.success && r.data.ok && r.data.opened.me === mine) return { success: true, data: r.data.opened };
  const no: Failure = !r.success
    ? r
    : r.data.ok
      ? { success: false, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' }
      : { success: false, error: r.data.error, code: r.data.code };
  // Opened, and then not allowed any more: nobody gets it, so it doesn't stay open.
  if (opened)
    await sessions.end(
      (s) => s.code === opened,
      // A person's word only when they took the leave away; anything else is our own tidying up.
      no.code === 'ERR_PERMISSION_DENIED' ? 'disconnected' : no.code === 'ACCOUNT_CHANGED' ? 'switched' : 'locked',
    );
  if (!r.success || r.data.ok || !r.data.endedElsewhere) return no;
  await revoke(originator);
  // Asked at once. Only a grant that was there could be told this, and now there is none: it can't come round again.
  return again ? no : runCallSession(from, params, deps, walletName, memory, true);
};

/* ── The wallet's list ───────────────────────────────────────────────────────────────── */

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** The server's list as the wallet's pages show it. `device`: this browser's own id. */
export const callAppRows = (data: unknown, device: string): CallAppRow[] => {
  const list = (data as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(list)) return [];
  return list.flatMap((x) => {
    const s = (x ?? {}) as Record<string, unknown>;
    if (!str(s.id) || !str(s.app)) return [];
    const call = s.call as { peer_label?: unknown; peer_key?: unknown } | null | undefined;
    const key = str(call?.peer_key);
    return [
      {
        id: str(s.id),
        app: str(s.app),
        deviceName: str(s.device_name),
        here: str(s.device) === device,
        startedAt: str(s.created_at),
        lastUsedAt: str(s.last_used_at) || null,
        expiresAt: str(s.expires_at),
        call: call ? str(call.peer_label) || `${key.slice(0, 6)}…${key.slice(-4)}` : null,
      },
    ];
  });
};

/** "Chrome on Mac", for the list. */
export const thisDeviceName = (
  nav: { userAgentData?: { brands?: { brand: string }[]; platform?: string }; userAgent?: string } = navigator,
): string => {
  const brands = (nav.userAgentData?.brands ?? []).map((b) => b.brand);
  const known = ['Brave', 'Microsoft Edge', 'Opera', 'Vivaldi', 'Google Chrome', 'Chromium'].find((b) =>
    brands.includes(b),
  );
  const browser = known === 'Google Chrome' ? 'Chrome' : known === 'Microsoft Edge' ? 'Edge' : (known ?? 'Browser');
  const platform = nav.userAgentData?.platform || (/iPhone|iPad/.test(nav.userAgent ?? '') ? 'iPhone' : '');
  return platform ? `${browser} on ${platform === 'macOS' ? 'Mac' : platform}` : browser;
};
