/**
 * The light half of `window.CWI.getCallSession()` (services/callSession.ts): the action name, the words and the one app
 * that may ask, with no wallet code, so the page script, the content script and the sheet can import them.
 */
export const GET_CALL_SESSION_ACTION = 'bwxGetCallSession';
export const isCallSessionAction = (type: unknown): boolean => type === GET_CALL_SESSION_ACTION;

/** bPhoneX, our own phone app. The exact origin, https only: nobody else can ask, not even to show the sheet. */
export const CALL_SESSION_APPS: Readonly<Record<string, string>> = { 'https://app.bphonex.com': 'bPhoneX' };
export const isCallSessionOrigin = (origin: unknown): origin is string =>
  typeof origin === 'string' && Object.hasOwn(CALL_SESSION_APPS, origin);
export const callAppName = (origin: string): string =>
  Object.hasOwn(CALL_SESSION_APPS, origin) ? CALL_SESSION_APPS[origin] : origin.replace(/^https:\/\//, '');

/** The sheet line, in the words the person reads. */
export const CALL_SESSION_LINE = 'Make and answer calls as you';
/** Said under it, in view: it is more than the line's own words. */
export const CALL_SESSION_NOTE = 'And see your recent calls';
export const CALL_SESSION_DETAIL =
  "And see your recent calls. People see your name when it rings them. It also sees your public identity (the key that names you) and who you blocked, and can block someone. It can't spend, read your chats or see your keys. End it any time in Connections.";
/** The reason the grant is stored with. */
export const CALL_SESSION_REASON = 'Make and answer calls as you';
/** What Connections and Settings call the grant (never the record name it is stored under). */
export const CALL_SESSION_LABEL = 'calls as you';
/** Prefix of the synthetic sheet line's request id (it rides the reconnect plumbing: RECONNECT_ID_PREFIX). */
export const CALL_SESSION_REQUEST_PREFIX = 'reconnect-call-session-';
export const isCallSessionRequestId = (id: string | undefined): boolean =>
  !!id && id.startsWith(CALL_SESSION_REQUEST_PREFIX);
/** Display-only protocol line the sheet request carries (no key is derived from it). */
export const CALL_SESSION_PROTOCOL_NAME = 'call session';

/** The wallet's own pages: the apps that can call as you, and calls that went on after a lock (callSession.ts). */
export const CALL_APPS_LIST = 'CALL_APPS_LIST';
export const CALL_APPS_END = 'CALL_APPS_END';
export const CALL_APPS_RUNNING = 'CALL_APPS_RUNNING';
export const CALL_APPS_HANG_UP = 'CALL_APPS_HANG_UP';
/** Everything this browser opened, or one account's (`me`), before its records or its keys are deleted. */
export const CALL_APPS_END_HERE = 'CALL_APPS_END_HERE';
export const CALL_APPS_ACTIONS: readonly string[] = [
  CALL_APPS_LIST,
  CALL_APPS_END,
  CALL_APPS_RUNNING,
  CALL_APPS_HANG_UP,
  CALL_APPS_END_HERE,
];

/**
 * From a page that is about to remove the wallet or an account: afterwards nothing on this device could end what our
 * phone app has open. Waited for only so long, and never a reason to stop the removal.
 */
export const endCallsHere = async (me?: string, ms = 4000): Promise<void> => {
  const rt = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
  if (!rt?.sendMessage) return;
  const asked = Promise.resolve(rt.sendMessage({ action: CALL_APPS_END_HERE, ...(me ? { me } : {}) }));
  await Promise.race([asked, new Promise((go) => setTimeout(go, ms))]).catch(() => undefined);
};

export type PageKey = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const COORDINATE = /^[A-Za-z0-9_-]{43}$/;
const IDENTITY_KEY = /^0[23][0-9a-f]{64}$/;
/**
 * The public half of the key the page made, and the account it made it for (`me`, its identity key, in lower case); null
 * when the call is malformed. A private key is refused, never read.
 */
export const readCallSessionRequest = (params: unknown): { key: PageKey; me: string } | null => {
  if (!params || typeof params !== 'object' || Object.keys(params).some((k) => k !== 'key' && k !== 'me')) return null;
  const { key, me: named } = params as { key?: unknown; me?: unknown };
  const me = typeof named === 'string' ? named.toLowerCase() : '';
  if (!IDENTITY_KEY.test(me)) return null;
  if (!key || typeof key !== 'object' || Object.keys(key).some((k) => !['kty', 'crv', 'x', 'y'].includes(k)))
    return null;
  const { kty, crv, x, y } = key as Record<string, unknown>;
  if (kty !== 'EC' || crv !== 'P-256' || typeof x !== 'string' || typeof y !== 'string') return null;
  return COORDINATE.test(x) && COORDINATE.test(y) ? { key: { kty, crv, x, y }, me } : null;
};

/** One line of "Apps that can call as you", as the wallet's pages get it. */
export type CallAppRow = {
  id: string;
  app: string;
  deviceName: string;
  /** Opened in this browser. */
  here: boolean;
  startedAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  /** Who it is talking to now, when a call is on. */
  call: string | null;
};
/** A call that went on after the wallet locked or moved to another account. */
export type RunningCall = { id: string; app: string };
