/**
 * A signing link meant for another account in this wallet.
 *
 * bChatX puts a hint on its signing links, `as=<handle>`: whose account to open it with. When the active account isn't
 * that one and another account here is, the wallet asks before it opens the link (SignAsHost.tsx): switch and sign, or
 * stay. It never switches by itself.
 *
 * ⚠ `as` IS UNTRUSTED TEXT. It is checked like a handle, drawn as text only, and never proves anything: the page still
 * decides who may read or sign, and re-hashes the document. A link without it opens exactly as before.
 *
 * ⚠ SWITCHING RELOADS THE APP, so the link is kept over that one reload (sessionStorage): written when the switch has
 * worked, removed the moment the reloaded app reads it, good for a few minutes and only for the account it was saved
 * for. The launch link itself is marked done by closeAndReload (launchUrl.ts), so it can't open a second time.
 *
 * PURE apart from the small stores at the bottom (signAs.test.ts).
 */
import { FRAME_SIGN_AS_CALL } from '../bappFrame/frameBridge';
import { isBchatFrameOrigin } from './frameSession';
import { parseSignLink, parseWebBappLink, phoneSignUrl } from './signLink';

export { FRAME_SIGN_AS_CALL };
export const SIGN_HINT_PARAM = 'as';

/** A plain handle, lower-case without "$", or null. */
export const signHandle = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const h = raw.trim().replace(/^\$/, '').toLowerCase();
  return /^[a-z0-9._-]{1,64}$/.test(h) && !h.includes('..') ? h : null;
};

/** A bChatX page path that signs one document: a room on it (`?sign=&h=`), or the vault on it (`?openDoc=`). */
const isSignPath = (u: URL) =>
  (/^\/(?:r|room)\/[^/]+\/?$/.test(u.pathname) && u.searchParams.has('sign') && u.searchParams.has('h')) ||
  (u.pathname === '/contracts/mine' && u.searchParams.has('openDoc'));

/** A frame link's `to` path without the hint, and the hint. Any path that isn't a signing one comes back untouched. */
export const splitSignHint = (to: string | null): { to: string | null; as: string | null } => {
  if (!to) return { to, as: null };
  try {
    const u = new URL(to, 'https://bapp.invalid');
    if (u.origin !== 'https://bapp.invalid' || !isSignPath(u) || !u.searchParams.has(SIGN_HINT_PARAM))
      return { to, as: null };
    const as = signHandle(u.searchParams.get(SIGN_HINT_PARAM));
    u.searchParams.delete(SIGN_HINT_PARAM);
    return { to: `${u.pathname}${u.search}`, as };
  } catch {
    return { to, as: null };
  }
};

const frameLink = (to: string) => `https://web.bwalletx.com/bapp/bchatx?to=${encodeURIComponent(to)}`;
/** The `to` of a web wallet link to a signing page, or null. */
const signingTo = (link: string): string | null => {
  const b = parseWebBappLink(link);
  if (!b) return null;
  const page = new URL(b.url);
  return isSignPath(page) ? `${page.pathname}${page.search}` : null;
};

/** The hint any form of a signing link carries (signLink.ts lists them), or null. */
export const signHintOf = (link: string | null | undefined): string | null => {
  if (!link) return null;
  try {
    const to = signingTo(link);
    if (to) return splitSignHint(to).as;
    return parseSignLink(link) ? signHandle(new URL(link).searchParams.get(SIGN_HINT_PARAM)) : null;
  } catch {
    return null;
  }
};

/** The same signing link rebuilt from checked parts, without the hint; null for anything that isn't one. */
export const cleanSignLink = (link: string | null | undefined): string | null => {
  const s = parseSignLink(link);
  if (s) return phoneSignUrl(s);
  try {
    const to = link ? signingTo(link) : null;
    const clean = to ? splitSignHint(to).to : null;
    return clean ? frameLink(clean) : null;
  } catch {
    return null;
  }
};

/** One account as this decision reads it. */
export type SignAccount = {
  id: string;
  /** The handle it is signed in to bChatX as, when it has been (chat/api.ts). The page will know it by this one. */
  session: string | null;
  /** Its other names (paymail name, on-chain names, chosen name), lower-case. */
  names: string[];
  /** How the wallet writes its name on screen. */
  label: string;
};

export type SignAsDecision = { kind: 'here' } | { kind: 'none' } | { kind: 'other'; id: string; me: string };

/**
 * Open it here, ask to switch, or ('none') open it here with one line. The bChatX sign-in wins over a name.
 *
 * ⚠ The names are caches: an account's may not have loaded, and a link may use an older handle. So 'none' never means
 * the account isn't in this wallet, and an active account with no known name may be the right one: nothing is said.
 */
