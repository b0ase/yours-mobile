/* eslint-disable @typescript-eslint/no-explicit-any */
import { IS_TAURI, openExternal } from './desktop/ipc';
import { isCWIEventName } from '@1sat/wallet-browser';
import { isMintPrivateAction } from '../services/mintPrivateAction';
import { isBalanceSummaryAction } from '../services/balanceSummary';
import { isCollectiblesSummaryAction } from '../services/collectiblesRead';
import { isProveCollectibleAction } from '../services/collectibleProofAction';
import { YoursNative, isNative } from './native';
import { MOBILE_EXTENSION_ID } from './protocol';
import { isReservedHost } from '../services/adminOriginator';
import { refusalCode } from '../services/reservedProtocols';
import { NOT_READY, ORIGIN_CODE, UNSUPPORTED_CODE, answerLost } from '../services/failureClass';
import { siteFailure, withFailureFields } from '../services/siteError';
import { signInBindingRefusal } from '../services/signInBinding';
import { signInRefused, tellSignInRefused } from '../services/signInRefused';
import { toast } from './toast';
import { isPairedHost, originatorForOrigin } from '../services/originKey';
import { liveBchatUrl } from '../services/bchatOrigin';
import {
  CONFIRM_USER_CALL,
  LAST_VERIFICATION_CALL,
  SITE_CALL_TIMEOUT_CODE,
  SITE_PAY_TIMEOUT_MS,
  gateFor,
  siteCallTimeoutFor,
  withSiteCeiling,
} from './siteGate';
import { siteGate as nativeSiteGate } from './siteGateNative';
import type { SiteGate } from './siteGate';
import { answerDappBitsign } from './bappFrame/frameBitsign';
import { PRIVATE_OFFERS_ENABLED, SITE_MARKET_ACTIONS_ENABLED } from './storeBuild';
import type { AccountAsk } from '../services/forAccount';
import { SWAP_ACCEPT_ACTION, SWAP_OFFER_ACTION, isSwapAction, isSwapOrigin } from '../services/swapAction';

// Swappable for tests only (dappBrowser.gate.test.ts).
let siteGate: Pick<SiteGate, 'check' | 'lastVerification'> & Partial<Pick<SiteGate, 'extendPass'>> = nativeSiteGate;
let ceilingFor = siteCallTimeoutFor;
export const __setSiteGateForTests = (g: typeof siteGate, ceiling?: typeof ceilingFor) => {
  siteGate = g;
  if (ceiling) ceilingFor = ceiling;
};

type TimeoutAnswer = { success?: boolean; data?: { cancelled?: number; committed?: boolean } } | undefined;
/** Tells the background a site's call timed out (it closes that site's sheets). Wallet page context only. */
let siteTimedOut: (originator: string) => Promise<TimeoutAnswer> = async () => undefined;
export const setSiteTimeoutNotifier = (fn: typeof siteTimedOut) => {
  siteTimedOut = fn;
};
/** Close a caller's open sheets: nothing it asked for can be approved after this. */
export const closeSiteSheets = async (originator: string): Promise<void> => {
  await siteTimedOut(originator).catch(() => undefined);
};

/**
 * In-app dApp browser. Each site is a hub endpoint whose sender origin is the
 * site's real origin (reported by the native WebView), so background.ts
 * treats it exactly as it treats a content script: originator must match
 * sender.origin, and every sensitive call goes through the permission prompts.
 */

type ContextFactory = (id: string, origin: string, url: string) => any;

let providerSource: Promise<string> | undefined;
let open = false;
let hiddenForOverlay = false;
let overlayCount = 0;
const contexts = new Map<string, any>();
const lastUrls = new Map<string, string>();

/** Last page URL a site was on when it called the wallet (this session), e.g. to reopen bChat where it was. */
export const lastUrlFor = (origin: string) => lastUrls.get(origin);

export const isDappBrowserOpen = () => open;

/**
 * ⚠ EVERY bChatX PAGE OPENS IN THE bApp FRAME ON THE PHONE (owner's iPhone, 3 Nov 2026, 05:36Z): he tapped a document
 * card in the Chat tab, which opened chat.bwalletx.com in THIS native dApp browser; there the seal's approval sheet
 * was answered and the wallet then sat on "Waiting for request…" for minutes with nothing committed. DocSignButton and
 * PendingDocBanner already went to the frame; every other way in (card links, window.open, room links) came here.
 * Now any bChatX page URL is handed to the frame (bappFrame.openBapp) unless the caller is the frame's own fallback.
 */
export const isBchatPageUrl = (raw: string): boolean => {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'www.bchatx.com' || host === 'bchatx.com' || host === 'chat.bwalletx.com';
  } catch {
    return false;
  }
};

