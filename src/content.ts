/* global chrome */

import { isCWIEventName } from '@1sat/wallet-browser';
import { isSpendingAuthAction } from './services/streamGrants';
import { isMintPrivateAction } from './services/mintPrivateAction';
import { isTwetchAction } from './mobile/twetch/twetchAction';
import { isSwapAction } from './services/swapAction';
import { isProveHoldingsAction } from './services/proveHoldingsAction';
import { isBalanceSummaryAction } from './services/balanceSummary';
import { isCollectiblesSummaryAction } from './services/collectiblesRead';
import { isProveCollectibleAction } from './services/collectibleProofAction';
import { isContactsAction } from './services/contactsAction';
import { isGetMailAction } from './services/mailReadAction';
import { isCallSessionAction } from './services/callSessionAction';
import { isConnectWithAction } from './services/connectWithAction';
import { isThemeOfferAction } from './services/themeOfferAction';
import { isOpenWalletAction } from './services/openWalletAction';
import { pressSense } from './services/pressSense';
import { CustomListenerName, RequestEventDetail, RequestParams } from './inject';
import { originatorForOrigin } from './services/originKey';
import {
  SHEET_BEAT,
  SHEET_TAMPERED_ACTION,
  TAMPER_POLL_MS,
  createPlaceWatch,
  sheetTamper,
  type SheetBeat,
  type SheetPlace,
} from './services/inPageTamper';
import { SHEET_THERE_ACTION } from './services/sheetPage';
import { PAGE_THERE_ACTION } from './services/pageThere';
import { SITE_LOOK_ASK_ACTION } from './services/siteLookTab';
import { cwiMessage, forwardCwiCall } from './services/cwiForward';
import { appWindowSense } from './services/appWindow';
import { ORIGIN_CODE, POLICY_BLOCKED } from './services/failureClass';
import { chromeLocalStore, markAndDetect } from './services/duplicateExtension';
import { APP_NAME, SUBSCRIPTIONS_ENABLED } from './mobile/storeBuild';
import { HANDOFF_ENABLED, HANDOFF_WEB_ORIGIN } from './mobile/passkey/extHandoff';
import {
  ROOM_PLAYING_ACTION,
  ROOM_PLAYING_TYPE,
  ROOM_QUERY_ACTION,
  ROOM_QUERY_TYPE,
  parseRoomPlaying,
  roomTabOrigin,
} from './mobile/chat/gameRoomLive';

console.log('🌱 Yours Wallet Loaded');

// inject.js runs as a MAIN-world content script (see manifest.json), so
// window.CWI is bound before any page script executes.

// Sub-frames (manifest all_frames, services/frameAccess.ts): the provider is offered only after the background,
// reading Chrome's own sender (frame origin, tab URL, document state), says this frame may use the wallet: an https
// frame inside an https top-level page. The MAIN-world script waits for FRAME_OK_EVENT before setting window.CWI.
// The background re-checks every call the same way, so a page faking FRAME_OK_EVENT gains nothing.
const IS_TOP_FRAME = window.top === window;
// A second wallet extension in this profile (services/duplicateExtension.ts): mark the page, note any other one.
if (IS_TOP_FRAME) {
  const store = chromeLocalStore();
  if (store) markAndDetect(document, chrome.runtime?.id, store);
}
let frameOk = IS_TOP_FRAME;
if (!IS_TOP_FRAME) {
  try {
    chrome.runtime.sendMessage({ action: 'bwxFrameCheck' }, (r: { ok?: boolean } | undefined) => {
      if (chrome.runtime.lastError || r?.ok !== true) return;
      frameOk = true;
      const send = () => self.dispatchEvent(new CustomEvent('bwalletx:frame-ok'));
      send();
      setTimeout(send, 300); // the MAIN-world script may not be listening yet
    });
  } catch {
    /* extension reloaded */
  }
}

