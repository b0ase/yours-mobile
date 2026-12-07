/**
 * Telling b why a seal's payment failed (owner, 23 Nov 2026, instrument 1c377264: createAction threw something that was
 * classed as "may have paid", the seal was held, and the exact error was never captured).
 *
 * Whenever a native seal ends in pending_recovery or not_paid (nativeSeal.SealFailure), this builds one short report:
 * the createAction error's class (utils/sendErrors classifySendError: kind and moneyMoved), its name and message, cut
 * and scrubbed, the seal step, the app version and platform (errors/errorReport errorContext). It goes through the
 * existing "Report to b" path (agent/reportSend sendOrQueueReport: bit-sign's b_feedback, or the outbox when it can't
 * go now) and is logged with a stable prefix, SEAL_FAILURE_PREFIX, so it can be found in device logs. The same facts
 * also go to bit-sign's raw seal-error log against the seal's nonce (POST /api/bitsign/nds/seal/error →
 * bit_sign_seal_sessions.client_errors; sealErrorBody), so a held seal's error can be read next to its session
 * (7 Dec 2026: only the web client posted there, and the phone's failures never reached it).
 *
 * ⚠ NEVER IN A REPORT: keys, seeds, the BEEF, the attestation, txids or any long hex / base64 run. The text is scrubbed
 * here (hex runs of 16+ and base64-ish runs of 40+ removed, then redactSecrets) before it is cut, so a cut never leaves
 * half an id behind. Pure apart from the injected send / warn.
 */
import { classifySendError } from '../../utils/sendErrors';
import { errorContext, redactSecrets, type ErrorContext } from '../errors/errorReport';
import type { SealFailure } from './nativeSeal';

export const SEAL_FAILURE_PREFIX = '[seal-failure]';
/** The error message as reported, at most this many characters (after scrubbing). */
export const SEAL_REPORT_MESSAGE_MAX = 300;

/** What the on-screen check found after an unclear payment (nativeSeal.settleUnsureSeal). */
export type SealSettled = 'recorded' | 'not_paid' | 'unknown' | 'failed';

const B58 = '1-9A-HJ-NP-Za-km-z';
/** A BSV / Bitcoin address (Base58, 25-35 characters, starting 1 or 3). */
const ADDRESS = new RegExp(`(?<![${B58}])[13][${B58}]{24,34}(?![${B58}])`, 'g');
/** Hex split by spaces or colons ("ab12cd34 ef56ab78 90cd12ef"): three or more groups. */
const SPLIT_HEX = /(?<![0-9a-f])[0-9a-f]{4,}(?:[\s:]+[0-9a-f]{4,}){2,}(?![0-9a-f])/gi;

/**
 * Scrub, then cut (review of #560 L4): JWTs (any eyJ… segment), credentials after token/bearer/auth/session/key
 * labels, paymails, $handles, hex (txids, keys, BEEF, attestations, also split by spaces), BSV addresses and long
 * base64-ish runs out, then the wallet's own redaction (recovery words, WIF, labelled secrets, amounts).
 */
export const scrubSealText = (raw: string): string =>
  redactSecrets(
    raw
      .replace(/eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)*/g, '[token]')
      .replace(/\b(bearer)\s+\S+/gi, '$1 [hidden]')
      .replace(/\b(token|auth(?:orization)?|session|api[_-]?key|jwt|cookie)\s*[=:]\s*\S+/gi, '$1: [hidden]')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, '[paymail]')
      .replace(/\$[A-Za-z0-9][A-Za-z0-9_.-]*/g, '[handle]')
      .replace(SPLIT_HEX, (m) => (/\d/.test(m) ? '…' : m))
      .replace(/(?:0x)?[0-9a-f]{16,}/gi, '…')
      .replace(ADDRESS, '[address]')
      .replace(/[A-Za-z0-9+/_=-]{40,}/g, '…')
      .replace(/\s+/g, ' ')
      .trim(),
  ).slice(0, SEAL_REPORT_MESSAGE_MAX);

/** Reports already sent from this context, by nonce + kind (+ the check's result): one each (review of #560 L4). */
const reported = new Set<string>();
const REPORTED_CAP = 500;
/** Tests: forget what was reported. */
export const resetSealReports = () => reported.clear();

const rawText = (e: unknown): string => {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e ?? '');
};

/** The facts reported for one failure, all scrubbed. */
export const sealFailureFacts = (f: SealFailure) => {
  const info = classifySendError(f.error, 'send');
  const name = f.error instanceof Error && f.error.name && f.error.name !== 'Error' ? f.error.name : '';
  const code = (f.error as { code?: unknown } | null)?.code;
  return {
    outcome: f.outcome,
    step: f.step,
    kind: info.kind,
    moneyMoved: info.moneyMoved,
    name: scrubSealText(name).slice(0, 60),
    code: typeof code === 'string' ? scrubSealText(code).slice(0, 60) : '',
    message: scrubSealText(rawText(f.error)) || '(no message)',
  };
};

