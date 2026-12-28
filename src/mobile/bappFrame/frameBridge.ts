/**
 * In-frame bApps: pure helpers (no DOM, no React) so they can be unit-tested.
 *
 * A bApp hosted in-frame is a cross-origin <iframe> inside the wallet WebView. The native
 * provider script is not injected into iframes, so the page reaches the wallet over the
 * BRC-100 XDM substrate (@bsv/sdk WalletClient's postMessage fallback):
 *   page → parent: { type: 'CWI', isInvocation: true, id, call, args }
 *   parent → page: { type: 'CWI', isInvocation: false, id, status: 'success', result }
 *                | { type: 'CWI', isInvocation: false, id, status: 'error', description, code }
 * Only origins in the bApps tile list may frame, and only the frame we created may call.
 */
import { isCWIEventName } from '@1sat/wallet-browser';
import { BCHAT_ORIGINS } from '../../services/bchatOrigin';
import { isMintPrivateAction, isMintPrivateCode } from '../../services/mintPrivateAction';
import { isBalanceSummaryAction } from '../../services/balanceSummary';
import { isCollectiblesSummaryAction } from '../../services/collectiblesRead';
import { isProveCollectibleAction } from '../../services/collectibleProofAction';
import { USER_DENIED_CODE, deniedMessage, isUserDenied } from '../../services/userDenied';
import { DENIED, failureFieldsOf, hasFailureClass } from '../../services/failureClass';
import { ONE_APPROVAL_SEAL } from '../../services/sealPass';
import { NATIVE_SEAL_ENABLED, PRIVATE_OFFERS_ENABLED } from '../storeBuild';
import { isSwapAction } from '../../services/swapAction';
import { isRefusalCode } from '../../services/refusalCodes';
import {
  CONFIRM_USER_CALL,
  LAST_VERIFICATION_CALL,
  SITE_CALL_TIMEOUT_CODE,
  VERIFICATION_TIMEOUT_CODE,
} from '../siteGate';
import { PRE_APPROVAL_CODED } from '../../services/preApprovalTimeout';

/** Exact origins (scheme://host[:port]) of the given URLs; invalid or non-https URLs are skipped. */
export const frameAllowlist = (urls: readonly string[]): Set<string> => {
  const out = new Set<string>();
  for (const u of urls) {
    try {
      const url = new URL(u);
      if (url.protocol === 'https:') out.add(url.origin);
    } catch {
      /* skip */
    }
  }
  return out;
};

/** True when `origin` is exactly one of the allowlisted origins (no suffix/prefix games). */
export const isAllowedFrameOrigin = (origin: string, allowlist: ReadonlySet<string>): boolean => {
  if (typeof origin !== 'string' || origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    // `origin` must already be a bare origin, not a URL with a path.
    if (parsed.origin !== origin || parsed.protocol !== 'https:') return false;
  } catch {
    return false;
  }
  return allowlist.has(origin);
};

/** The allowlisted origin of a URL to open in-frame, or null. */
export const frameOriginFor = (url: string, allowlist: ReadonlySet<string>): string | null => {
  try {
    const o = new URL(url).origin;
    return isAllowedFrameOrigin(o, allowlist) ? o : null;
  } catch {
    return null;
  }
};

export type XdmRequest = { id: string; call: string; args: Record<string, unknown> };

/**
 * bit-sign asks the frame `bitsign.capabilities` (its native-pad probe, bit-sign src/lib/native-pad.ts). The frame has
 * no native pad, so it says so at once (bChatX opens its own pad over the block straight away instead of waiting 3 s
 * for an answer that never came), and that the seal's sign and payment are approved on ONE sheet
 * (services/sealPass.ts). Answered by the frame host itself; it reaches no wallet code.
 */
