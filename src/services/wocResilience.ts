/**
 * Make the wallet's chain-data lookups survive WhatsOnChain rate limits (owner's $2 send, 28 Oct 2026: "An internal
 * error has occurred." twice).
 *
 * The wallet's services are @1sat/client OneSatServices (api.1sat.app first). They hand some calls to a
 * wallet-toolbox `Services` (`fallbackServices`) whose WhatsOnChain provider makes anonymous calls (no key in any
 * build). Its getRawTx / getMerklePath / getBlockHeaderByHash / getChainInfo loops try only twice on HTTP 429 and
 * then throw a bare WERR_INTERNAL ("An internal error has occurred."), which said nothing about rate limits or money.
 *
 * Three things here, all inside the services layer this wallet controls (no toolbox patch):
 * 1. withBackoff: every WhatsOnChain HTTP request retries 429/503 with exponential backoff and jitter, up to 6
 *    attempts within about 10 s. If every attempt is rate-limited it throws WocRateLimited, which says so. It can't
 *    say nothing was sent: this wraps every request, so it doesn't know whether a payment was already under way.
 * 2. An optional key from the build env VITE_WOC_API_KEY (the name only; never commit a value). A keyed client gets
 *    WhatsOnChain's higher limits.
 * 3. Provider fallback: OneSatServices.getRawTx / getMerklePath (api.1sat.app, GorillaPool's 1sat stack) fall back to
 *    the toolbox Services chain (WhatsOnChain with the backoff above, plus the toolbox's other providers such as
 *    ARC/Arcade proofs where configured) when 1sat fails, instead of failing the payment.
 */

export type HttpResponse = { status: number; statusText?: string; ok?: boolean; headers?: unknown; data?: unknown };
type Request = (url: string, options: Record<string, unknown>) => Promise<HttpResponse>;

export const RATE_LIMIT_MESSAGE =
  'WhatsOnChain is rate-limiting this wallet (HTTP 429 Too Many Requests). Wait a minute. If you were paying someone, check History before you try again.';

export class WocRateLimited extends Error {
  code = 'WOC_RATE_LIMITED';
  constructor(
    readonly attempts: number,
    readonly url: string,
  ) {
    super(RATE_LIMIT_MESSAGE);
    this.name = 'WocRateLimited';
  }
}

