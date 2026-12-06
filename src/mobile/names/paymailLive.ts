/**
 * Instant paymail receipts (owner, 6 Dec 2026: "It MUST be instant"). A payment to name@bwalletx.com lands on our
 * paymail server, not on chain addresses the wallet watches, so until now it showed only at the next inbox poll
 * (15 s while visible, else on return or the 150 s name sync; $2 from boase@handcash.io took 90 s).
 *
 * After it stores a payment the paymail server (site/lib/paymailNotify.js) tells bwalletx-push, which:
 *   - writes `paymail` on every open stream of that identity key (GET push.bwalletx.com/v1/paymail/live, below), and
 *   - sends the phones a push, kind `paymail_received` ("$2.00 from boase@handcash.io").
 * Either one makes the wallet collect its inbox at once (accountNames.ts → collectPaymailNow). The event carries
 * nothing that lets anyone collect: collecting is still the wallet's own signed inbox request. The 15 s poll stays as
 * the fallback.
 *
 * The stream is opened with the key's signature (signRequest 'paymail-live', fresh nonce each connect), so nobody can
 * watch when someone else is paid. UI pages only, while visible: the extension's service worker can't hold a stream
 * (live.ts), it collects on the Web Push instead (push/extBackground.ts → collectPaymailInBackground).
 */
import type { WalletInterface } from '@bsv/sdk';
import { Backoff, frameToEvent, SseParser } from '../chat/live';
import { PUSH_ORIGIN } from '../push/logic';
import { announcePaymailArrived } from './paymailArrive';
import { signRequest } from './signRequest';

export const PAYMAIL_LIVE_URL = `${PUSH_ORIGIN}/v1/paymail/live`;
export const LIVE_ACTION = 'paymail-live';
/** Build-time kill switch: VITE_PAYMAIL_LIVE=0 builds a wallet that never opens the stream (the poll still runs). */
export const PAYMAIL_LIVE_BUILD: boolean = import.meta.env.VITE_PAYMAIL_LIVE !== '0';
/** The server doesn't have the route yet (404), or this account has no paymail: look again this much later. */
export const OFF_RETRY_MS = 300_000;
/** Heartbeats come every 25 s; nothing for this long means the stream is dead. */
export const SILENCE_MS = 60_000;

// ───────────────────────────── Stream ─────────────────────────────

export type SignedLive = { identityKey: string; timestamp: number; fields: Record<string, string>; signature: string };

const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** `Authorization: Bwx <base64url(JSON)>` (bwalletx-push src/paymail/live.ts liveAuth). The JSON is ASCII only. */
export const liveAuthHeader = (s: SignedLive) =>
  `Bwx ${b64url(JSON.stringify({ identityKey: s.identityKey, timestamp: s.timestamp, fields: s.fields, signature: s.signature }))}`;

export class LiveHttpError extends Error {
  constructor(readonly status: number) {
    super(`paymail live ${status}`);
  }
}

export type PaymailLiveState = 'idle' | 'connecting' | 'live' | 'backoff' | 'off';

export type PaymailLiveDeps = {
  /** False: don't connect now (no paymail yet, or mid account switch); asked again after OFF_RETRY_MS. */
  enabled: () => Promise<boolean>;
  sign: () => Promise<SignedLive>;
  /** Opens the stream; resolves with text chunks. Throws LiveHttpError on a non-2xx. */
  open: (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<AsyncIterable<string>>;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
  random: () => number;
  url: string;
};

export const fetchStream: PaymailLiveDeps['open'] = async (url, headers, signal) => {
  const res = await fetch(url, { headers, signal, credentials: 'omit', cache: 'no-store' });
  if (!res.ok || !res.body) throw new LiveHttpError(res.status);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield dec.decode(value, { stream: true });
      }
    },
  };
};

/**
 * One stream for one identity. `onArrive` runs on `paymail` and on every `ready` (a payment that came while the
 * stream was down is collected as soon as it is back). Reconnects with live.ts's backoff (1 s → 30 s, 3 failures in
 * 2 min → 5 min); the server ends each stream after 30 minutes and the next one is signed afresh.
 */
export class PaymailLive {
  state: PaymailLiveState = 'idle';
  private running = false;
  private gen = 0;
  private abort: AbortController | null = null;
  private timer: unknown = null;
  private silence: unknown = null;
  private backoff: Backoff;

  constructor(
    private readonly deps: PaymailLiveDeps,
    private readonly onArrive: () => void,
  ) {
    this.backoff = new Backoff(deps.random);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.connectSoon(0);
  }

