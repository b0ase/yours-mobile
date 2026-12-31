/**
 * What kind of failure a site's call met, in the fields BRC-326 defines (services/failureClass.ts, docs/BRC-100.md),
 * and the machine code the wallet's own error already had.
 *
 * Before (BRC audit, 19 Dec 2026) every handler except createAction answered `error.message` alone, so a site could
 * not tell "insufficient funds" from "you sent a bad argument" from "we don't know whether it went out".
 *
 * The rule that matters is the money one: for a call that can take effect, a failure is `uncertain-delivery` unless
 * the wallet knows that nothing was sent. utils/sendErrors.ts already decides that for the wallet's own Send page
 * (`moneyMoved`), so a site gets the same verdict.
 *
 * Pure: no chrome, no wallet. Nothing here changes what the wallet does, only how it describes it.
 */
import { Validation } from '@bsv/sdk';
import { REFUSED_MAYBE_SENT_MESSAGE, classifySendError, type SendErrorInfo } from '../utils/sendErrors';
import {
  DENIED,
  INSUFFICIENT_FUNDS,
  INVALID_REQUEST,
  INVALID_REQUEST_CODE,
  LOCKED,
  ORIGIN_CODE,
  POLICY_BLOCKED,
  REPEAT_PAYMENT_CODE,
  SEND_QUEUED_CODE,
  UNAVAILABLE,
  UNAVAILABLE_CHECK,
  UNAVAILABLE_CODE,
  UNCERTAIN,
  UNCERTAIN_CODE,
  UNREACHABLE,
  UNREACHABLE_CODE,
  UNSUPPORTED_CODE,
  failureFieldsOf,
  hasFailureClass,
  hasLastingEffect,
  isKnownCall,
  type FailureClass,
  type FailureFields,
} from './failureClass';
import { withPromptNotShownCode } from './promptWatchdog';
import { withRefusalCode } from './refusalCodes';
import { COIN_HISTORY_MESSAGE } from './siteActionError';
import { USER_DENIED_CODE, isUserDenied, withDenialCode } from './userDenied';

/** Codes whose meaning alone settles it. All but the last four are raised before anything is built, signed or sent. */
const BY_CODE: Readonly<Record<string, Readonly<FailureFields>>> = {
  [USER_DENIED_CODE]: DENIED,
  USER_REFUSED: DENIED, // wallet.mintPrivate (services/mintPrivateAction.ts)
  LOCKED,
  ERR_WALLET_LOCKED: LOCKED,
  ERR_WALLET_LOCKED_TIMEOUT: LOCKED,
  ERR_SITE_BLOCKED: POLICY_BLOCKED,
  // The person's own choice, kept (refusalCodes.ts LEFT_UNTICKED_CODE).
  ERR_LEFT_UNTICKED: DENIED,
  ERR_SPEND_NOT_COVERED: POLICY_BLOCKED,
  ERR_PROTOCOL_REFUSED: POLICY_BLOCKED,
  ERR_RESERVED_PROTOCOL: POLICY_BLOCKED,
  [ORIGIN_CODE]: POLICY_BLOCKED,
  ORIGIN: POLICY_BLOCKED,
  FRAME: POLICY_BLOCKED,
  [UNSUPPORTED_CODE]: INVALID_REQUEST,
  BAD_REQUEST: INVALID_REQUEST,
  TOO_MANY_ITEMS: INVALID_REQUEST,
  REQUEST_ID_REUSED: INVALID_REQUEST,
  ERR_WALLET_NOT_READY: UNAVAILABLE,
  ERR_FUNDING_TIMEOUT: UNAVAILABLE,
  ERR_WALLET_SETUP_CLOSED: UNAVAILABLE,
  ERR_WALLET_SETUP_TIMEOUT: UNAVAILABLE,
  ERR_PROMPT_NOT_SHOWN: UNAVAILABLE,
  ERR_PROMPT_EXPIRED: UNAVAILABLE,
  ERR_PAGE_GONE: UNAVAILABLE,
  ERR_PROMPT_BUSY: UNAVAILABLE,
  ERR_PROMPT_STALE: UNAVAILABLE,
  ERR_SEAL_NOT_COVERED: UNAVAILABLE,
  ERR_USER_VERIFICATION_TIMEOUT: UNAVAILABLE,
  WERR_LOCAL_STORE_NEEDED: UNAVAILABLE,
  ACCOUNT_CHANGED: UNAVAILABLE,
  RATE_LIMITED: UNAVAILABLE,
  ERR_PAIRING_ENDED: UNAVAILABLE_CHECK,
  ERR_INTERNAL: UNAVAILABLE_CHECK,
  // The time in the request and the wallet's clock are apart (services/teamPass.ts).
  ERR_CLOCK: UNAVAILABLE_CHECK,
  WERR_NOSEND_UNSAFE: UNAVAILABLE_CHECK,
  [UNREACHABLE_CODE]: UNREACHABLE,
  // These four say the opposite: it may have gone out, or will.
  [UNCERTAIN_CODE]: UNCERTAIN,
  [REPEAT_PAYMENT_CODE]: UNCERTAIN,
  [SEND_QUEUED_CODE]: UNCERTAIN,
  WERR_STORAGE_MAYBE_SENT: UNCERTAIN,
};

