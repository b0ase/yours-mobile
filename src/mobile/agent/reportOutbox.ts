/**
 * The report outbox (owner, 17 Oct 2026: "never just vanish"). A report to b that can't be sent right now
 * (offline, not signed in to bChatX, bit-sign down) is kept on this device and sent later: on app resume,
 * when the network comes back, after sign-in, and on a backoff timer. "Your reports" lists it as Waiting to send.
 *
 * Per-device UI state in localStorage, one list per wallet account, small cap. Holds no keys: every report is
 * run through redactSecrets (errorReport.ts) here, so typed Ask b messages are covered too. Wallet-made text is
 * scrubbed of money and identity details (utils/reportScrub.ts) before it gets here (reportSend reportBody, reportSink)
 * and when wallet-core reports are taken in; what the person typed is kept as they wrote it.
 */
import { redactSecrets } from '../errors/errorReport';
import { scrubReportText } from '../../utils/reportScrub';
import { reportToB, type ReportResult } from './paid';
import { isNetworkError, OFFLINE_TEXT } from '../../utils/offline';
import { newReportId, setReportSink, takeWalletReports } from '../../services/reportSink';

export type OutboxReason = 'offline' | 'signin' | 'error';

export type QueuedReport = {
  id: string;
  /** Wallet identity address it was written in, or DEVICE when no account was open (boot errors). */
  account: string;
  text: string;
  at: number;
  tries: number;
  /** Sends that failed with a real error (not offline, not signed out): what the cap on automatic tries counts. */
  errors: number;
  /** Not retried automatically before this time (backoff). */
  nextAt: number;
  reason: OutboxReason;
  /**
   * 2: queued by a build that scrubs a report's machine text before queueing it (owner, 14 Dec 2026). Older items
   * are scrubbed whole on read (utils/reportScrub.ts), their notes included: nothing tells their parts apart.
   */
  v?: 2;
};

type Call = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<unknown>;
type Store = Pick<Storage, 'getItem' | 'setItem'>;

const KEY = 'bwallet.agent.reportOutbox';
/** Reports written before any account was open: sent by whichever account is open next. */
export const DEVICE = '*';
/** Per account. The oldest is dropped past this (a crash loop must not fill storage). */
export const OUTBOX_CAP = 20;
const MAX_TEXT = 4000;
export const OUTBOX_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/**
 * Automatic sends of one report that fail with a real error, at most (review of #557, L6): after this it waits, listed
 * in "Your reports", for the person's Retry. Offline and signed-out failures don't count (N3).
 */
export const OUTBOX_MAX_AUTO_TRIES = 10;

/** 30 s, 1 min, 2 min … capped at 1 hour. */
export const backoffMs = (tries: number) => Math.min(30_000 * 2 ** Math.max(0, tries - 1), 60 * 60_000);

const defaultStore = (): Store | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

const parseItem = (v: unknown, now: number): QueuedReport | null => {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!r || typeof r.id !== 'string' || typeof r.account !== 'string' || !r.account) return null;
  if (typeof r.text !== 'string' || !r.text || typeof r.at !== 'number' || now - r.at > OUTBOX_MAX_AGE_MS) return null;
  const reason: OutboxReason = r.reason === 'offline' || r.reason === 'signin' ? r.reason : 'error';
  return {
    id: r.id,
    account: r.account,
    // Scrubbed again on read: items queued by older builds (weaker redaction) are cleaned before display or send.
    text: (r.v === 2 ? redactSecrets(r.text) : scrubReportText(r.text)).slice(0, MAX_TEXT),
    at: r.at,
    tries: typeof r.tries === 'number' ? r.tries : 0,
    errors: typeof r.errors === 'number' ? r.errors : 0,
    nextAt: typeof r.nextAt === 'number' ? r.nextAt : 0,
    reason,
    v: 2,
  };
};

export const readOutbox = (store: Store | null = defaultStore(), now = Date.now()): QueuedReport[] => {
  try {
    const raw = JSON.parse(store?.getItem(KEY) ?? '[]');
    return Array.isArray(raw) ? raw.flatMap((v) => parseItem(v, now) ?? []) : [];
  } catch {
    return [];
  }
};