export const signAsDecision = (
  as: string | null,
  current: string | null | undefined,
  accounts: readonly SignAccount[],
): SignAsDecision => {
  const me = accounts.find((a) => a.id === current);
  if (!as || !me || me.session === as) return { kind: 'here' };
  const other = (a: SignAccount) => a.id !== me.id;
  const signedIn = accounts.find((a) => other(a) && a.session === as);
  if (!signedIn && me.names.includes(as)) return { kind: 'here' };
  const found = signedIn ?? accounts.find((a) => other(a) && a.names.includes(as));
  if (found) return { kind: 'other', id: found.id, me: me.label };
  return me.session || me.names.length ? { kind: 'none' } : { kind: 'here' };
};

export const forAnotherLine = (as: string) => `This link is for $${as}. If that's another account, switch to it first.`;

// ─── The link, over the one reload ─────────────────────────────────────────────────────────────────────────────────

export const SIGN_AS_TTL_MS = 3 * 60_000;
const KEY = 'bwallet.signAs.next';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Next = { link: string; account: string; at: number };

const session = (): Store | null => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
};

/** Right before the switch reloads the app: this link opens next, on `account` only. False when it can't be kept. */
export const saveSignLinkForSwitch = (link: string, account: string, now = Date.now(), store = session()): boolean => {
  const clean = cleanSignLink(link);
  if (!clean || !account || !store) return false;
  try {
    store.setItem(KEY, JSON.stringify({ link: clean, account, at: now } satisfies Next));
    return true;
  } catch {
    return false;
  }
};

/**
 * The web wallet: does the address bar already hold this very link? It then opens again by itself after the reload, so
 * it must not be kept as well.
 */
export const addressHoldsLink = (link: string, address: string): boolean => {
  try {
    const u = new URL(address);
    const to = /^\/bapp\/bchatx\/?$/i.test(u.pathname) ? u.searchParams.get('to') : null;
    return !!to && cleanSignLink(frameLink(to)) === link;
  } catch {
    return false;
  }
};

let next: Next | null = null;

/** The reloaded app, once: what was kept, taken out of storage at once so no later reload can find it. */
export const takeStoredSignLink = (store = session()): void => {
  next = null;
  try {
    const raw = store?.getItem(KEY);
    if (!raw) return;
    store?.removeItem(KEY);
    const v = JSON.parse(raw) as Partial<Next> | null;
    const link = cleanSignLink(typeof v?.link === 'string' ? v.link : null);
    if (link && typeof v?.account === 'string' && typeof v.at === 'number')
      next = { link, account: v.account, at: v.at };
  } catch {
    /* nothing kept, or not ours */
  }
};
takeStoredSignLink();

/** The link to open now that `current` is the active account; once, or never for another account or after the time limit. */
export const signLinkAfterSwitch = (current: string | null | undefined, now = Date.now()): string | null => {
  if (!next || !current) return null;
  const n = next;
  next = null;
  const age = now - n.at;
  return n.account === current && age >= 0 && age <= SIGN_AS_TTL_MS ? n.link : null;
};

// ─── The question on screen ────────────────────────────────────────────────────────────────────────────────────────

export type SignAsAsk = {
  as: string;
  /** The active account's name, as the wallet writes it. */
  me: string;
  /** The account that has the handle. */
  target: string;
  link: string;
  /** "Stay": carry on as today. Absent when the page that asked is already open. */
  stay?: () => void;
};

let ask: SignAsAsk | null = null;
const listeners = new Set<() => void>();
export const currentSignAsk = () => ask;
export const onSignAsk = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
export const setSignAsk = (a: SignAsAsk | null) => {
  ask = a;
  listeners.forEach((l) => l());
};

type Reply = { success: true; data: unknown } | { success: false; error: string };

/**
 * bChatX, open in the frame on the wrong account, pressed "Switch account": `{ link, handles }`, the people who may
 * sign. When one of them is another account here, the wallet shows the same screen. Only while the page is on screen and
 * just after a real tap, so a page can't raise it by itself. The reply is always the same: it doesn't say whether the
 * screen came up, which would say whether one of those accounts is here.
 */
export const answerSignAs = (
  origin: string,
  args: unknown,
  deps: {
    current?: string;
    accounts: readonly SignAccount[];
    /** The person tapped a moment ago (realTap). */
    tapped: boolean;
    /** The frame is on screen. */
    visible: boolean;
    ask: (a: SignAsAsk) => void;
  },
): Reply => {
  if (!isBchatFrameOrigin(origin)) return { success: false, error: 'Not available for this app.' };
  const a = args as { link?: unknown; handles?: unknown } | null;
  const link = cleanSignLink(typeof a?.link === 'string' ? a.link : null);
  const handles = (Array.isArray(a?.handles) ? a.handles.slice(0, 20) : []).map(signHandle);
  if (link && deps.tapped && deps.visible)
    for (const as of handles) {
      const d = signAsDecision(as, deps.current, deps.accounts);
      if (as && d.kind === 'other') {
        deps.ask({ as, me: d.me, target: d.id, link });
        break;
      }
    }
  return { success: true, data: { received: true } };
};

/** A tap in the last moments, in the wallet or in a frame it holds (the browser tells the outer page too). */
export const realTap = (): boolean =>
  (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true;