export const FRAME_BITSIGN_CAPABILITIES_CALL = 'bitsign.capabilities';
/** bChatX asks the wallet for its session (chat/frameSession.ts). Must match bit-sign src/lib/frame-session-rules.ts. */
export const FRAME_SESSION_CALL = 'bchatx.frameSession';
/** bChatX says a signing link is for somebody else (chat/signAs.ts). Must match bit-sign src/lib/sign-account.ts. */
export const FRAME_SIGN_AS_CALL = 'bchatx.signAs';
/**
 * `frameSession`: this wallet answers `bchatx.frameSession` (chat/frameSession.ts), so bChatX in the frame signs in
 * as the wallet's account by itself. A wallet without it says nothing, and bChatX stops waiting at once.
 */
export const FRAME_BITSIGN_CAPABILITIES = Object.freeze({
  drawSignature: false,
  // One Seal sheet: bWalletX only; a store build has none, so bit-sign keeps its own two prompts (review 24, S1).
  [ONE_APPROVAL_SEAL]: NATIVE_SEAL_ENABLED,
  frameSession: true,
  // This wallet can offer to switch account for a signing link (chat/signAs.ts).
  signAs: true,
  // Private offers (window.CWI.swap over XDM: bwxSwapOffer / bwxSwapAccept / bwxSwapRelease): bWalletX only.
  privateOffers: PRIVATE_OFFERS_ENABLED,
});

const MAX_ID = 128;

/** Validates an XDM invocation; returns null for anything that is not a well-formed BRC-100 call. */
export const parseXdmRequest = (data: unknown): XdmRequest | null => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.type !== 'CWI' || d.isInvocation !== true) return null;
  if (typeof d.id !== 'string' || d.id.length === 0 || d.id.length > MAX_ID) return null;
  if (
    typeof d.call !== 'string' ||
    !(
      isCWIEventName(d.call) ||
      isMintPrivateAction(d.call) ||
      isBalanceSummaryAction(d.call) ||
      isCollectiblesSummaryAction(d.call) ||
      isProveCollectibleAction(d.call) ||
      d.call === LAST_VERIFICATION_CALL ||
      d.call === CONFIRM_USER_CALL ||
      d.call === FRAME_BITSIGN_CAPABILITIES_CALL ||
      d.call === FRAME_SESSION_CALL ||
      d.call === FRAME_SIGN_AS_CALL ||
      // Private offers: handleSiteCall admits them from bChatX in bWalletX and refuses them in a store build.
      isSwapAction(d.call)
    )
  )
    return null;
  const args = d.args === undefined ? {} : d.args;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  return { id: d.id, call: d.call, args: args as Record<string, unknown> };
};

/** The wallet's internal reply shape ({ success, data, error }) as an XDM response. */
export const toXdmResponse = (id: string, reply: unknown) => {
  const r = (typeof reply === 'object' && reply !== null ? reply : {}) as {
    success?: boolean;
    data?: unknown;
    error?: unknown;
    code?: unknown;
  };
  if (r.success === true) return { type: 'CWI', isInvocation: false, id, status: 'success', result: r.data } as const;
  // The user declined: the standard code, never the generic 1 (services/userDenied.ts).
  if (r.code === USER_DENIED_CODE || isUserDenied(r.error))
    return {
      type: 'CWI',
      isInvocation: false,
      id,
      status: 'error',
      description: deniedMessage(r.error),
      code: USER_DENIED_CODE,
      ...DENIED,
    } as const;
  const description = typeof r.error === 'string' && r.error ? r.error : 'Request failed';
  // Still starting up, unlock timed out, funding too slow: keep the code so the site can wait and retry. Matched by the
  // sentence too, since an internal reply may carry only the message (10 Dec 2026: bit-sign saw code 1 and gave up).
  const preApproval = PRE_APPROVAL_CODED.find(([message, code]) => r.code === code || description === message);
  const fields = failureFieldsOf(r);
  if (preApproval)
    return {
      type: 'CWI',
      isInvocation: false,
      id,
      status: 'error',
      description,
      code: preApproval[1],
      ...fields,
    } as const;
  // Every failure the wallet has classified keeps its own code (docs/BRC-100.md).
  if (hasFailureClass(r) && typeof r.code === 'string' && r.code)
    return { type: 'CWI', isInvocation: false, id, status: 'error', description, code: r.code, ...fields } as const;
  // wallet.mintPrivate refusals keep their code so the site can read it (services/mintPrivateAction.ts).
  // Timeouts keep their code so the site can offer Retry (mobile/siteGate.ts, docs/BIOMETRIC-GATE.md).
  // The wallet's own refusals (stale sheet, blocked site, payees unreadable…) keep theirs: never read as "you cancelled".
  if (
    isMintPrivateCode(r.code) ||
    isRefusalCode(r.code) ||
    r.code === SITE_CALL_TIMEOUT_CODE ||
    r.code === VERIFICATION_TIMEOUT_CODE
  )
    return { type: 'CWI', isInvocation: false, id, status: 'error', description, code: r.code } as const;
  return { type: 'CWI', isInvocation: false, id, status: 'error', description, code: 1 } as const;
};