const listeners = new Set<() => void>();
/** Called whenever the outbox changes (Your reports and the error card re-read it). */
export const onOutboxChange = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

const writeOutbox = (items: QueuedReport[], store: Store | null) => {
  try {
    store?.setItem(KEY, JSON.stringify(items));
  } catch {
    /* storage full / private mode: nothing more we can keep */
  }
  listeners.forEach((fn) => fn());
};

/** Reports waiting to send for this account (plus any written before an account was open), oldest first. */
export const queuedFor = (account: string | null | undefined, store = defaultStore(), now = Date.now()) =>
  readOutbox(store, now).filter((r) => r.account === DEVICE || r.account === account);

export { newReportId };

/** The message_id sent with a report: the same for the first send and every resend, so the server can dedupe. */
export const reportMessageId = (id: string): string => `bwx-report:${id}`;

/**
 * Keep a report that couldn't be sent. Returns the queued item. `id`: the id its first send already used (so a resend
 * carries the same message_id); a new one otherwise.
 */
export const enqueueReport = (
  account: string | null | undefined,
  text: string,
  reason: OutboxReason,
  store = defaultStore(),
  now = Date.now(),
  id = newReportId(now),
): QueuedReport => {
  // The same report again (a wallet report with its own id, taken in twice): kept once.
  const already = readOutbox(store, now).find((r) => r.id === id);
  if (already) return already;
  const item: QueuedReport = {
    id,
    account: account || DEVICE,
    text: redactSecrets(text).slice(0, MAX_TEXT),
    at: now,
    tries: 1,
    errors: 0,
    nextAt: now + backoffMs(1),
    reason,
    v: 2,
  };
  const all = [...readOutbox(store, now), item];
  // Cap per account: drop that account's oldest.
  const mine = all.filter((r) => r.account === item.account);
  const drop = new Set(mine.slice(0, Math.max(0, mine.length - OUTBOX_CAP)).map((r) => r.id));
  writeOutbox(
    all.filter((r) => !drop.has(r.id)),
    store,
  );
  return item;
};

/** Why a send failed, in the terms the user can act on. */
export const failureReason = (
  e: unknown,
  online = typeof navigator === 'undefined' || navigator.onLine !== false,
): OutboxReason => {
  if (!online) return 'offline';
  const status = e && typeof e === 'object' ? (e as { status?: unknown }).status : undefined;
  if (status === 401 || status === 403) return 'signin';
  const msg = e instanceof Error ? e.message : String(e ?? '');
  if (/sign.?in|session|locked/i.test(msg)) return 'signin';
  // No connection: fetch failures on each engine, aborts/timeouts, net::ERR_* (utils/offline). Android can report
  // an unvalidated link as online, so the error itself decides (owner's phone, 19 Oct 2026).
  if (e instanceof TypeError || isNetworkError(e)) return 'offline';
  return 'error';
};

/** Dev-only log of why a report was queued: the reason and the error's message, never the report or keys. */
export const logQueued = (reason: OutboxReason, e: unknown) => {
  let dev = false;
  try {
    dev = !!import.meta.env?.DEV;
  } catch {
    dev = false;
  }
  if (!dev) return;
  const msg = e instanceof Error ? e.message : String(e ?? '');
  console.warn(`[report outbox] queued (${reason}): ${msg.slice(0, 200)}`);
};

export const outboxText = (reason: OutboxReason) =>
  reason === 'signin'
    ? 'Saved. Sign in to send it to b.'
    : reason === 'offline'
      ? `${OFFLINE_TEXT}. Saved on this device; we'll send it to b when you reconnect.`
      : "Saved. We'll send it to b shortly.";

/**
 * The cause is gone (signed in again, or back online): this account's reports that waited for it are due now, with
 * their backoff started over (review of #557, N3). Their count of real errors is kept.
 */