/** The caller's arguments were refused. Settles it for every call but a payment (see paymentFields). */
const INVALID_CODES: ReadonlySet<string> = new Set([
  'WERR_INVALID_PARAMETER',
  'WERR_MISSING_PARAMETER',
  'WERR_BAD_REQUEST',
  'WERR_INVALID_PUBLIC_KEY',
  'ERR_INVALID_PARAMETER',
  'ERR_INVALID_HMAC',
  'ERR_INVALID_SIGNATURE',
]);

/** sendErrors.ts' verdicts where nothing was sent. `moneyMoved` 'unknown' or 'yes' never gets here. */
const BY_KIND: Partial<Record<SendErrorInfo['kind'], Readonly<FailureFields>>> = {
  'insufficient-funds': INSUFFICIENT_FUNDS,
  locked: LOCKED,
  cancelled: DENIED,
  'payment-refused': POLICY_BLOCKED,
  'other-extension': UNAVAILABLE_CHECK,
  'worker-restarted': UNREACHABLE,
  'broadcast-failed': UNAVAILABLE_CHECK,
  'storage-full': UNAVAILABLE_CHECK,
  'storage-remote-failing': UNAVAILABLE_CHECK,
};

/** storeMarketGate.ts STORE_MARKET_REFUSAL, refused before anything is built (that module stays out of this bundle). */
export const STORE_EDITION_REFUSAL = 'Not available in this edition';

/** 'before': the wallet had not started on the request. 'started': it may have built, signed or sent something. */
export type FailurePhase = 'before' | 'started';

/** Which class a failure belongs to, from the call, its code and its message. */
export function classifyFailure(
  call: unknown,
  reply: { error?: unknown; code?: unknown },
  phase: FailurePhase = 'started',
): Readonly<FailureFields> {
  const code = typeof reply.code === 'string' ? reply.code : '';
  if (Object.hasOwn(BY_CODE, code)) return BY_CODE[code];
  if (isUserDenied(reply.error)) return DENIED;
  const lasting = hasLastingEffect(call);
  // The phone's own ceiling on a call (mobile/siteGate.ts): no answer is not proof that nothing happened.
  if (code === 'ERR_WALLET_TIMEOUT' || code === 'TIMEOUT') return lasting ? UNCERTAIN : UNAVAILABLE;
  if (INVALID_CODES.has(code) && (!pays(call) || phase === 'before')) return INVALID_REQUEST;
  const message = typeof reply.error === 'string' ? reply.error : '';
  if (message === COIN_HISTORY_MESSAGE) return UNAVAILABLE; // the payment was never built
  if (message === STORE_EDITION_REFUSAL) return POLICY_BLOCKED;
  const info = classifySendError({ message, code }, lasting && phase === 'started' ? 'send' : 'before-sign');
  // A call with nothing to send can't have sent it, whatever words its error uses.
  if (info.moneyMoved !== 'no') return lasting && phase === 'started' ? UNCERTAIN : UNAVAILABLE;
  return BY_KIND[info.kind] ?? UNAVAILABLE;
}