export interface BackoffOptions {
  attempts?: number;
  baseMs?: number;
  maxDelayMs?: number;
  /** The total wait budget across retries. */
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const isRateLimited = (r: HttpResponse) => r.status === 429 || r.status === 503 || r.statusText === 'Too Many Requests';

const retryAfterMs = (r: HttpResponse): number | null => {
  const h = r.headers as { get?: (k: string) => string | null } | Record<string, string> | undefined;
  const v =
    typeof (h as { get?: unknown })?.get === 'function'
      ? (h as { get: (k: string) => string | null }).get('retry-after')
      : (h as Record<string, string> | undefined)?.['retry-after'];
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n * 1000 : null;
};

/** Wrap one HTTP request function with 429 backoff. Pure (sleep and random are injectable for tests). */
export function withBackoff(request: Request, o: BackoffOptions = {}): Request {
  const attempts = o.attempts ?? 6;
  const base = o.baseMs ?? 500;
  const maxDelay = o.maxDelayMs ?? 4000;
  const budget = o.budgetMs ?? 10_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = o.random ?? Math.random;
  return async (url, options) => {
    let waited = 0;
    for (let i = 1; ; i++) {
      const r = await request(url, options);
      if (!isRateLimited(r)) return r;
      if (i >= attempts || waited >= budget) throw new WocRateLimited(i, url);
      // Full jitter on an exponential step, never under Retry-After, never past the remaining budget.
      const step = Math.min(maxDelay, base * 2 ** (i - 1));
      const delay = Math.min(
        Math.max(retryAfterMs(r) ?? 0, Math.round(step / 2 + random() * (step / 2))),
        budget - waited,
      );
      waited += delay;
      await sleep(delay);
    }
  };
}

type WocLike = { request?: Request; apiKey?: string; __bwxHardened?: boolean };
type ToolboxServicesLike = { whatsonchain?: WocLike; getRawTx?: unknown; getMerklePath?: unknown };
type Result = { error?: unknown; rawTx?: unknown; merklePath?: unknown };
type OneSatLike = {
  fallbackServices?: ToolboxServicesLike;
  getRawTx?: (txid: string, useNext?: boolean) => Promise<Result>;
  getMerklePath?: (txid: string, useNext?: boolean) => Promise<Result>;
  __bwxFallback?: boolean;
};

/** Backoff + optional key on a toolbox WhatsOnChain provider instance. Returns false when it isn't one. */
export function hardenWhatsOnChain(woc: WocLike | undefined, apiKey?: string, o?: BackoffOptions): boolean {
  if (!woc || typeof woc.request !== 'function') return false;
  if (woc.__bwxHardened) return true;
  woc.request = withBackoff(woc.request.bind(woc), o);
  if (apiKey && apiKey.trim() && !(woc.apiKey ?? '').trim()) woc.apiKey = apiKey.trim();
  woc.__bwxHardened = true;
  return true;
}

export interface FallbackOptions {
  /**
   * The wallet's own copy of a transaction (storage rawTx), checked before any network lookup for getRawTx. An
   * unconfirmed change coin of ours is often not served yet by api.1sat.app or WhatsOnChain (TERRORNODE audit,
   * 29 Oct 2026); storage already holds its raw bytes. Never throws: undefined means "not held".
   */
  localRawTx?: (txid: string) => Promise<number[] | undefined>;
  /** Pause before the second try of each provider. Injectable for tests. */
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * getRawTx / getMerklePath: the wallet's stored copy first (getRawTx only), then api.1sat.app, then the toolbox chain
 * (WhatsOnChain with backoff), and if both failed one more round of both after a short pause. A provider that throws
 * is treated as a failed answer, never as a thrown error, so the toolbox sees `{ error }` and not a crash.
 */
export function addProviderFallback(svc: OneSatLike | undefined, o: FallbackOptions = {}): boolean {
  const fb = svc?.fallbackServices as
    | { getRawTx?: (t: string) => Promise<Result>; getMerklePath?: (t: string) => Promise<Result> }
    | undefined;
  if (!svc || !fb || typeof svc.getRawTx !== 'function' || typeof svc.getMerklePath !== 'function') return false;
  if (svc.__bwxFallback) return true;
  const delay = o.retryDelayMs ?? 750;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const wrap = (key: 'getRawTx' | 'getMerklePath', has: (r: Result) => boolean) => {
    const primary = svc[key]!.bind(svc);
    const second = fb[key]?.bind(fb);
    const tryOne = async (f: (txid: string, useNext?: boolean) => Promise<Result>, txid: string, useNext?: boolean) => {
      try {
        return await f(txid, useNext);
      } catch (e) {
        console.warn(`[services] ${key} lookup failed for ${txid}:`, e);
        return { error: e } as Result;
      }
    };
    svc[key] = async (txid: string, useNext?: boolean) => {
      if (key === 'getRawTx' && o.localRawTx) {
        const raw = await o.localRawTx(txid).catch(() => undefined);
        if (raw?.length) return { txid, name: 'wallet-storage', rawTx: raw } as Result;
      }
      let first: Result | undefined;
      for (let round = 0; round < 2; round++) {
        if (round > 0) await sleep(delay);
        const r = await tryOne(primary, txid, useNext);
        if (has(r)) return r;
        first ??= r;
        if (second) {
          const s = await tryOne(second, txid);
          if (has(s)) return s;
        }
      }
      return first!;
    };
  };
  wrap('getRawTx', (r) => !!r?.rawTx && !r.error);
  wrap('getMerklePath', (r) => !!r?.merklePath && !r.error);
  svc.__bwxFallback = true;
  return true;
}

/** The build's optional WhatsOnChain key (env name only; the value is never in the repo). */
export const wocApiKeyFromEnv = (): string => {
  try {
    return (import.meta.env?.VITE_WOC_API_KEY as string | undefined) ?? '';
  } catch {
    return '';
  }
};

/** Apply both to the wallet's OneSatServices (and its toolbox fallback). */
export function hardenWalletServices(
  services: unknown,
  apiKey = wocApiKeyFromEnv(),
  fallback: FallbackOptions = {},
  backoff?: BackoffOptions,
): boolean {
  const svc = services as OneSatLike & ToolboxServicesLike;
  const toolbox = svc?.fallbackServices ?? svc;
  const a = hardenWhatsOnChain(toolbox?.whatsonchain, apiKey, backoff);
  const b = addProviderFallback(svc, fallback);
  return a || b;
}
