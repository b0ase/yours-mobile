/**
 * One approval pays once, whatever asks for it again.
 *
 * Each approval on the wallet's own pages has a random id, and each payment made under it a step number (a mint can make
 * two). The background writes the id down before any coin is picked, and answers a repeat from what it wrote:
 *   - still going: the repeat waits for the same answer;
 *   - paid: the first one's answer again, and nothing is paid;
 *   - ended before anything was sent: the note is taken away, so the same approval may be tried again;
 *   - anything else, also when the background stopped in between: nobody knows, so the repeat is told to check History.
 * Amounts and people are never compared: two payments of the same sum to the same person have two ids.
 *
 * Kept in storage.local, so it is still there after the background stops or the browser is closed. What is kept says
 * nothing about the payment: the id and what was asked for only as hashes (the second one made with the id, which is
 * nowhere on disk), when, and the transaction's id. A day later it is gone, also when nothing is paid meanwhile (tidy).
 */
import { Hash, Utils } from '@bsv/sdk';

export const APPROVED_KEY = 'bwxApprovedOnce.v1';
/** An id is made for one sheet on one page, so nothing asks with it again much later. */
export const KEEP_MS = 24 * 60 * 60_000;
/**
 * A note is never taken away inside its day: without it the same approval could be paid again. It is made smaller
 * instead. The newest KEEP_WHOLE can give their answer again (about 170 bytes each); an older one only says that the
 * approval was used (about 50), and a repeat of it is told to check History. Past MOST in one day, about 1.1 MB, a new
 * payment is refused.
 */
export const KEEP_WHOLE = 500;
export const MOST = 20_000;

export const MAY_HAVE_GONE_OUT =
  'The wallet can’t confirm whether this payment already went out, so it wasn’t sent now. Check History before you try again.';
export const ALREADY_APPROVED = 'ALREADY_APPROVED';
export const NOT_NOTED =
  'The wallet couldn’t note this payment down first, so nothing was sent. Try again in a moment.';

/** The day's limit: when the first of today's notes goes, there is room again. */
export const limitReached = (until: number): string => {
  const when = new Date(until).toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' });
  return `This wallet has reached its limit of ${MOST.toLocaleString('en-GB')} approved payments in 24 hours, so nothing was sent. It can pay again from ${when}.`;
};

/** The notes can't be read: whether this approval was used before isn't known. */
class Unreadable extends Error {}
class LimitReached extends Error {}

type Answer = Record<string, unknown> & { success?: boolean; data?: unknown; notSent?: unknown };
/**
 * `at`, when. `what`, what was asked for (as a short hash). How it ended: 'paid', with the transaction's id ('queued':
 * it had yet to be sent), or 'signed', only signatures were given (MNEE, which its own server sends) and the same bytes
 * may be signed again. With no `end` nobody knows; with no `what` either it is one made small.
 */
type End = { end: 'paid' | 'queued'; txid: string } | { end: 'signed' };
type Note = { at: number; what?: string; end?: End['end']; txid?: string };
type Notes = Record<string, Note>;
export type NoteStore = { read: () => Promise<Notes>; write: (n: Notes) => Promise<void> };

/** Random, and made by the page for one opened approval; `#n` counts the payments made under it. */
const ID = /^[0-9a-f-]{16,64}#\d{1,3}$/;
export const isApprovalId = (x: unknown): x is string => typeof x === 'string' && ID.test(x);

const small = (n: Note): Note => ({ at: n.at });
/** Those of today, the newest `whole` of them as they are and the others made small. */
const ofToday = (n: Notes, now: number, whole = KEEP_WHOLE): Notes => {
  const today = Object.entries(n).filter(([, v]) => now - v.at < KEEP_MS);
  if (today.length <= whole) return Object.fromEntries(today);
  return Object.fromEntries(today.sort((a, b) => b[1].at - a[1].at).map(([k, v], i) => [k, i < whole ? v : small(v)]));
};
type Asked = { action?: unknown; account?: unknown; params?: unknown };
/**
 * What a payment says it pays, without anything that is made afresh each time it is built (change, addresses). A
 * repeat that says something else is not the same step, so it gets neither the first one's answer nor a payment.
 */
export const whatItPays = (m: Asked): string => {
  const p = (m.params ?? {}) as {
    data?: number[];
    hashToDirectlySign?: number[];
    reference?: unknown;
    description?: unknown;
    outputs?: { satoshis?: unknown }[];
  };
  const sums = Array.isArray(p.outputs) ? p.outputs.map((o) => o?.satoshis ?? null) : [];
  const signed = p.hashToDirectlySign ?? p.data;
  const of = signed ? Utils.toHex(Hash.sha256(Array.from(signed))) : null;
  return JSON.stringify([m.action, m.account ?? null, of, p.reference ?? null, p.description ?? null, sums]);
};
/** Built for signing and nothing more: no money has moved yet. */
const onlyBuilt = (a: Answer): boolean => {
  const d = a.data as { txid?: unknown; signableTransaction?: unknown } | undefined;
  return !!d?.signableTransaction && !d.txid;
};
/** Enough of a hash that no two approvals of a day meet (`length` in hex characters). */
const sha = (text: string, length: number) => Utils.toHex(Hash.sha256(Utils.toArray(text, 'utf8'))).slice(0, length);
/** What is kept of an answer: enough to give it again. Undefined: it can't be given again, so the end stays unknown. */
const endOf = (a: Answer): End | undefined => {
  const d = (a.data ?? {}) as { txid?: unknown; pending?: unknown; signature?: unknown };
  if (typeof d.txid === 'string' && d.txid) return { end: d.pending === true ? 'queued' : 'paid', txid: d.txid };
  return d.signature ? { end: 'signed' } : undefined;
};

