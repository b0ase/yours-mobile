/**
 * Work that pays in parts, carried on after a stop: never pays a part twice.
 *
 * The rule: a part is offered again only when the wallet proves it didn't go out (services/notSent.ts). An answer that
 * was lost, a page that closed or an error in words is no proof: that part is "may have gone out", and only the person,
 * after looking in History, can say it wasn't. So each part is written down BEFORE it is sent, and one job runs in one
 * tab at a time.
 */
import { provenNotSent, watchSend } from '../../services/notSent';
import { DIED_MID_CALL } from '../../utils/sendErrors';
import type { PaidParts } from './paidParts';

export const MAY_BE_OUT = 'The wallet didn’t say whether this went out. Check History before you do anything else.';
export const NO_ROOM =
  'This device’s storage is full or blocked, so what has been paid can’t be written down. Nothing was sent. Free some space and try again.';

export class JobBusyError extends Error {
  constructor() {
    super(
      'This is already being done in another tab. Let it finish there, then open it again. If it’s stuck, close the other tab.',
    );
    this.name = 'JobBusyError';
  }
}

type Locks = Pick<LockManager, 'request'>;
const here = new Set<string>();
/**
 * Runs `job` unless this account is already doing the same one, in any tab. Never waits: what the other tab does changes
 * what is left to do, so this one has to look again. (Where the browser has no locks, only this page is guarded.)
 */
export async function oneJobAtATime<T>(
  name: string,
  job: () => Promise<T>,
  locks: Locks | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks,
): Promise<T> {
  if (here.has(name)) throw new JobBusyError();
  here.add(name);
  try {
    if (!locks) return await job();
    return (await locks.request(`bwx.job.${name}`, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new JobBusyError();
      return job();
    })) as T;
  } finally {
    here.delete(name);
  }
}

/** Is this job being done now, in this tab or another? Asks only: it never holds the lock, so it can't make a job look busy. */
export async function jobRunning(
  name: string,
  locks: Pick<LockManager, 'query'> | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks,
): Promise<boolean> {
  if (here.has(name)) return true;
  return !!(await locks?.query())?.held?.some((l) => l.name === `bwx.job.${name}`);
}
/** Resolves once the job isn't running anywhere. Rejects when `signal` aborts. */
export async function jobEnded(
  name: string,
  signal: AbortSignal,
  locks: Locks | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks,
): Promise<void> {
  if (locks) await locks.request(`bwx.job.${name}`, { mode: 'shared', signal }, async () => undefined);
  // This page's own mark goes a moment after its lock; without locks it is all there is.
  while (here.has(name)) {
    signal.throwIfAborted();
    await new Promise((r) => setTimeout(r, 100));
  }
}

export type PartResult<T> = { out: 'yes'; value: T } | { out: 'no'; why: unknown } | { out: 'maybe'; why: unknown };

/**
 * Sends one part and says whether it went out: 'no' only with proof. `run` gets the wallet context to use, and returns
 * the sender's result: a txid means it went out, whatever else is said. `signsText`: the signatures it makes are on
 * inscriptions and posts (AIP), never on a payment, so making one doesn't count as having paid.
 */
export async function sendPart<C extends { wallet: object }, R extends { txid?: string; error?: unknown }>(
  ctx: C,
  run: (ctx: C) => Promise<R>,
  o: { signsText?: boolean } = {},
): Promise<PartResult<R & { txid: string }>> {
  const { ctx: watched, watch } = watchSend(ctx);
  // Most senders build first and sign after. Our wallet sends nothing on a build, but a build whose answer was lost says
  // nothing at all, and a wallet may answer one by sending at once (runPipeline.js takes that too): so it's no proof.
  let lost = false;
  const use = {
    ...watched,
    wallet: new Proxy(watched.wallet, {
      get: (w, prop, recv) => {
        const own = o.signsText && prop === 'createSignature';
        const v = Reflect.get(own ? ctx.wallet : w, prop, own ? ctx.wallet : recv) as unknown;
        if (typeof v !== 'function') return v;
        const f = v as (...a: unknown[]) => unknown;
        if (own) return f.bind(ctx.wallet);
        if (prop !== 'createAction') return f;
        return async (...a: unknown[]) => {
          try {
            return await f(...a);
          } catch (e) {
            if (DIED_MID_CALL.test(e instanceof Error ? e.message : String(e))) lost = true;
            throw e;
          }
        };
      },
    }),
  };
  let why: unknown;
  try {
    const r = await run(use);
    if (r.txid) return { out: 'yes', value: r as R & { txid: string } };
    why = r.error ?? new Error('The wallet returned no transaction.');
  } catch (e) {
    why = e;
  }
  return { out: !lost && provenNotSent({ by: 'watch', watch }) ? 'no' : 'maybe', why };
}

/** A part that may have gone out, or (`done`) one that certainly did: not sent again until the person says so. */
export class PartUnsureError extends Error {
  constructor(
    /** What it is, for people: "Track 2". */
    readonly part: string,
    readonly key: string,
    /** The attempt it is about (paidParts.ts start), or the id it went out as. */
    readonly mark = '',
    readonly done = false,
  ) {
    super(done ? `${part} already went out.` : `${part} may have gone out. ${MAY_BE_OUT}`);
    this.name = 'PartUnsureError';
  }
}

const asError = (e: unknown, part: string) =>
  e instanceof Error ? e : new Error(typeof e === 'string' && e ? e : `${part} wasn’t sent.`);

/** One part of a job, paid once: its id from an earlier try, or from sending it now. Written down before it is sent. */
export async function payPartOnce<C extends { wallet: object }>(
  parts: PaidParts,
  key: string,
  part: string,
  ctx: C,
  run: (ctx: C) => Promise<{ txid?: string; error?: unknown }>,
  idOf: (txid: string) => string,
  o: { signsText?: boolean } = {},
): Promise<string> {
  return oneJobAtATime(partLock(parts, key), async () => {
    const had = parts.get(key);
    if (had) return had;
    const open = parts.maybe(key);
    if (open) throw new PartUnsureError(part, key, open);
    const mark = parts.start(key);
    if (!mark) throw new Error(NO_ROOM);
    const r = await sendPart(ctx, run, o);
    if (r.out === 'yes') {
      const id = idOf(r.value.txid);
      parts.add(key, id);
      return id;
    }
    if (r.out === 'maybe') throw new PartUnsureError(part, key, mark);
    parts.forget(key);
    throw asError(r.why, part);
  });
}
/** Paying a part and answering for it take the same lock: an answer never lands while a tab is sending that part. */
const partLock = (parts: PaidParts, key: string) => `part.${parts.at}.${key}`;

/**
 * What the person found in History for a part that may have gone out: its id, or null for "it didn't". Returns '' when
 * that settled it, else what to tell them: another tab knew more, and what it noted stands.
 */
export async function settlePart(parts: PaidParts, part: PartUnsureError, id: string | null): Promise<string> {
  try {
    return await oneJobAtATime(partLock(parts, part.key), async () => {
      const r = parts.settle(part.key, part.mark, id);
      if (r.now === 'sent') return `${part.part} was already sent, from another tab. It won’t be sent again.`;
      if (r.now === 'changed')
        return `${part.part} was dealt with in another tab. Check History before you do it again.`;
      return r.now === 'unsaved' ? 'This device’s storage is full or blocked, so that can’t be written down.' : '';
    });
  } catch (e) {
    if (e instanceof JobBusyError) return e.message;
    throw e;
  }
}
