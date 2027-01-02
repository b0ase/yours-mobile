/**
 * What a person is told, and what is logged, when a page's sign-in or service link is refused before any sheet
 * (signInBinding.ts, frameAccess.ts). The page gets the refusal as its error; without this the person saw nothing.
 *
 * The log names the two origins and the reason. Never the text, the nonce or anything else the page sent: the origin
 * the text names is parsed, so only an origin can get through.
 */
import { canonicalOrigin, isBoundSignCall } from './signInBinding';

export const OTHER_SITE_WORDS = 'This page asked to sign you in to a different site. Nothing was signed.';
export const EXPIRED_WORDS = 'That sign-in ran out. Nothing was signed. Try again on the page.';
export const UNKNOWN_WORDS = 'This page asked for a sign-in the wallet does not recognise. Nothing was signed.';
export const FRAMED_WORDS =
  'This page is inside another site, so it can’t sign you in there. Open it on its own. Nothing was signed.';

/** The one origin the text names on its "Origin:" line, or null. */
export const namedOrigin = (args: unknown): string | null => {
  const data = (args as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length > 2048) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(data as number[]));
    const u = new URL(/^Origin: (\S+)$/m.exec(text)?.[1] ?? '');
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
};

export type SignInRefused = { asking: string; named: string; why: string; words: string };

/** The refusal as told and logged; null when the call was no sign-in or link signature (nothing to say). */
export const signInRefused = (
  method: string,
  args: unknown,
  callerOrigin: string | undefined | null,
  refusal: string,
  framedIn?: string,
): SignInRefused | null => {
  if (!isBoundSignCall(method, args)) return null;
  const asking = canonicalOrigin(callerOrigin) ?? 'unknown';
  const named = namedOrigin(args);
  const words = framedIn
    ? FRAMED_WORDS
    : named !== asking && named
      ? OTHER_SITE_WORDS
      : refusal.endsWith('expired')
        ? EXPIRED_WORDS
        : UNKNOWN_WORDS;
  return { asking, named: named ?? 'none', why: framedIn ? `framed in ${framedIn}` : refusal, words };
};

/** One line on screen per site a minute at most: a page that keeps asking can't keep a notice up. */
export const NOTICE_EVERY_MS = 60_000;
const told = new Map<string, number>();

/** Log it, and tell the person through `show`. */
export const tellSignInRefused = (r: SignInRefused | null, show: (words: string) => void, now = Date.now()): void => {
  if (!r) return;
  console.warn('[sign-in] refused', { asking: r.asking, named: r.named, why: r.why });
  const last = told.get(r.asking);
  if (last !== undefined && now - last < NOTICE_EVERY_MS) return;
  if (told.size > 200) told.clear();
  told.set(r.asking, now);
  try {
    show(r.words);
  } catch {
    /* the refusal stands whether or not it could be shown */
  }
};

export const __resetToldForTests = () => told.clear();
