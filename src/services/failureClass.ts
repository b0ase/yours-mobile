/**
 * The three BRC-326 fields a failed BRC-100 call carries beside its `code` and sentence: `class`, `fault`, `retry`
 * (docs/BRC-100.md). Additive: `error` / `description` / `message` and `code` stay what they were, so a site that
 * matches on the text or the code keeps working.
 *
 * This file is the part every transport needs (the page script, the content script, the in-app browser, bApp frames,
 * paired sessions), so it is small and pure. Working out the class of a failure the wallet itself produced is
 * services/siteError.ts, which only wallet code loads.
 */

export type FailureClass =
  | 'insufficient-funds'
  | 'locked'
  | 'permission-denied'
  | 'policy-blocked'
  | 'unreachable'
  | 'invalid-request'
  | 'uncertain-delivery'
  | 'unavailable';
export type FailureFault = 'user' | 'application' | 'wallet' | 'counterparty' | 'network' | 'none';
export type FailureRetry = 'safe' | 'unsafe' | 'check-first';

export type FailureFields = { class: FailureClass; fault: FailureFault; retry: FailureRetry };

const f = (cls: FailureClass, fault: FailureFault, retry: FailureRetry): Readonly<FailureFields> =>
  Object.freeze({ class: cls, fault, retry });

export const INSUFFICIENT_FUNDS = f('insufficient-funds', 'none', 'check-first');
export const LOCKED = f('locked', 'none', 'safe');
export const DENIED = f('permission-denied', 'user', 'unsafe');
export const POLICY_BLOCKED = f('policy-blocked', 'none', 'unsafe');
export const UNREACHABLE = f('unreachable', 'none', 'safe');
export const INVALID_REQUEST = f('invalid-request', 'application', 'unsafe');
/** BRC-326 §4.7: the wallet can't prove the request did not take effect. */
export const UNCERTAIN = f('uncertain-delivery', 'none', 'check-first');
/** Nothing happened and the same request may be sent again. */
export const UNAVAILABLE = f('unavailable', 'wallet', 'safe');
/** Nothing happened, but something has to change or be looked at before the same request is sent again. */
export const UNAVAILABLE_CHECK = f('unavailable', 'wallet', 'check-first');

/** Codes for failures that had none. Never one of refusalCodes.ts: sites release a held seal on those. */
export const UNREACHABLE_CODE = 'ERR_WALLET_UNREACHABLE';
export const UNCERTAIN_CODE = 'ERR_UNCERTAIN_DELIVERY';
export const UNAVAILABLE_CODE = 'ERR_WALLET_UNAVAILABLE';
export const INVALID_REQUEST_CODE = 'ERR_INVALID_REQUEST';
export const UNSUPPORTED_CODE = 'ERR_UNSUPPORTED_REQUEST';
export const ORIGIN_CODE = 'ERR_ORIGIN_NOT_ALLOWED';
/** The transaction an abortAction names is already signed or on chain. @bsv/sdk's number for it is 8 (abortRefused). */
export const ABORT_REFUSED_CODE = 'ERR_ABORT_REFUSED';
export const REPEAT_PAYMENT_CODE = 'ERR_REPEAT_PAYMENT';
/** services/preApprovalTimeout.ts' code: the wallet is still starting. */
export const NOT_READY = 'ERR_WALLET_NOT_READY';
export const SEND_QUEUED_CODE = 'ERR_SEND_QUEUED';

/**
 * Calls that change nothing that lasts: repeating one is safe whatever became of the first. Every other name,
 * unknown ones included, is treated as able to pay, sign over money or change the wallet.
 */
const NO_LASTING_EFFECT: ReadonlySet<string> = new Set([
  'getPublicKey',
  'revealCounterpartyKeyLinkage',
  'revealSpecificKeyLinkage',
  'encrypt',
  'decrypt',
  'createHmac',
  'verifyHmac',
  'createSignature',
  'verifySignature',
  'listActions',
  'listOutputs',
  'listCertificates',
  'proveCertificate',
  'discoverByIdentityKey',
  'discoverByAttributes',
  'isAuthenticated',
  'waitForAuthentication',
  'getHeight',
  'getHeaderForHeight',
  'getNetwork',
  'getVersion',
  'bwxBalanceSummary',
  'bwxCollectiblesSummary',
  'getLastVerification',
  'confirmUser',
]);
/** The BRC-100 calls that can pay, sign over money or change what the wallet holds. */
const LASTING_EFFECT: ReadonlySet<string> = new Set([
  'createAction',
  'signAction',
  'abortAction',
  'internalizeAction',
  'relinquishOutput',
  'acquireCertificate',
  'relinquishCertificate',
]);
/** One of BRC-100's 28 calls, or one of the wallet's read-only extras listed above. */
export const isKnownCall = (call: unknown): boolean =>
  typeof call === 'string' && (NO_LASTING_EFFECT.has(call) || LASTING_EFFECT.has(call));
export const hasLastingEffect = (call: unknown): boolean => typeof call !== 'string' || !NO_LASTING_EFFECT.has(call);

/** The request never reached the wallet, so nothing can have happened. */
export const notDelivered = (error: string) => ({
  success: false as const,
  error,
  code: UNREACHABLE_CODE,
  ...UNREACHABLE,
});
/** The request was handed over and no answer came back: unknown for a call that can take effect. */
export const answerLost = (call: unknown, error: string) =>
  hasLastingEffect(call) ? { success: false as const, error, code: UNCERTAIN_CODE, ...UNCERTAIN } : notDelivered(error);

const CLASSES: readonly string[] = [
  'insufficient-funds',
  'locked',
  'permission-denied',
  'policy-blocked',
  'unreachable',
  'invalid-request',
  'uncertain-delivery',
  'unavailable',
];

/** True when a reply already says what kind of failure it is. */
export const hasFailureClass = (r: unknown): boolean =>
  CLASSES.includes((r as { class?: unknown } | null | undefined)?.class as string);

/** A parameter name as the toolbox writes them ("outputs[0].satoshis"). Never free text. */
const PARAMETER = /^[A-Za-z0-9_.[\]-]{1,80}$/;

/**
 * The fields of a failed reply a site may read beside its message and code, and nothing else: `detail` (the wallet's
 * own Details panel), stacks and anything unknown are dropped here, on every transport.
 */
export const failureFieldsOf = (reply: unknown): Partial<FailureFields> & { parameter?: string } => {
  const r = (reply ?? {}) as Record<string, unknown>;
  return {
    ...(hasFailureClass(r)
      ? {
          class: r.class as FailureClass,
          ...(typeof r.fault === 'string' ? { fault: r.fault as FailureFault } : {}),
          ...(typeof r.retry === 'string' ? { retry: r.retry as FailureRetry } : {}),
        }
      : {}),
    ...(typeof r.parameter === 'string' && PARAMETER.test(r.parameter) ? { parameter: r.parameter } : {}),
  };
};