/** This page or frame may not use the wallet: the request never left the page (docs/BRC-100.md). */
const originRefused = (error: string | undefined) => ({ success: false, error, code: ORIGIN_CODE, ...POLICY_BLOCKED });

/** Is this page in an installed app's window (services/appWindow.ts)? */
const inApp = appWindowSense(window.matchMedia?.bind(window));

/** Presses on this page, each good for one toggle of the wallet (services/pressSense.ts). */
const press = IS_TOP_FRAME ? pressSense(window) : undefined;

// Forward CWI requests from page to background service worker
self.addEventListener(CustomListenerName.YOURS_REQUEST, (e: Event) => {
  const { type, messageId, params: originalParams = {} } = (e as CustomEvent<RequestEventDetail>).detail;
  if (!type || !(isCWIEventName(type) || isSpendingAuthAction(type) || isMintPrivateAction(type) || isTwetchAction(type) || isSwapAction(type) || isProveHoldingsAction(type) || isBalanceSummaryAction(type) || isCollectiblesSummaryAction(type) || isProveCollectibleAction(type) || isGetMailAction(type) || isContactsAction(type) || isCallSessionAction(type) || isConnectWithAction(type) || isThemeOfferAction(type) || isOpenWalletAction(type))) return;
  // A theme offer must come from a tap on the page (read here, in the isolated world, where the page can't fake it).
  if (isThemeOfferAction(type) && !(navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive) {
    self.dispatchEvent(
      new CustomEvent(messageId, { detail: { success: false, error: 'Offer a theme from a tap on the page' } }),
    );
    return;
  }
  // Opening the wallet must come from a tap on the page too, and from the page itself (services/openWalletSite.ts).
  // One that may close it again needs a press of its own: a tap stays "active" for seconds.
  if (
    isOpenWalletAction(type) &&
    (!IS_TOP_FRAME || !(navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ||
      (!press?.take() && (originalParams as { toggle?: unknown } | null)?.toggle === true))
  ) {
    self.dispatchEvent(
      new CustomEvent(messageId, { detail: { success: false, error: 'Open the wallet from a tap on the page' } }),
    );
    return;
  }
  if (!frameOk) {
    self.dispatchEvent(
      new CustomEvent(messageId, { detail: originRefused(`${APP_NAME} only works inside a secure (https) site`) }),
    );
    return;
  }

  let params: RequestParams = {};

  if (Array.isArray(originalParams)) {
    params.data = originalParams;
  } else if (typeof originalParams === 'object') {
    params = { ...params, ...originalParams };
  }

  // Use originator at message level (BRC-100 standard). Keyed by origin: plain-http pages (other than loopback)
  // are refused so they never share an https site's grants or allowances (security review M3).
  const { originator, error } = originatorForOrigin(window.location.origin);
  if (!originator) {
    self.dispatchEvent(new CustomEvent(messageId, { detail: originRefused(error) }));
    return;
  }

  // Whether this call followed a tap: the wallet then asks again for something left unticked (services/leftUnticked.ts).
  const message = cwiMessage(type, params, originator, navigator, inApp());
  // Always answers the page, even when the extension was reloaded under this tab (services/cwiForward.ts).
  forwardCwiCall(chrome.runtime as unknown as Parameters<typeof forwardCwiCall>[0], message, (detail) =>
    self.dispatchEvent(new CustomEvent(messageId, { detail })),
  );
  try {
    siteThemeConnected();
  } catch {
    /* extension reloaded */
  }
});

// Connected-site theme (src/mobile/theme/connectTheme.ts): once this page has talked to the wallet, tell the
// background which theme it declares (<meta name="bwalletx-theme" content="npgx">), and again when that changes
// (@bwalletx/connect removes it on disconnect). Only the id is sent; the background takes the origin from Chrome
// and paints only a pack the wallet bundles. Top frame only.
let themeWatch: MutationObserver | undefined;
let themeTimer: ReturnType<typeof setInterval> | undefined;
let sentTheme: string | null | undefined;
// Path sub-themes (docs/SITE-THEME.md): a single-page app changing route re-sends, so the background reads the new
// path from Chrome's sender.url. Nothing about the path is taken from this message.
let sentPath: string | undefined;
// Told only because the background asked (services/siteLookTab.ts): this page hasn't called the wallet itself.
let themeAsked = false;
// It signed out, and hasn't called the wallet since: asked or not, nothing is told.
let siteSignedOut = false;
const sendSiteTheme = () => {
  const v = document.querySelector('meta[name="bwalletx-theme"]')?.getAttribute('content')?.trim() || null;
  const theme = v && v.length <= 32 ? v : null;
  if (theme === sentTheme && location.pathname === sentPath) return;
  sentPath = location.pathname;
  // The meta going away is NOT a disconnect (25 Oct 2026): a React re-render or a route to a page without it removes
  // it mid-session, and that made the wallet ask "Reconnect?" in the middle of a paid game. Sites post
  // bwallet:disconnect instead (below; services/reconnectGate.ts).
  sentTheme = theme;
  try {
    chrome.runtime.sendMessage({ action: 'bwxSiteTheme', theme, ...(themeAsked ? { asked: true } : {}) })?.catch(() => undefined);
  } catch {
    /* extension reloaded */
  }
};
function sendDisconnect() {
  // Signed out: stop telling the background about this page's theme until it talks to the wallet again
  // (siteThemeConnected). Before 27 Nov the watch kept running, so the meta change that comes with a sign-out
  // re-announced the page a moment later and the panel put the WEBSITE's look back on (RB on scammerscartel.com).
  themeWatch?.disconnect();
  themeWatch = undefined;
  if (themeTimer !== undefined) clearInterval(themeTimer);
  themeTimer = undefined;
  sentTheme = undefined;
  sentPath = undefined;
  themeAsked = false;
  siteSignedOut = true;
  try {
    chrome.runtime.sendMessage({ action: 'bwxSiteDisconnect' })?.catch(() => undefined);
  } catch {
    /* extension reloaded */
  }
}
// A site's own Disconnect button: window.postMessage({ type: 'bwallet:disconnect' }, location.origin). Top frame
// only; the background takes the origin from Chrome. It only makes the next identity-key request ask first.
window.addEventListener('message', (e: MessageEvent) => {
  if (e.source !== window || window.top !== window) return;
  if ((e.data as { type?: unknown } | null)?.type === 'bwallet:disconnect') sendDisconnect();
});
function siteThemeConnected() {
  siteSignedOut = false;
  if (themeAsked) {
    // Its own word now: told again as such.
    themeAsked = false;
    sentTheme = undefined;
    if (themeWatch) sendSiteTheme();
  }
  watchSiteTheme();
}
/** The background asks: a connected site whose page has said nothing, or that it no longer remembers. */
function siteThemeAsked() {
  if (siteSignedOut || window.top !== window) return;
  if (!themeWatch) themeAsked = true;
  sentTheme = undefined;
  if (themeWatch) sendSiteTheme();
  else watchSiteTheme();
}
function watchSiteTheme() {
  if (themeWatch || window.top !== window) return;
  themeWatch = new MutationObserver(sendSiteTheme);
  themeWatch.observe(document.head ?? document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['content', 'name'],
  });
  sendSiteTheme();
  themeTimer = setInterval(sendSiteTheme, 1000);
}

// bWalletX: tell the page whether to be the wallet websites connect to (window.CWI over another
// wallet such as Yours). Default on; Settings › Websites turns it off (src/brand/cwi.ts).
chrome.storage?.local.get('bwalletxTakeCwi', (r) => {
  const take = r?.bwalletxTakeCwi !== false;
  const send = () => self.dispatchEvent(new CustomEvent('bwalletx:cwi-pref', { detail: { take } }));
  send();
  setTimeout(send, 300); // the MAIN-world script may not be listening yet at document_start
});

// Live balance (docs/LIVE-BALANCE.md): a dApp that funded a session through this wallet (a TokenBlaster gun pack)
// may report what it spends from it with window.postMessage({ type: 'bwallet:session-spend', … }). Forwarded to the
// wallet page with this page's host; the page checks it against the sender origin and only lowers its meter.
// Never sent to wallet methods (background.ts ignores the action). Light pre-check and at most 20 a second here.
let liveSec = 0;
let liveN = 0;
window.addEventListener('message', (e: MessageEvent) => {
  if (e.source !== window || !frameOk || (e.data as { type?: unknown } | null)?.type !== 'bwallet:session-spend') return;
  const sec = Math.floor(Date.now() / 1000);
  if (sec !== liveSec) {
    liveSec = sec;
    liveN = 0;
  }
  if (++liveN > 20) return;
  try {
    chrome.runtime
      .sendMessage({ action: 'bwxSessionSpend', data: e.data, originator: window.location.host })
      ?.catch(() => undefined);
  } catch {
    /* extension reloaded: nothing to tell */
  }
});

// Subscribe with bWalletX (docs/SUBSCRIBE-API.md): the page posts { type: 'BWX_SUBSCRIBE', … } to itself. Forwarded
// to the open wallet page (side panel / popup), which takes the origin from Chrome's sender, never from here or the
// page. background.ts ignores the action. Only the page's own window (not a child frame); at most one in flight.
if (SUBSCRIPTIONS_ENABLED) {
  let subBusy = false;
  window.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: unknown; isInvocation?: unknown; id?: unknown } | null;
    if (e.source !== window || !IS_TOP_FRAME || d?.type !== 'BWX_SUBSCRIBE' || d.isInvocation !== true) return;
    const reply = (r: unknown) => window.postMessage(r, location.origin);
    const error = (description: string) =>
      reply({ type: 'BWX_SUBSCRIBE', isInvocation: false, id: d.id, status: 'error', description });
    if (subBusy) return error('Another subscription request is open');
    subBusy = true;
    try {
      chrome.runtime.sendMessage({ action: 'bwxSubscribe', data: d }, (r: unknown) => {
        subBusy = false;
        if (chrome.runtime.lastError || !r) return error('Open bWalletX (click its icon), then try again');
        reply(r);
      });
    } catch {
      subBusy = false;
      error('bWalletX was updated: reload this page');
    }
  });
}