  stop() {
    this.running = false;
    this.halt();
    this.state = 'idle';
  }

  private halt() {
    this.gen++;
    if (this.timer) this.deps.clearTimer(this.timer);
    if (this.silence) this.deps.clearTimer(this.silence);
    this.timer = null;
    this.silence = null;
    this.abort?.abort();
    this.abort = null;
  }

  private connectSoon(ms: number, state: PaymailLiveState = 'connecting') {
    this.halt();
    this.state = state;
    const gen = this.gen;
    if (ms <= 0) {
      void this.connect(gen);
      return;
    }
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      if (gen === this.gen && this.running) void this.connect(gen);
    }, ms);
  }

  private failed(gen: number) {
    if (gen !== this.gen || !this.running) return;
    const { delay } = this.backoff.fail(this.deps.now());
    this.connectSoon(delay, 'backoff');
  }

  private armSilence(gen: number) {
    if (this.silence) this.deps.clearTimer(this.silence);
    this.silence = this.deps.setTimer(() => {
      this.silence = null;
      this.failed(gen);
    }, SILENCE_MS);
  }

  private arrive() {
    try {
      this.onArrive();
    } catch {
      /* a listener's bug never kills the stream */
    }
  }

  private async connect(gen: number) {
    this.state = 'connecting';
    if (!(await this.deps.enabled().catch(() => false))) {
      if (gen === this.gen && this.running) this.connectSoon(OFF_RETRY_MS, 'off');
      return;
    }
    let signed: SignedLive;
    try {
      signed = await this.deps.sign();
    } catch {
      return this.failed(gen);
    }
    if (gen !== this.gen || !this.running) return;
    const abort = new AbortController();
    this.abort = abort;
    const parser = new SseParser();
    try {
      const stream = await this.deps.open(
        this.deps.url,
        { Accept: 'text/event-stream', Authorization: liveAuthHeader(signed) },
        abort.signal,
      );
      if (gen !== this.gen) return;
      this.armSilence(gen);
      for await (const chunk of stream) {
        if (gen !== this.gen) return;
        this.armSilence(gen);
        for (const f of parser.feed(chunk)) {
          const ev = frameToEvent(f);
          if (!ev) continue;
          if (ev.type === 'ready') {
            this.backoff.ok();
            this.state = 'live';
            this.arrive();
          } else if (ev.type === 'paymail') this.arrive();
        }
      }
      // The server ended the stream (30-minute limit, restart, too many streams): connect again.
      this.failed(gen);
    } catch (e) {
      if (gen !== this.gen) return;
      // No such route yet (push server not updated): look again in 5 minutes, without hammering it.
      if (e instanceof LiveHttpError && e.status === 404) return this.connectSoon(OFF_RETRY_MS, 'off');
      this.failed(gen);
    }
  }
}

// ───────────────────────────── App singleton ─────────────────────────────

const isUiPage = () => typeof window !== 'undefined' && typeof document !== 'undefined';

type Entry = { id: string; live: PaymailLive; users: number; offVis: () => void };
let current: Entry | null = null;

/**
 * Keep this page's stream open for `identityAddress` while anyone holds it and the page is visible. One stream per
 * page: a different account takes it over (the old account's stream closes). Returns the release.
 */
export const acquirePaymailLive = (
  identityAddress: string,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  enabled: () => Promise<boolean>,
  deps: Partial<PaymailLiveDeps> = {},
): (() => void) => {
  if (!PAYMAIL_LIVE_BUILD || !isUiPage() || !identityAddress) return () => undefined;
  if (current && current.id !== identityAddress) {
    current.offVis();
    current.live.stop();
    current = null;
  }
  if (!current) {
    const live = new PaymailLive(
      {
        enabled,
        sign: () => signRequest(wallet, LIVE_ACTION, {}),
        open: fetchStream,
        now: () => Date.now(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
        random: Math.random,
        url: PAYMAIL_LIVE_URL,
        ...deps,
      },
      announcePaymailArrived,
    );
    // Hidden (phone in the background, tab behind others): close. Back in front: reconnect, and `ready` collects.
    const onVis = () => (document.visibilityState === 'hidden' ? live.stop() : live.start());
    document.addEventListener('visibilitychange', onVis);
    current = {
      id: identityAddress,
      live,
      users: 0,
      offVis: () => document.removeEventListener('visibilitychange', onVis),
    };
    if (document.visibilityState !== 'hidden') live.start();
  }
  const entry = current;
  entry.users++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    entry.users--;
    if (entry.users === 0 && current === entry) {
      entry.offVis();
      entry.live.stop();
      current = null;
    }
  };
};