/** @bsv/sdk walletErrors, for the failures it has a number for. Anything else is 1 (unknownError). */
const SDK_NUMBER: Readonly<Record<string, number>> = {
  ERR_UNSUPPORTED_REQUEST: 2,
  ERR_INVALID_HMAC: 3,
  ERR_INVALID_SIGNATURE: 4,
  ERR_ABORT_REFUSED: 8,
};
const SDK_NUMBER_BY_CLASS: Readonly<Record<string, number>> = {
  'uncertain-delivery': 5,
  'invalid-request': 6,
  'insufficient-funds': 7,
};
/** The SDK drops an error whose description is over 4096 bytes. */
const MAX_DESCRIPTION = 1000;

/**
 * The messages that answer one XDM call, in order. A success, or an error with a numeric code, is one message.
 *
 * An error with a string code is two. Current @bsv/sdk (2.8) ignores an error whose `code` isn't a number from 1 to
 * 255, so its caller waited for ever on a denial or a locked wallet. The first message is the one sites on older SDKs
 * and our own clients already read; the second, same id, has the SDK's number in `code` and ours in `errorCode`. A
 * client settles on the first it accepts and ignores the other.
 */
export const xdmMessages = (id: string, reply: unknown): object[] => {
  const first = toXdmResponse(id, reply);
  if (first.status !== 'error' || typeof first.code !== 'string') return [first];
  const cls = (first as { class?: string }).class ?? '';
  const code = SDK_NUMBER[first.code] ?? SDK_NUMBER_BY_CLASS[cls] ?? 1;
  return [first, { ...first, code, errorCode: first.code, description: first.description.slice(0, MAX_DESCRIPTION) }];
};

/**
 * Whether response headers let `parentOrigin` frame the page. CSP frame-ancestors wins over
 * X-Frame-Options when present (as browsers do). Conservative: anything unclear → false.
 */
export const framingAllowed = (headers: Record<string, string | undefined>, parentOrigin: string): boolean => {
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (typeof v === 'string') h[k.toLowerCase()] = v;

  const csp = h['content-security-policy'];
  const fa = csp
    ?.split(/[;,]/)
    .map((d) => d.trim())
    .filter((d) => /^frame-ancestors(\s|$)/i.test(d));
  if (fa && fa.length > 0) {
    // Every frame-ancestors directive present must allow us.
    return fa.every((d) => sourceListAllows(d.split(/\s+/).slice(1), parentOrigin));
  }
  const xfo = h['x-frame-options']?.trim().toLowerCase();
  if (!xfo) return true;
  return false; // DENY, SAMEORIGIN (we are never same-origin), ALLOW-FROM (unsupported) → refuse.
};