// One player at a time (mobile/chat/gameRoomLive.ts): a bChatX room tab says whether it is playing the room's live
// video, so the side panel shows "Watching in tab" instead of a second player. Only bChatX origins, only the top
// frame, only the page's own window; the shape is checked here and again in the background (which takes the
// origin from Chrome). At most 5 a second.
let roomSec = 0;
let roomN = 0;
if (window.top === window && roomTabOrigin(location.origin)) {
  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window || e.origin !== location.origin) return;
    if ((e.data as { type?: unknown } | null)?.type !== ROOM_PLAYING_TYPE) return;
    const data = parseRoomPlaying(e.data);
    if (!data) return;
    const sec = Math.floor(Date.now() / 1000);
    if (sec !== roomSec) {
      roomSec = sec;
      roomN = 0;
    }
    if (++roomN > 5) return;
    try {
      chrome.runtime.sendMessage({ action: ROOM_PLAYING_ACTION, data })?.catch(() => undefined);
    } catch {
      /* extension reloaded */
    }
  });
}

// Passkey hand-off (notes/extension-passkey-handoff.md, VITE_SEEDLESS=1 builds only). web.bwalletx.com posts
// { type: 'BWX_EXT_HANDOFF', isInvocation: true, msg } to its own window; ONLY that exact origin, from its own window
// (not a child frame), is forwarded, over Chrome's internal route, to the background, which re-checks sender.origin
// and the one-time request. The reply carries only ok true/false. The words are never logged here.
if (HANDOFF_ENABLED) {
  window.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: unknown; isInvocation?: unknown; msg?: unknown } | null;
    if (e.source !== window || !IS_TOP_FRAME || e.origin !== HANDOFF_WEB_ORIGIN || d?.type !== 'BWX_EXT_HANDOFF') return;
    if (d.isInvocation !== true) return;
    const reply = (ok: boolean) =>
      window.postMessage({ type: 'BWX_EXT_HANDOFF', isInvocation: false, ok }, HANDOFF_WEB_ORIGIN);
    try {
      chrome.runtime.sendMessage({ action: 'bwxExtHandoff', data: d.msg }, (r: { ok?: boolean } | undefined) =>
        reply(!chrome.runtime.lastError && r?.ok === true),
      );
    } catch {
      reply(false);
    }
  });
}