export const openDappBrowser = async (rawUrl: string, opts: { noFrame?: boolean } = {}) => {
  if (isNative && !opts.noFrame && isBchatPageUrl(rawUrl)) {
    const { openBapp } = await import('./bappFrame/bappFrame');
    return openBapp('bChatX', rawUrl);
  }
  // bChatX links follow the live origin (chat.bwalletx.com while www.bchatx.com is unreachable). Sync: pop-up blockers.
  const url = liveBchatUrl(rawUrl);
  // Web wallet and extension: no in-app browser, and dapp-provider.js isn't in those builds. Open a tab
  // straight away, inside the tap, or Safari's pop-up blocker eats it (owner, 6 Oct 2026: ChangeNOW and
  // Alchemy Pay "don't open anything" on the web).
  if (!isNative) {
    window.open(url, '_blank', 'noopener');
    return;
  }
  providerSource ??= fetch(new URL('dapp-provider.js', document.baseURI)).then((r) => {
    if (!r.ok) throw new Error('dapp-provider.js missing from the app bundle');
    return r.text();
  });
  await YoursNative.browserOpen({ url, provider: await providerSource });
  open = true;
  // Opened (or re-shown) while a prompt is up: stay behind it until it closes.
  hiddenForOverlay = false;
  onOverlayCountChanged(overlayCount);
};

/** Wallet-drawn sheets (the subscribe sheet) up right now; counted like overlays. */
let sheets = 0;
export const sheetOverBrowser = (on: boolean) => {
  sheets = Math.max(0, sheets + (on ? 1 : -1));
  onOverlayCountChanged(overlayCount);
};

/** One line from the wallet about the site on screen. The full-screen browser covers the wallet, so it steps aside. */
const showOverSite = (words: string) => {
  sheetOverBrowser(true);
  toast(words, 4500);
  setTimeout(() => sheetOverBrowser(false), 4500);
};

/** Approval prompts render in the wallet WebView, under the browser: step it aside. */
export const onOverlayCountChanged = (raw: number) => {
  overlayCount = raw;
  const count = raw + sheets;
  if (!open) return;
  if (count > 0 && !hiddenForOverlay) {
    hiddenForOverlay = true;
    void YoursNative.browserSetHidden({ hidden: true });
  } else if (count === 0 && hiddenForOverlay) {
    hiddenForOverlay = false;
    void YoursNative.browserSetHidden({ hidden: false });
  }
};

let contextFactory: ContextFactory | undefined;

/** Refused here, before the wallet saw it: the code goes to the site with the sentence (docs/BRC-100.md). */
const refused = (message: string, code: string) => Object.assign(new Error(message), { code });

/**
 * One wallet call from a site, on behalf of `origin` (already verified by the caller: the native
 * WebView's frame info, or a postMessage from our own bApp iframe). Returns the wallet's
 * { success, data, error } reply. Shared by the full-screen browser and in-frame bApps.
 */