/** A code for a failure that came without one, so a site always has something to branch on. */
const CODE_FOR: Record<FailureClass, string> = {
  'insufficient-funds': 'WERR_INSUFFICIENT_FUNDS',
  locked: 'LOCKED',
  'permission-denied': USER_DENIED_CODE,
  'policy-blocked': 'ERR_POLICY_BLOCKED',
  unreachable: UNREACHABLE_CODE,
  'invalid-request': INVALID_REQUEST_CODE,
  'uncertain-delivery': UNCERTAIN_CODE,
  unavailable: UNAVAILABLE_CODE,
};

/** "Before you try again", "don't send it again": advice to look first, which may stay beside an uncertain payment. */
const LOOK_FIRST = /before (?:you )?(?:try|trying|send|sending) (?:it )?again|don[’']t (?:send|pay)(?: it)? again/gi;
/** Words that say a payment did not go out, or tell the person to make it again. */
const SAYS_NOT_SENT =
  /nothing (?:was|has been) (?:sent|paid|signed|approved)|not (?:been )?sent|n[’']t (?:been )?(?:built|sent|paid|start)|(?:try|send|pay|tap send) (?:it )?again|retry/i;

/**
 * The sentence beside an uncertain payment. The same error can come from before the send or after it, and many of their
 * sentences promise that nothing was sent or say to try again: then the plain "we can't confirm" is said instead.
 */
export const uncertainText = (text: string): string =>
  SAYS_NOT_SENT.test(text.replace(LOOK_FIRST, '')) ? REFUSED_MAYBE_SENT_MESSAGE : text;

const pays = (call: unknown): boolean => call === 'createAction' || call === 'signAction';
/** Codes whose own sentence says what became of the payment: "already on its way, you don't need to pay again". */
const OWN_SENTENCE: ReadonlySet<unknown> = new Set([REPEAT_PAYMENT_CODE, SEND_QUEUED_CODE, 'WERR_STORAGE_MAYBE_SENT']);
const withUncertainText = <R>(reply: R): R => {
  const { error, code } = reply as { error?: unknown; code?: unknown };
  return typeof error === 'string' && !OWN_SENTENCE.has(code) ? { ...reply, error: uncertainText(error) } : reply;
};

/**
 * A `{ success: false, error, code? }` reply with its class, fault and retry (and a code when it had none). The
 * message is touched only on an uncertain payment (uncertainText). Anything else, or a reply that already carries a
 * class, is returned as it is.
 */
export function withFailureFields<R>(call: unknown, reply: R, phase: FailurePhase = 'started'): R {
  const r = reply as { success?: unknown; error?: unknown; code?: unknown } | null | undefined;
  if (!r || typeof r !== 'object' || r.success !== false || hasFailureClass(r)) return reply;
  // The wallet's own extra calls (swaps, theme offers, twetch…) have their own replies: a class only where the code
  // settles it, never a guess.
  if (!isKnownCall(call) && !(typeof r.code === 'string' && Object.hasOwn(BY_CODE, r.code))) return reply;
  const fields = classifyFailure(call, r, phase);
  const code = typeof r.code === 'string' && r.code ? r.code : CODE_FOR[fields.class];
  const out = { ...r, code, ...fields } as R;
  return pays(call) && fields.class === 'uncertain-delivery' ? withUncertainText(out) : out;
}

export const NO_REASON = 'The wallet could not complete this request.';

/**
 * The sentence for a thrown value. Never the value itself: an object that isn't an Error used to be sent whole as
 * JSON, which could have carried anything.
 */
export function errorText(error: unknown): string {
  if (typeof error === 'string') return error || NO_REASON;
  const m = (error as { message?: unknown } | null | undefined)?.message;
  return typeof m === 'string' && m ? m : NO_REASON;
}

const CODE = /^W?ERR_[A-Z0-9_]{2,60}$/;

/** The wallet's or the toolbox's machine code on a thrown error (`code`, else its name). */
export const errorCode = (error: unknown): string | undefined => {
  const e = error as { code?: unknown; name?: unknown } | null | undefined;
  return [e?.code, e?.name].find((c): c is string => typeof c === 'string' && CODE.test(c));
};

/** An error's code and HTTP-like status, as reply fields. */
export const codeFields = (error: unknown): { code?: string; status?: number } => {
  const code = errorCode(error);
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (!code) return {};
  return { code, ...(typeof status === 'number' && status >= 400 && status < 600 ? { status } : {}) };
};

/**
 * The reply to a site for an error a handler caught: its sentence, its code, its status and the bad parameter's name.
 * Only those four are read from the error. Never the stack, `details`, amounts, or the transactions it lists.
 */
export function siteFailure(type: string, error: unknown, phase: FailurePhase = 'started') {
  const base: { type: string; success: false; error: string; code?: string; status?: number } = {
    type,
    success: false,
    error: errorText(error),
  };
  // The wallet's own fixed refusals first: matched by their sentence, as they always were, whatever wrapped them.
  const known = withPromptNotShownCode(withRefusalCode(withDenialCode(base)));
  if (known.code) return withFailureFields(type, known, phase);
  const { parameter } = failureFieldsOf({
    parameter: (error as { parameter?: unknown } | null | undefined)?.parameter,
  });
  return withFailureFields(
    type,
    {
      ...base,
      ...codeFields(error),
      ...(parameter ? { parameter } : {}),
    },
    phase,
  );
}

/**
 * A failed createAction / signAction reply with its class. `started` is false until the wallet handed the request to
 * the signer: a failure before that can't have paid anything, whatever its words. `maySent`: the signed payment had
 * reached storage, whose next step sends it, and nothing proves it dead. Then no words of an error show that nothing went
 * out (a full disk can stop the wallet's own record after the send): it is uncertain, unless its code or a No place it
 * before the signing. Missing funds do only with the toolbox's own code: the same words can come from a later step.
 */
export function payFailure<R extends { code?: string }>(
  call: 'createAction' | 'signAction',
  reply: R,
  args: unknown,
  started: boolean,
  maySent = false,
): R {
  if (INVALID_CODES.has(reply.code ?? '') && argumentsRefused(call, args)) return { ...reply, ...INVALID_REQUEST };
  const out = withFailureFields(call, reply, started ? 'started' : 'before') as R & Partial<FailureFields>;
  if (!started || !maySent || out.class === 'uncertain-delivery') return out;
  if (reply.code === CODE_FOR['insufficient-funds']) return out;
  if (Object.hasOwn(BY_CODE, reply.code ?? '') || isUserDenied((reply as { error?: unknown }).error)) return out;
  return withUncertainText({ ...reply, code: UNCERTAIN_CODE, ...UNCERTAIN });
}

/**
 * True when a payment call's own arguments fail the SDK's validation. The toolbox runs the same check before it does
 * anything, so the request was refused and nothing was built; without this a WERR_INVALID_PARAMETER from deeper in the
 * send can't be told apart, and reads as uncertain.
 */
export function argumentsRefused(call: 'createAction' | 'signAction', args: unknown): boolean {
  try {
    if (call === 'createAction') Validation.validateCreateActionArgs(args as never);
    else Validation.validateSignActionArgs(args as never);
    return false;
  } catch {
    return true;
  }
}