// In-page wallet sheet (docs/ONE-SHEET-PERMISSIONS.md §3d). When the side panel can't open, the background asks
// for the wallet's own approval page (prompt.html, extension origin) as a sheet over this site. It sits in a
// closed shadow root, so the site's scripts can't reach the frame or read its address (which carries the
// one-time token); the page inside checks that token with the background and only arms its buttons once it is
// fully visible. Answers go from that page straight to the background, never through the site.
let sheetHost: HTMLElement | undefined;
let sheetToken: string | undefined;
let stopTamperWatch: (() => void) | undefined;
const hideSheet = () => {
  stopTamperWatch?.();
  stopTamperWatch = undefined;
  sheetHost?.remove();
  sheetHost = undefined;
  sheetToken = undefined;
};
/**
 * While the sheet shows, the page must not hide it in a way the visibility check can't see (services/inPageTamper.ts):
 * a mask, clip-path, filter, blend mode, opacity or transform on the host or any ancestor takes the sheet down at once
 * and the background moves the request to the wallet's own window. So does moving it, whatever moved it. Checked on
 * every DOM change and every 50 ms (a stylesheet rule changes no attribute); each look is told to the sheet, which
 * takes no click without a fresh one.
 */
const watchSheet = (host: HTMLElement, sheet: HTMLElement, tell: (place: number) => void) => {
  let done = false;
  const box = (el: HTMLElement) => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return { left, top, width, height };
  };
  const root = document.documentElement;
  const look = (): SheetPlace => ({
    attributes: [...host.attributes].map((a) => `${a.name}=${a.value}`).join('\n'),
    host: box(host),
    sheet: box(sheet),
    view: [window.innerWidth, window.innerHeight, root.clientWidth, root.clientHeight],
  });
  const placed = createPlaceWatch();
  let place = 0;
  const check = (timed = false) => {
    if (done || sheetHost !== host) return;
    const chain: CSSStyleDeclaration[] = [];
    for (let el: Element | null = host; el; el = el.parentElement) chain.push(getComputedStyle(el));
    let reason = host.isConnected ? sheetTamper(chain) : 'sheet removed';
    if (!reason) {
      const moved = placed(look());
      if (moved !== 'moved') {
        if (moved === 'window') place++;
        // A busy page can change its DOM hundreds of times a second: told at the clock's pace, and at once on a change.
        if (timed || moved) tell(place);
        return;
      }
      reason = 'sheet moved';
    }
    hideSheet();
    try {
      chrome.runtime.sendMessage({ action: SHEET_TAMPERED_ACTION, reason }).catch(() => undefined);
    } catch {
      /* extension reloaded */
    }
  };
  const mo = new MutationObserver(() => check());
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const timer = window.setInterval(() => check(true), TAMPER_POLL_MS);
  check(true);
  return () => {
    done = true;
    mo.disconnect();
    window.clearInterval(timer);
  };
};
const showSheet = (src: string) => {
  hideSheet();
  const host = document.createElement('div');
  // !important: a page's own stylesheet can't place it.
  host.setAttribute(
    'style',
    'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;',
  );
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .scrim{position:fixed;inset:0;background:rgba(0,0,0,.45)}
    .sheet{position:fixed;right:16px;bottom:16px;width:min(380px,calc(100vw - 32px));height:min(600px,calc(100vh - 32px));
      border-radius:20px;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.5);border:1px solid #ffffff1f;background:#010101}
    @media (max-width:520px){.sheet{right:0;bottom:0;width:100vw;height:min(620px,92vh);border-radius:20px 20px 0 0}}
    iframe{width:100%;height:100%;border:0;display:block;color-scheme:normal}`;
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  const sheet = document.createElement('div');
  sheet.className = 'sheet';
  const frame = document.createElement('iframe');
  frame.src = src;
  frame.title = 'bWalletX';
  frame.allow = 'usb; hid';
  sheet.appendChild(frame);
  root.append(style, scrim, sheet);
  (document.body ?? document.documentElement).appendChild(host);
  sheetHost = host;
  // Only this frame gets the beats, with the one-time token the page never sees.
  const { origin, searchParams } = new URL(src);
  const token = searchParams.get('inpage') ?? '';
  sheetToken = token;
  let loaded = false; // before that there is no one to tell, and Chrome logs an error on the page's console
  frame.addEventListener('load', () => (loaded = true));
  stopTamperWatch = watchSheet(host, sheet, (place) => {
    if (loaded) frame.contentWindow?.postMessage({ type: SHEET_BEAT, token, place } satisfies SheetBeat, origin);
  });
};
try {
  chrome.runtime.onMessage.addListener((msg: { action?: string; query?: string; page?: string; token?: string }, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (msg?.action === 'BWX_INPAGE_SHEET_SHOW' && typeof msg.query === 'string') {
      if (window.top !== window) return false; // only the top frame shows the sheet (and answers)
      if (msg.page !== location.origin) return false; // asked by the site that was here before this one
      // Always the wallet's own prompt page, never an address from the message.
      showSheet(`${chrome.runtime.getURL('prompt.html')}?${msg.query}`);
      sendResponse({ ok: true });
      return false;
    }
    // Is this very page, or frame, still there (services/pageThere.ts)? Being able to answer is the answer.
    if (msg?.action === PAGE_THERE_ACTION) {
      sendResponse({ there: true });
      return false;
    }
    // Which pack does this page name (services/siteLookTab.ts)? Answered to the background alone.
    if (msg?.action === SITE_LOOK_ASK_ACTION) {
      siteThemeAsked();
      return false;
    }
    // Is that sheet still on this page (services/sheetPage.ts)? A page that loaded again says no.
    if (msg?.action === SHEET_THERE_ACTION) {
      if (window.top !== window) return false;
      sendResponse({ there: !!sheetHost?.isConnected && msg.token === sheetToken });
      return false;
    }
    // The panel asks open bChatX room tabs to re-announce what they play (mobile/chat/gameRoomLive.ts).
    if (msg?.action === ROOM_QUERY_ACTION) {
      if (window.top === window && roomTabOrigin(location.origin))
        window.postMessage({ type: ROOM_QUERY_TYPE }, location.origin);
      return false;
    }
    if (msg?.action === 'BWX_EXIT_FULLSCREEN') {
      // A fullscreen page hides the wallet's approval surfaces; only the wallet's own background can ask.
      const wasFullscreen = !!document.fullscreenElement;
      if (wasFullscreen) document.exitFullscreen().catch(() => undefined);
      sendResponse({ ok: true, wasFullscreen });
      return false;
    }
    if (msg?.action === 'BWX_INPAGE_SHEET_HIDE') {
      if (window.top !== window) return false;
      hideSheet();
      sendResponse({ ok: true });
    }
    return false;
  });
} catch {
  /* extension reloaded */
}