export const handleSiteCall = async (
  origin: string,
  url: string,
  type: string,
  params: unknown,
  paired = false,
  /** The page's word that the call followed a tap (services/leftUnticked.ts); undefined when it said nothing. */
  tap?: boolean,
  /** The account a paired site's payment is for, and until when (services/forAccount.ts); the caller checked it once. */
  accountAsk?: AccountAsk,
) => {
  if (!contextFactory) throw refused('Wallet not ready', NOT_READY);
  const o = new URL(origin);
  // Phone-paired sessions have their own permission key (originKey.ts pairedOrigin); only they may use it.
  if (isPairedHost(o.hostname) !== paired) throw refused('Reserved originator', ORIGIN_CODE);
  // https only (plus loopback http for development): plain http must not share an https site's grants (M3).
  const key = originatorForOrigin(o.origin);
  if (!key.originator) throw refused(key.error ?? 'Invalid origin', ORIGIN_CODE);
  // A site at http://yours-mobile/ would carry the wallet's own admin originator (security review H1).
  if (isReservedHost(o.host, MOBILE_EXTENSION_ID)) throw refused('Reserved originator', ORIGIN_CODE);
  // window.CWI.getLastVerification() (docs/BIOMETRIC-GATE.md): this origin's last gated call, non-secret.
  if (type === LAST_VERIFICATION_CALL) return { success: true, data: siteGate.lastVerification(o.origin) };
  // confirmUser: the same gate, asked by the site before a Sign or Seal sheet (bChatX). Reaches no wallet code.
  if (type === CONFIRM_USER_CALL)
    try {
      return { success: true, data: { verifiedBy: await siteGate.check(o.origin, type) } };
    } catch (e) {
      const err = e as { message?: string; code?: string; status?: number };
      return { success: false, error: err.message || 'Not confirmed', code: err.code, status: err.status };
    }
  // Private offers (window.CWI.swap, services/swapSite.ts): bWalletX only. PRIVATE_OFFERS_ENABLED is a literal, so a
  // store build drops this branch and the call is refused just below, as before (storeBuild.test.ts A7.10).
  if (PRIVATE_OFFERS_ENABLED && !paired && isSwapAction(type)) return siteSwap(o, url, type, params, key.originator);
  // wallet.mintPrivate (services/mintPrivateSite.ts), the two read-only summaries (services/balanceSummary.ts,
  // services/collectiblesSummary.ts) and the collectible proof (services/collectibleProof.ts) are the only non-standard
  // calls sites may make here.
  if (
    !isCWIEventName(type) &&
    !isMintPrivateAction(type) &&
    !isBalanceSummaryAction(type) &&
    !isCollectiblesSummaryAction(type) &&
    !isProveCollectibleAction(type)
  )
    throw refused(`Unsupported request: ${type}`, UNSUPPORTED_CODE);
  // Sign-in signatures are bound to this verified origin (services/signInBinding.ts): another site's challenge, or the
  // SSO hub's protocol from anywhere but the hub, is refused here, before the Face ID gate and any sheet. background.ts
  // checks again with the sender origin this call carries.
  const signIn = signInBindingRefusal(type, params, o.origin);
  if (signIn) {
    tellSignInRefused(signInRefused(type, params, o.origin, signIn), showOverSite);
    return { success: false, error: signIn, code: refusalCode(signIn) };
  }
  const chrome = contextFor(o, url);
  // Store edition (CTO, A9): a site's purchase, listing or cancelled listing is refused BEFORE Face ID, by the same
  // check the wallet-side backstop runs (services/storeMarketGate.ts storeMarketRefusal). SITE_MARKET_ACTIONS_ENABLED is
  // a literal, so the branch and its import are not in a bWalletX bundle.
  if (!SITE_MARKET_ACTIONS_ENABLED && type === 'createAction') {
    const gate = await import('../services/storeMarketGate');
    if (await gate.storeMarketRefusal(params)) return { success: false, error: gate.STORE_MARKET_REFUSAL };
  }
  // Sign / pay: Face ID, fingerprint or the phone passcode first (siteGate.ts). One prompt per user action;
  // cancel = the standard denial, no answer = a timeout error. Never reaches the wallet unless it passed.
  // Ungated calls skip it entirely (no extra await on the hot path).
  if (gateFor(type))
    try {
      await siteGate.check(o.origin, type);
    } catch (e) {
      const err = e as { message?: string; code?: string; status?: number };
      return { success: false, error: err.message || 'Not confirmed', code: err.code, status: err.status };
    }
  // originator is derived from the verified origin, as content.ts derives it from window.location.host.
  // Every call settles: a step that never answers (bChatX's endless "Sealing…", 29 Oct 2026) becomes a timeout.
  const work = Promise.resolve(
    chrome.runtime.sendMessage({
      action: type,
      params: params ?? {},
      originator: key.originator,
      ...(typeof tap === 'boolean' ? { tap } : {}),
      ...(accountAsk ? { accountAsk } : {}),
    }),
  );
  const first = await withSiteCeiling(work, ceilingFor(type));
  // The person approved this site's one Seal sheet (services/sealPass.ts): its seal payment, next, rides the same
  // Face ID however long the sheet was read. The marker is the background's, never the site's, and is not passed on.
  if (type === 'createSignature' && (first as { sealApproved?: unknown } | undefined)?.sealApproved === true) {
    siteGate.extendPass?.(o.origin);
    const { sealApproved: _drop, ...rest } = first as Record<string, unknown>;
    void _drop;
    return rest;
  }
  if ((first as { code?: unknown } | undefined)?.code !== SITE_CALL_TIMEOUT_CODE) return first;
  // Timed out: close this site's open sheets so nothing can be approved after the site was told "timed out".
  const answer = await withSiteCeiling(
    siteTimedOut(key.originator).catch(() => undefined),
    5_000,
  ).catch(() => undefined);
  const data = (answer as TimeoutAnswer)?.data;
  // A payment already approved (no sheet left to close) may still broadcast: never report a timeout for it, wait
  // for its real answer (owner, 29 Oct 2026). Unknown (no answer): sheets expire at 60 s, long before the 300 s
  // limit, so anything still running was approved; wait too.
  if (gateFor(type)?.kind === 'pay' && (data?.committed || !data)) return work;
  return first;
};

/** This site's hub endpoint (its sender origin is the site's real origin, so background.ts sees a web page). */
const contextFor = (o: URL, url: string) => {
  if (!contextFactory) throw refused('Wallet not ready', NOT_READY);
  if (url.startsWith(o.origin)) lastUrls.set(o.origin, url);
  let chrome = contexts.get(o.origin);
  if (!chrome) {
    chrome = contextFactory(`dapp:${o.origin}`, o.origin, url);
    contexts.set(o.origin, chrome);
  }
  return chrome;
};