const refused = (): Answer => ({ success: false, error: MAY_HAVE_GONE_OUT, code: ALREADY_APPROVED });

export class ApprovedOnce {
  private readonly going = new Map<string, { what: string; answer: Promise<Answer> }>();
  /** Reads and writes of the notes, one at a time: two payments ending together both stay written down. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly store: NoteStore,
    private readonly now: () => number = Date.now,
  ) {}

  private change<T>(f: (n: Notes) => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () =>
      f(
        await this.store.read().catch((e: unknown) => {
          throw new Unreadable(String(e));
        }),
      ),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }
  /** Before a new payment. No room: every note is made small, and it is tried once more. Then it throws. */
  private noteNew = async (n: Notes) => {
    const notes = ofToday(n, this.now());
    const all = Object.values(notes);
    if (all.length > MOST) throw new LimitReached(limitReached(Math.min(...all.map((v) => v.at)) + KEEP_MS));
    try {
      await this.store.write(notes);
    } catch {
      await this.store.write(ofToday(notes, this.now(), 0));
    }
  };
  /**
   * After a payment. Nothing is made smaller or given up for this one: if it can't be written, what was noted before
   * the payment is still there, and that is enough for it never to be paid again.
   */
  private noteEnd = (key: string, note: Note | null): Promise<void> =>
    this.change(async (n) => {
      const next = { ...n };
      if (note) next[key] = note;
      else delete next[key];
      await this.store.write(ofToday(next, this.now()));
    }).catch(() => undefined);

  /** At start-up: notes past their day go, also when nobody pays anything. */
  tidy = (): Promise<void> =>
    this.change(async (n) => {
      const kept = ofToday(n, this.now());
      if (Object.keys(kept).length < Object.keys(n).length) await this.store.write(kept);
    }).catch(() => undefined);

  /** `pay` is called at most once for an id, and only after that is written down. It never throws: it answers. */
  run(id: string, what: string, pay: () => Promise<Answer>): Promise<Answer> {
    // At once, before anything is waited for: two requests in the same moment meet here.
    const same = this.going.get(id);
    if (same) return same.what === what ? same.answer : Promise.resolve(refused());
    const answer = this.once(id, what, pay).finally(() => this.going.delete(id));
    this.going.set(id, { what, answer });
    return answer;
  }

  private async once(id: string, what: string, pay: () => Promise<Answer>): Promise<Answer> {
    const key = sha(id, 32);
    const hash = sha(`${id} ${what}`, 16);
    let before: Note | undefined;
    try {
      before = await this.change(async (n) => {
        const had = n[key];
        if (!had) await this.noteNew({ ...n, [key]: { at: this.now(), what: hash } });
        return had;
      });
    } catch (e) {
      // It may have been paid already: never "nothing was sent", or somebody pays again by hand.
      if (e instanceof Unreadable) return refused();
      return { success: false, error: e instanceof LimitReached ? e.message : NOT_NOTED, notSent: true };
    }
    const sameAsk = before?.what === hash;
    if (before?.txid && sameAsk)
      return { success: true, data: { txid: before.txid, ...(before.end === 'queued' && { pending: true }) } };
    if (before && !(before.end === 'signed' && sameAsk)) return refused();
    const a = await pay();
    if (before) return a; // the same bytes signed again: nothing new to note
    const nothingSent = a.success ? onlyBuilt(a) : a.notSent === true;
    const end = a.success && !nothingSent ? endOf(a) : undefined;
    if (nothingSent) await this.noteEnd(key, null);
    else if (end) await this.noteEnd(key, { at: this.now(), what: hash, ...end });
    return a;
  }
}

/** A handler that answers through a callback, as a promise of that answer. Ended without one: nobody knows. */
export const answerOf = <A extends object>(handle: (respond: (a: A) => void) => Promise<unknown>): Promise<Answer> =>
  new Promise((resolve) => {
    const noAnswer = (e?: unknown) =>
      resolve({ success: false, error: e instanceof Error && e.message ? e.message : MAY_HAVE_GONE_OUT });
    handle((a) => resolve(a as Answer)).then(() => noAnswer(), noAnswer);
  });

/** In storage.local. A store that can't be read or written throws, and then nothing is paid. */
export const approvedNotes: NoteStore = {
  read: async () => ((await chrome.storage.local.get(APPROVED_KEY))[APPROVED_KEY] ?? {}) as Notes,
  write: async (n) => chrome.storage.local.set({ [APPROVED_KEY]: n }),
};
