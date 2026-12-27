/**
 * Injected at document start into pages opened in the in-app dApp browser.
 * Mobile counterpart of the extension's inject.js + content.js: upstream's
 * inject/cwi give the page window.CWI, and requests go to the native bridge
 * instead of chrome.runtime. The origin is attached natively, not here.
 */
import { isCWIEventName } from '@1sat/wallet-browser';
import { isSpendingAuthAction } from '../../services/streamGrants';
import { isMintPrivateAction } from '../../services/mintPrivateAction';
import { isBalanceSummaryAction } from '../../services/balanceSummary';
import { isCollectiblesSummaryAction } from '../../services/collectiblesRead';
import { isProveCollectibleAction } from '../../services/collectibleProofAction';
import { CustomListenerName, type RequestEventDetail, type RequestParams } from '../../inject';
import { CWI } from '../../cwi';
import { UNREACHABLE_CODE, answerLost, notDelivered } from '../../services/failureClass';
import { replyError } from '../../services/userDenied';
import { announceWallet } from '../../brand/discovery';
import { CONFIRM_USER_CALL, LAST_VERIFICATION_CALL } from '../siteGate';
import { APP_NAME, SUBSCRIPTIONS_ENABLED, isBWalletX } from '../storeBuild';
import { isSwapAction } from '../../services/swapAction';
import { isBitsignAction } from '../pair/bitsignCalls';
import { BCHAT_ORIGINS } from '../../services/bchatOrigin';
import bIcon from '../../../assets/bwallet-ext/icon128.png?inline';
import bxIcon from '../../../assets/bwalletx-ext/icon128.png?inline';

type AndroidBridge = { postMessage: (data: string) => void; onmessage: ((e: { data: string }) => void) | null };
type IosBridge = { postMessage: (data: string) => Promise<string> };

const w = window as unknown as {
  yoursNative?: AndroidBridge;
  webkit?: { messageHandlers?: { yours?: IosBridge } };
};

const pending = new Map<string, (response: string) => void>();
let seq = 0;

if (w.yoursNative) {
  w.yoursNative.onmessage = (e) => {
    const { id, response } = JSON.parse(e.data) as { id: string; response: string };
    pending.get(id)?.(response);
    pending.delete(id);
  };
}

const send = (payload: string): Promise<string> => {
  const ios = w.webkit?.messageHandlers?.yours;
  if (ios) return ios.postMessage(payload);
  const android = w.yoursNative;
  if (!android)
    return Promise.reject(Object.assign(new Error('Wallet bridge unavailable'), { code: UNREACHABLE_CODE }));
  return new Promise((resolve) => {
    const id = String(++seq);
    pending.set(id, resolve);
    android.postMessage(JSON.stringify({ id, payload }));
  });
};

self.addEventListener(CustomListenerName.YOURS_REQUEST, (e: Event) => {
  const { type, messageId, params: originalParams = {} } = (e as CustomEvent<RequestEventDetail>).detail;
  if (
    !type ||
    !(
      isCWIEventName(type) ||
      isSpendingAuthAction(type) ||
      isMintPrivateAction(type) ||
      isBalanceSummaryAction(type) ||
      isCollectiblesSummaryAction(type) ||
      isProveCollectibleAction(type) ||
      (type as string) === LAST_VERIFICATION_CALL ||
      (type as string) === CONFIRM_USER_CALL ||
      isBitsignAction(type) ||
      // window.CWI.swap (cwi.ts attachSwap): private offers from bChatX. The wallet checks the origin itself (from the
      // WebView) and a store build refuses the call, so the page gets an answer instead of waiting forever.
      isSwapAction(type)
    )
  )
    return;

  let params: RequestParams = {};
  if (Array.isArray(originalParams)) params.data = originalParams;
  else if (typeof originalParams === 'object') params = { ...params, ...originalParams };

  const reply = (detail: unknown) => self.dispatchEvent(new CustomEvent(messageId, { detail }));
  // Whether this call followed a tap: the wallet then asks again for something left unticked (services/leftUnticked.ts).
  const tap = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive;
  send(JSON.stringify({ type, params, ...(tap === undefined ? {} : { tap }) }))
    .then((response) => reply(JSON.parse(response)))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // No bridge: never sent. Anything else went over and the answer was lost, so a payment is uncertain.
      const unsent = (error as { code?: unknown } | null)?.code === UNREACHABLE_CODE;
      reply(unsent ? notDelivered(message) : answerLost(type, message));
    });
});

