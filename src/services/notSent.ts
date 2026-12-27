/**
 * Proof that a payment did not go out: the only thing that gives a spending limit its amount back.
 *
 * Every limit (rooms, paid listening, calls, agents, pots, drops, streaming, envelopes, Ask b, name batches) counts a
 * payment before it is sent. Taking it off again needs a NotSentProof, and only provenNotSent makes one. The words of
 * an error are never proof: a site or a server can write them, and they are written for people (utils/sendErrors.ts).
 * Anything not listed here stays counted.
 */
import type { ReleaseOutcome } from './unsentGuard';

declare const brand: unique symbol;
export type NotSentProof = { readonly [brand]: 'not-sent' };

const issued = new WeakSet<object>();
/** Was this made by provenNotSent? A look-alike object is not: every limit checks before it gives anything back. */
export const isNotSentProof = (p: unknown): p is NotSentProof => typeof p === 'object' && p !== null && issued.has(p);

/**
 * The wallet's own error codes for a call that ended before anything was signed or broadcast. Not here on purpose: full
 * storage, internal errors, network errors and refusals by the network (those need `refusalProven`).
 */
export const BEFORE_SIGNING_CODES: ReadonlySet<string> = new Set([
  'ERR_WALLET_LOCKED',
  'ERR_PERMISSION_DENIED',
  'WERR_INSUFFICIENT_FUNDS',
  'WERR_LOCAL_STORE_NEEDED',
  'WERR_NOT_ACTIVE',
  'WERR_SPENT_ELSEWHERE',
]);

/**
 * An error our own wallet answered a signing call with. `notSent` is the background's own record that no signed payment
 * reached storage during the call, or that the refused one is proven dead on chain (background.ts).
 */
const walletSaysNotSent = (e: unknown): boolean => {
  const o = e as { notSent?: unknown; code?: unknown } | null | undefined;
  return o?.notSent === true || (typeof o?.code === 'string' && BEFORE_SIGNING_CODES.has(o.code));
};

export type SendWatch = {
  /** Nothing that could send was asked of the wallet, or every such call is known to have ended before sending. */
  nothingLeft(): boolean;
};

export type NotSentEvidence =
  /** The wallet context the payment ran on (watchSend). */
  | { by: 'watch'; watch: SendWatch }
  /** A signed payment a server refused: the network has no copy and the wallet dropped it (unsentGuard.ts). */
  | { by: 'release'; outcome: ReleaseOutcome }
  /** Signing itself failed for a payment made with noSend, so nothing was ever handed to anyone. */
  | { by: 'unsigned' }
  /** The wallet's answer to aborting the action before it was signed. */
  | { by: 'abort'; aborted: unknown }
  /** The background's own createAction: no signed payment reached storage, or the refusal is proven on chain. */
  | { by: 'storage'; processStarted: boolean; refusalProven: boolean };

const holds = (e: NotSentEvidence): boolean => {
  switch (e.by) {
    case 'watch':
      return e.watch.nothingLeft();
    case 'release':
      return e.outcome.kind === 'aborted' && e.outcome.aborted === true;
    case 'unsigned':
      return true;
    case 'abort':
      return e.aborted === true;
    case 'storage':
      return !e.processStarted || e.refusalProven;
  }
};

/** The proof, or null: then the amount stays counted. */
export const provenNotSent = (e: NotSentEvidence): NotSentProof | null => {
  if (!holds(e)) return null;
  const p = Object.freeze({}) as NotSentProof;
  issued.add(p);
  return p;
};

type Args = { options?: { signAndProcess?: boolean } } | undefined;

/**
 * The context with its wallet watched. createAction with signAndProcess:false only builds; any other createAction, and
 * every signAction, may send. A signature made on its own (createSignature) can be used anywhere, so it counts as sent.
 * A context with no wallet can't be watched, so nothing is proven for it.
 */
export const watchSend = <C>(ctx: C): { ctx: C; watch: SendWatch } => {
  const w = (ctx as { wallet?: object } | null)?.wallet;
  if (!w) return { ctx, watch: { nothingLeft: () => false } };
  let running = 0;
  let mayBeOut = false;
  const call = async (run: () => Promise<unknown>, builds: boolean): Promise<unknown> => {
    running++;
    try {
      const r = await run();
      if (!builds || (r as { txid?: unknown } | null)?.txid) mayBeOut = true;
      return r;
    } catch (e) {
      if (!builds && !walletSaysNotSent(e)) mayBeOut = true;
      throw e;
    } finally {
      running--;
    }
  };
  const wallet = new Proxy(w, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      const f = v as (...a: unknown[]) => Promise<unknown>;
      if (prop === 'createSignature')
        return (...a: unknown[]) => {
          mayBeOut = true;
          return f.apply(target, a);
        };
      if (prop === 'createAction')
        return (...a: unknown[]) => call(() => f.apply(target, a), (a[0] as Args)?.options?.signAndProcess === false);
      if (prop === 'signAction') return (...a: unknown[]) => call(() => f.apply(target, a), false);
      return f.bind(target);
    },
  });
  const watched = Object.assign(Object.create(Object.getPrototypeOf(ctx) as object | null), ctx, { wallet }) as C;
  return { ctx: watched, watch: { nothingLeft: () => running === 0 && !mayBeOut } };
};
