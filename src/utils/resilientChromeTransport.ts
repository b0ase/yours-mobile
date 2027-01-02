/**
 * chrome.runtime.sendMessage transport for the extension's own pages (replaces @1sat/wallet's chromeTransport).
 *
 * Differences from upstream:
 * - When Chrome says the message never reached the background ("Could not establish connection. Receiving end does
 *   not exist" — the service worker was stopped or restarting), it waits briefly and sends ONCE more. Safe for every
 *   call, createAction included: an undelivered message ran nothing, so nothing was built, signed or broadcast.
 * - It never retries when the message was delivered (port closed mid-call, or an error answer): that call may have
 *   built or broadcast a transaction, and a blind retry could pay twice.
 * - Errors keep their technical fields (`code`, `detail` from the background) for the Details panel, and an empty
 *   answer is an error, not a TypeError.
 */
import { NOT_DELIVERED } from './sendErrors';
import { APP_NAME } from '../mobile/storeBuild';
import { holdForPayment } from '../mobile/account/payingNow';
import { approvalIdOf } from '../services/approvalIds';
import { ACCOUNT_CHANGED_CODE, AccountChangedError, PAYS_OR_SIGNS } from '../services/pageAccount';

type Send = (message: unknown, cb: (response: unknown) => void) => void;
type Runtime = { id?: string; lastError?: { message?: string }; sendMessage: Send };

export interface TransportError extends Error {
  code?: string;
  detail?: string;
  /** The background's record that no signed payment left the wallet (services/notSent.ts). */
  notSent?: true;
  delivered: boolean;
}

const err = (
  message: string,
  delivered: boolean,
  fields: { code?: string; detail?: string; notSent?: true } = {},
): TransportError => Object.assign(new Error(message), { delivered, ...fields }) as TransportError;

/** The account this page pays and signs as (services/pageAccount.ts, mobile/account/accountWatch.ts). */
export type PageAccount = {
  pageAccount: () => string | undefined;
  mustReload: () => boolean;
  paymentRefused: () => void;
};

const once = (rt: Runtime, action: string, params: unknown, account?: string): Promise<unknown> =>
  new Promise((resolve, reject) => {
    try {
      const approval = approvalIdOf(params);
      const named = { ...(account && { account }), ...(approval && { approval }) };
      rt.sendMessage({ action, params, originator: rt.id, ...named }, (response) => {
        const le = rt.lastError;
        if (le) {
          const m = le.message || 'Chrome messaging failed';
          reject(err(m, !NOT_DELIVERED.test(m)));
          return;
        }
        const r = response as
          | { success?: boolean; data?: unknown; error?: unknown; code?: unknown; detail?: unknown; notSent?: unknown }
          | undefined;
        if (!r || typeof r !== 'object') {
          reject(
            err(
              PAYS_OR_SIGNS.has(action)
                ? 'The wallet didn’t answer, so this may or may not have gone through. Check History before you try again.'
                : 'The wallet didn’t answer. Try again in a moment.',
              true,
              { detail: 'answered nothing (message port closed before a response)' },
            ),
          );
          return;
        }
        if (r.success) resolve(r.data);
        else
          reject(
            err(typeof r.error === 'string' && r.error ? r.error : 'Unknown error', true, {
              code: typeof r.code === 'string' ? r.code : undefined,
              detail: typeof r.detail === 'string' ? r.detail : undefined,
              ...(r.notSent === true && { notSent: true as const }),
            }),
          );
      });
    } catch (e) {
      // sendMessage throws synchronously when the extension context is gone (reloaded/updated).
      const m = e instanceof Error ? e.message : String(e);
      reject(err(m, !NOT_DELIVERED.test(m)));
    }
  });

export const makeResilientTransport =
  (
    getRuntime: () => Runtime | undefined = () => (globalThis as { chrome?: { runtime?: Runtime } }).chrome?.runtime,
    wait = (ms: number) => new Promise((r) => setTimeout(r, ms)),
    page?: PageAccount,
  ) =>
  async (action: string, params: unknown): Promise<unknown> => {
    const rt = getRuntime();
    if (!rt?.sendMessage) throw err(`Extension context invalidated: reopen ${APP_NAME}`, false);
    // Named once, before the first try: a retry is still this page's payment.
    let account: string | undefined;
    if (page && PAYS_OR_SIGNS.has(action)) {
      if (page.mustReload()) throw new AccountChangedError();
      account = page.pageAccount();
    }
    const send = async () => {
      try {
        return await once(rt, action, params, account);
      } catch (e) {
        if ((e as TransportError).code === ACCOUNT_CHANGED_CODE) page?.paymentRefused();
        throw e;
      }
    };
    // While it pays, a tapped notice doesn't take the screen away (mobile/account/payingNow.ts).
    const done = action === 'createAction' || action === 'signAction' ? holdForPayment() : undefined;
    try {
      return await send();
    } catch (e) {
      if ((e as TransportError).delivered !== false) throw e;
      console.warn(
        `[transport] ${action} not delivered (${(e as Error).message}); waking the background and retrying once`,
      );
      await wait(300);
      return await send();
    } finally {
      done?.();
    }
  };