// Subscribe with bWalletX (docs/SUBSCRIBE-API.md): the page posts { type: 'BWX_SUBSCRIBE', … } to itself (at the top
// level window.parent is window). Only the page's own window, never a child frame. The wallet attaches the origin
// natively; the reply comes back to this window. bWalletX only.
if (SUBSCRIPTIONS_ENABLED) {
  window.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: unknown; isInvocation?: unknown; id?: unknown } | null;
    if (e.source !== window || d?.type !== 'BWX_SUBSCRIBE' || d.isInvocation !== true) return;
    const fallback = (description: string) => ({
      type: 'BWX_SUBSCRIBE',
      isInvocation: false,
      id: d.id,
      status: 'error',
      description,
    });
    send(JSON.stringify({ type: 'BWX_SUBSCRIBE', params: d }))
      .then((r) => JSON.parse(r) as unknown)
      .catch((err: unknown) => fallback(err instanceof Error ? err.message : String(err)))
      .then((reply) => window.postMessage(reply ?? fallback('No answer'), location.origin));
  });
}

// window.CWI.getLastVerification() (docs/BIOMETRIC-GATE.md): how this site's last sign/pay was confirmed, non-secret.
(CWI as unknown as Record<string, unknown>).getLastVerification = () =>
  new Promise((resolve, reject) => {
    const messageId = `${LAST_VERIFICATION_CALL}-${Date.now()}-${Math.random()}`;
    self.addEventListener(
      messageId,
      (e) => {
        const d = (e as CustomEvent<{ success?: boolean; data?: unknown; error?: string }>).detail;
        if (d?.success) resolve(d.data ?? null);
        else reject(replyError({ ...d, error: d?.error || 'Request failed' }));
      },
      { once: true },
    );
    self.dispatchEvent(
      new CustomEvent(CustomListenerName.YOURS_REQUEST, {
        detail: { messageId, type: LAST_VERIFICATION_CALL, params: {} },
      }),
    );
  });

// window.CWI.confirmUser() (docs/BIOMETRIC-GATE.md): Face ID / fingerprint / passcode (or the wallet password) before
// a site's Sign or Seal sheet. Resolves { verifiedBy }; rejects with the standard denial or the timeout error.
(CWI as unknown as Record<string, unknown>).confirmUser = () =>
  new Promise((resolve, reject) => {
    const messageId = `${CONFIRM_USER_CALL}-${Date.now()}-${Math.random()}`;
    self.addEventListener(
      messageId,
      (e) => {
        const d = (
          e as CustomEvent<{ success?: boolean; data?: unknown; error?: string; code?: string; status?: number }>
        ).detail;
        if (d?.success) resolve(d.data ?? null);
        else reject(replyError({ ...d, error: d?.error || 'Not confirmed' }));
      },
      { once: true },
    );
    self.dispatchEvent(
      new CustomEvent(CustomListenerName.YOURS_REQUEST, {
        detail: { messageId, type: CONFIRM_USER_CALL, params: {} },
      }),
    );
  });

// window.CWI.bitsign(call, args) (pair/bitsign.ts, bappFrame/frameBitsign.ts): bit-sign's phone signing in this
// browser, the same two calls the bApp frame answers over XDM (bitsign.capabilities, bitsign.drawSignature). Resolves
// the result ({ svg, width, height }: a drawing, never keys); rejects with { code } (ERR_PERMISSION_DENIED = Cancel).
// Offered on bChatX pages only; the wallet checks the origin again (from the WebView, not from here).
if ((BCHAT_ORIGINS as readonly string[]).includes(location.origin))
  (CWI as unknown as Record<string, unknown>).bitsign = (call: string, args?: unknown) =>
    new Promise((resolve, reject) => {
      if (typeof call !== 'string' || !isBitsignAction(call)) return reject(new Error(`Unsupported request: ${call}`));
      const messageId = `${call}-${Date.now()}-${Math.random()}`;
      self.addEventListener(
        messageId,
        (e) => {
          const d = (e as CustomEvent<{ success?: boolean; data?: unknown; error?: string; code?: string }>).detail;
          if (d?.success) resolve(d.data ?? null);
          else reject(Object.assign(new Error(d?.error || 'Request failed'), { code: d?.code }));
        },
        { once: true },
      );
      self.dispatchEvent(
        new CustomEvent(CustomListenerName.YOURS_REQUEST, {
          detail: { messageId, type: call, params: args && typeof args === 'object' ? args : {} },
        }),
      );
    });

// Discovery (wallet-connect spec §3): the in-app browser has exactly one wallet; say which.
announceWallet(
  { name: APP_NAME, icon: isBWalletX() ? bxIcon : bIcon, rdns: 'space.bwallet.mobile', kind: 'in-app' },
  CWI,
);