export const resetBackoff = (
  account: string | null | undefined,
  reason: Exclude<OutboxReason, 'error'>,
  store = defaultStore(),
  now = Date.now(),
): number => {
  let n = 0;
  const all = readOutbox(store, now).map((r) => {
    if (r.reason !== reason || (r.account !== DEVICE && r.account !== account)) return r;
    n++;
    return { ...r, tries: 1, nextAt: 0 };
  });
  if (n) writeOutbox(all, store);
  return n;
};

/**
 * May the background runner send this account's reports now? Only while bChatX's session account is this account
 * (review of #557, round 3): between useAccountSwitch's setChatAccount(B) and its reload, a run for A would post A's
 * queued reports under B's handle. Also not while offline, nor with nothing queued.
 */
export const runnerMaySend = (d: {
  account: string | null | undefined;
  chatAccount: string | null | undefined;
  queued: number;
  online: boolean;
}): boolean => d.queued > 0 && d.online && (d.chatAccount ?? null) === (d.account ?? null);

let flushing: Promise<{ sent: number; left: number }> | null = null;

/**
 * Send what's due for this account. `force` is the person's own Retry only: it ignores the backoff and the cap on
 * automatic tries. Opening the app, coming back online and the minute timer all wait for each report's backoff, and stop
 * after OUTBOX_MAX_AUTO_TRIES (review of #557, L6: a forced send on every open resent reports all day).
 * A failed send stays queued with a longer wait; nothing is ever removed without a reply from bit-sign saying it has
 * the report (parseReport: ok, with or without an ack). A reply that says it could not log it (ok: false) stays queued
 * too. Every send names the report (message_id) so the server can drop a resend it already has.
 */
export const flushOutbox = (
  account: string | null | undefined,
  call: Call,
  { force = false, store = defaultStore(), now = () => Date.now(), send = reportToB } = {} as {
    force?: boolean;
    store?: Store | null;
    now?: () => number;
    send?: (call: Call, text: string, messageId: string) => Promise<ReportResult>;
  },
) => {
  if (flushing) return flushing;
  flushing = (async () => {
    let sent = 0;
    for (const item of queuedFor(account, store, now())) {
      if (!force && (item.nextAt > now() || item.errors >= OUTBOX_MAX_AUTO_TRIES)) continue;
      try {
        const r = await send(call, item.text, reportMessageId(item.id));
        // bit-sign answered but could not log it: kept, and tried again after the backoff.
        if (r?.ok === false) throw new Error(r.ack || 'b could not log that just now.');
        sent++;
        writeOutbox(
          readOutbox(store, now()).filter((r) => r.id !== item.id),
          store,
        );
      } catch (e) {
        const reason = failureReason(e);
        logQueued(reason, e);
        writeOutbox(
          readOutbox(store, now()).map((r) =>
            r.id === item.id
              ? {
                  ...r,
                  tries: r.tries + 1,
                  nextAt: now() + backoffMs(r.tries + 1),
                  reason,
                  // Only a real error counts toward the cap: offline or signed out is not the report's fault.
                  errors: r.errors + (reason === 'error' ? 1 : 0),
                }
              : r,
          ),
          store,
        );
        // Offline or signed out: the rest would fail the same way.
        if (reason !== 'error') break;
      }
    }
    return { sent, left: queuedFor(account, store, now()).length };
  })().finally(() => {
    flushing = null;
  });
  return flushing;
};

// Wallet-core reports (services/reportSink.ts, e.g. our server's backup failing again and again) join this outbox:
// sent with its retries and listed in "Your reports"; in the extension, also those its background kept.
// Their text is machine text only: scrubbed here too, so reports an older build kept in chrome.storage are cleaned.
const takeReport = (account: string | null | undefined, text: string, reportId?: string) =>
  void enqueueReport(account, scrubReportText(text), 'error', undefined, undefined, reportId || undefined);
/** Join wallet-core reports to this outbox, with those the extension's background kept (run once at load). */
export const joinWalletReports = () => {
  setReportSink(takeReport);
  takeWalletReports(takeReport);
};
joinWalletReports();