const sourceListAllows = (sources: string[], parentOrigin: string): boolean => {
  let parent: URL;
  try {
    parent = new URL(parentOrigin);
  } catch {
    return false;
  }
  return sources.some((raw) => {
    const s = raw.trim();
    if (s === '*') return parent.protocol === 'https:' || parent.protocol === 'http:';
    if (s === "'none'" || s === "'self'" || s.startsWith("'")) return false;
    // Scheme-only source, e.g. `capacitor:`.
    if (/^[a-z][a-z0-9+.-]*:$/i.test(s)) return s.toLowerCase() === parent.protocol;
    const m = s.match(/^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([^/:]+)(?::(\*|\d+))?(\/.*)?$/i);
    if (!m) return false;
    const [, scheme, wild, host, port] = m;
    if (scheme && `${scheme.toLowerCase()}:` !== parent.protocol) return false;
    const ph = parent.hostname.toLowerCase();
    const hl = host.toLowerCase();
    if (wild ? !ph.endsWith(`.${hl}`) : ph !== hl) return false;
    if (port && port !== '*' && port !== (parent.port || defaultPort(parent.protocol))) return false;
    return true;
  });
};

const defaultPort = (protocol: string) => (protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : '');

/**
 * In-frame wallet discovery (docs/BIOMETRIC-GATE.md). The brc100:requestWallet CustomEvent can't cross into a
 * cross-origin iframe, so bChatX's discovery found nothing in the phone frame (29 Oct 2026). The same names travel
 * by postMessage instead: the page posts { type: 'brc100:requestWallet' } to window.parent; the wallet answers (and
 * says so unasked once the frame loads) with { type: 'brc100:announceWallet', info }. info.substrate 'XDM' tells the
 * page to talk to it with `new WalletClient('XDM')`.
 */
export const isWalletRequestMessage = (data: unknown): boolean =>
  typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'brc100:requestWallet';

export const walletAnnounceMessage = (info: { name: string; icon: string; rdns: string; uuid: string }) =>
  ({
    type: 'brc100:announceWallet',
    info: { ...info, kind: 'in-app', substrate: 'XDM' },
  }) as const;

/**
 * Sibling origins a landing page hands off to (b_feedback #183/#185, 29 Oct 2026): treechat.com frames fine, but every
 * link on it goes to app.treechat.com, which sends X-Frame-Options: DENY, so the iframe showed
 * net::ERR_BLOCKED_BY_RESPONSE. Returns up to `max` other https origins under the same parent domain that the page
 * links to, so the probe can check those too.
 */
/**
 * The wallet's own app origins. They frame bApps and are never framed themselves (frame-ancestors 'none'), so a link to
 * one (bChatX's dock "Wallet" button → web.bwalletx.com) is never a hand-off the frame has to survive.
 */
const WALLET_APP_ORIGINS: ReadonlySet<string> = new Set([
  'https://web.bwalletx.com',
  'https://desktop.bwalletx.com',
  'https://beta.bwalletx.com',
]);

export const handoffOrigins = (html: string, pageUrl: string, max = 3): string[] => {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return [];
  }
  const parent = page.hostname.split('.').slice(-2).join('.');
  const out: string[] = [];
  for (const m of String(html || '').matchAll(/href\s*=\s*["']?(https:\/\/[^"'\s>]+)/gi)) {
    let u: URL;
    try {
      u = new URL(m[1]);
    } catch {
      continue;
    }
    const sibling = u.hostname === parent || u.hostname.endsWith(`.${parent}`);
    if (!sibling || u.origin === page.origin || out.includes(u.origin) || WALLET_APP_ORIGINS.has(u.origin)) continue;
    out.push(u.origin);
    if (out.length >= max) break;
  }
  return out;
};

/**
 * The sibling origins the frame probe checks before framing `pageUrl` (bappFrame.canFrame). None for bChatX: it is our
 * own bApp, the probe has already read its frame-ancestors on the origin being framed, and on its fallback origin
 * (chat.bwalletx.com) every link to the bwalletx.com family looked like a hand-off. Owner's iPhone, 4 Dec 2026 10:39Z:
 * the dock's web.bwalletx.com link (frame-ancestors 'none') refused the frame, the sign QR opened the native browser
 * instead, and the seal stopped after compose, as in November.
 */
export const framingProbeSiblings = (html: string, pageUrl: string, frameOrigin: string): string[] =>
  (BCHAT_ORIGINS as readonly string[]).includes(frameOrigin) ? [] : handoffOrigins(html, pageUrl);