/** bit-sign POST /api/bitsign/nds/seal/error's body (its lib/seal-error-log-rules.ts parseSealErrorBody). */
export type SealErrorBody = {
  nonce: string;
  step: string;
  message: string;
  name?: string;
  code?: string;
  kind: string;
  /** Did money leave the wallet? false only when the wallet proved it didn't; null when not known. */
  moneyMoved: boolean | null;
  outcome: string;
  client: { platform?: string; version?: string; edition?: string };
};

/**
 * One failure as bit-sign's seal-error log takes it, all scrubbed; null without a nonce (the log is kept per session).
 * `settled` (the on-screen check's result) is added to the outcome: "pending_recovery/not_paid".
 */
export const sealErrorBody = (
  f: SealFailure,
  ctx: ErrorContext = errorContext(),
  settled?: SealSettled,
): SealErrorBody | null => {
  if (!f.nonce) return null;
  const x = sealFailureFacts(f);
  const short = (v: string | undefined) => (v ? redactSecrets(String(v)).slice(0, 40) : undefined);
  const client: SealErrorBody['client'] = {};
  if (short(ctx.channel)) client.platform = short(ctx.channel);
  if (short(ctx.version)) client.version = short(ctx.version);
  if (short(ctx.edition)) client.edition = short(ctx.edition);
  return {
    nonce: f.nonce,
    step: x.step,
    message: x.message,
    ...(x.name ? { name: x.name } : {}),
    ...(x.code ? { code: x.code } : {}),
    kind: x.kind,
    moneyMoved: x.moneyMoved === 'no' ? false : x.moneyMoved === 'yes' ? true : null,
    outcome: settled ? `${x.outcome}/${settled}` : x.outcome,
    client,
  };
};

/** The report text (one line per fact; b's feedback log keeps it whole). */
export const sealFailureReportText = (
  f: SealFailure,
  ctx: ErrorContext = errorContext(),
  settled?: SealSettled,
): string => {
  const x = sealFailureFacts(f);
  return [
    `Seal payment failure: native seal ended ${x.outcome}${settled ? ` (on-screen check: ${settled})` : ''}.`,
    `Step: ${x.step}`,
    `createAction error: kind ${x.kind} · moneyMoved ${x.moneyMoved}${x.name ? ` · ${x.name}` : ''}${x.code ? ` · code ${x.code}` : ''}`,
    `Message: ${x.message}`,
    [
      ctx.version && `Version: ${ctx.version}`,
      ctx.channel && `Platform: ${ctx.channel}`,
      ctx.edition && `Edition: ${ctx.edition}`,
      ctx.time && `Time: ${ctx.time}`,
    ]
      .filter(Boolean)
      .map((s) => redactSecrets(String(s)))
      .join(' · '),
  ]
    .filter(Boolean)
    .join('\n');
};

/**
 * Log and report one seal failure. Never throws and never waits: the seal's screen goes on whatever the report does.
 * `send` is the existing report path (the page passes sendOrQueueReport); `log` posts sealErrorBody to bit-sign's
 * seal-error log (the page passes its /seal/ api), best effort, only when the failure has a nonce; `warn` is
 * console.warn.
 */
export function reportSealFailure(
  f: SealFailure,
  deps: {
    send: (text: string) => unknown;
    log?: (body: SealErrorBody) => unknown;
    ctx?: ErrorContext;
    warn?: (...a: unknown[]) => void;
    settled?: SealSettled;
  },
): void {
  try {
    const x = sealFailureFacts(f);
    if (f.nonce) {
      const k = `${f.nonce}|${x.kind}|${deps.settled ?? '-'}`;
      if (reported.has(k)) return;
      if (reported.size >= REPORTED_CAP) reported.clear();
      reported.add(k);
    }
    (deps.warn ?? console.warn)(
      SEAL_FAILURE_PREFIX,
      `${x.outcome}${deps.settled ? `/${deps.settled}` : ''} step=${x.step} kind=${x.kind} moneyMoved=${x.moneyMoved}: ${x.message}`,
    );
    const ctx = deps.ctx ?? errorContext();
    void Promise.resolve()
      .then(() => deps.send(sealFailureReportText(f, ctx, deps.settled)))
      .catch(() => undefined);
    const log = deps.log;
    const body = log ? sealErrorBody(f, ctx, deps.settled) : null;
    if (log && body)
      void Promise.resolve()
        .then(() => log(body))
        .catch(() => undefined);
  } catch {
    /* a report never changes the seal */
  }
}