/**
 * A private offer from bChatX (window.CWI.swap.offer / accept / release). The wallet runs the extension's own path
 * (background.ts → services/swapSite.ts → mobile/p2p/swap/swapActions.ts) with its own sheet, which shows the
 * counterparty, the contract hash and the private-agreement line. Face ID first, like any signature (offer) or
 * payment (accept); release only puts held tokens back, so it has no gate. runSiteSwap answers within its own
 * 5 minute limit, so the ceiling here only catches a wallet that never answers at all.
 */
const siteSwap = async (o: URL, url: string, type: string, params: unknown, originator: string) => {
  if (!isSwapOrigin(o.origin))
    return { success: false, error: 'Private offers are only available in bChatX', code: 'ORIGIN' };
  const gate = type === SWAP_ACCEPT_ACTION ? 'createAction' : type === SWAP_OFFER_ACTION ? 'createSignature' : null;
  if (gate)
    try {
      await siteGate.check(o.origin, gate);
    } catch (e) {
      const err = e as { message?: string; code?: string; status?: number };
      return { success: false, error: err.message || 'Not confirmed', code: err.code, status: err.status };
    }
  const chrome = contextFor(o, url);
  return withSiteCeiling(
    Promise.resolve(chrome.runtime.sendMessage({ action: type, params: params ?? {}, originator })),
    SITE_PAY_TIMEOUT_MS + 15_000,
  );
};

/**
 * The answer to one request from the in-app browser's page, as the JSON the native bridge carries. Always an answer: a
 * failure has its code and class (docs/BRC-100.md).
 */
export const answerBrowserRequest = async (req: { origin: string; url?: string; payload: string }): Promise<string> => {
  let response: unknown;
  let call = '';
  try {
    const { type, params, tap } = JSON.parse(req.payload) as { type: string; params?: unknown; tap?: boolean };
    call = type;
    // Subscribe with bWalletX (docs/SUBSCRIBE-API.md): origin from the native WebView, never the page.
    // SUBSCRIPTIONS_ENABLED written out (literal env) so the minifier drops it from a store bundle.
    if (
      !(
        import.meta.env.VITE_STORE_BUILD === '1' ||
        import.meta.env.VITE_CHANNEL === 'ios-store' ||
        import.meta.env.VITE_CHANNEL === 'android-play'
      ) &&
      type === 'BWX_SUBSCRIBE'
    )
      response = await (await import('./pots/siteSubscribe')).answerSiteSubscribe(req.origin, params);
    // bit-sign phone signing (bappFrame/frameBitsign.ts): the wallet's card-back pad; returns a drawing only.
    else
      response =
        (await answerDappBitsign(req.origin, type, params, { cover: sheetOverBrowser })) ??
        (await handleSiteCall(req.origin, req.url ?? '', type, params, false, tap));
  } catch (error) {
    response = siteFailure(call, error);
  }
  return JSON.stringify(withFailureFields(call, response ?? answerLost(call, 'No response from wallet')));
};

export const initDappBrowser = (createContext: ContextFactory) => {
  contextFactory = createContext;
  if (!isNative) return;

  void YoursNative.addListener('browserClosed', () => {
    open = false;
    hiddenForOverlay = false;
  });

  void YoursNative.addListener('browserRequest', async (req) => {
    const response = await answerBrowserRequest(req);
    await YoursNative.browserRespond({ requestId: req.requestId, response });
  });
};

/** Route a context's window.open(http[s]) into the dApp browser. */
export const routeWindowOpen = (win: Window) => {
  if (IS_TAURI) return routeWindowOpenDesktop(win);
  if (!isNative) return;
  const original = win.open.bind(win);
  win.open = ((url?: string | URL, target?: string, features?: string) => {
    const raw = url === undefined ? '' : String(url);
    const href = raw === '' ? '' : new URL(raw, win.location.href).href;
    if (/^https?:/i.test(href)) {
      openDappBrowser(href).catch((error) => console.error('[dapp browser]', error));
      return null;
    }
    return original(url, target, features);
  }) as typeof win.open;
};

/** Desktop (Tauri): the webview opens no windows of its own; web links go to the default browser. */
const routeWindowOpenDesktop = (win: Window) => {
  const original = win.open.bind(win);
  win.open = ((url?: string | URL, target?: string, features?: string) => {
    const raw = url === undefined ? '' : String(url);
    const href = raw === '' ? '' : new URL(raw, win.location.href).href;
    if (/^(https?|mailto):/i.test(href)) {
      openExternal(href).catch((error) => console.error('[desktop] open link', error));
      return null;
    }
    return original(url, target, features);
  }) as typeof win.open;
};
