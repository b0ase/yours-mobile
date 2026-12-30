import { Hash, Utils } from '@bsv/sdk';

/**
 * Parts of a longer job already paid for (a release's tracks, a post's media, a bounty's transfers), kept on this device
 * per account. A job that stops half-way, by an account switch and its reload or anything else, is finished without
 * paying for those parts again. A part is noted as started before it is sent: until its answer comes it may have gone
 * out (payOnce.ts).
 */
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const MOST = 1000;
/** An attempt that hasn't been answered for: '?' and a name of its own, so an answer about one never settles another. */
const STARTED = '?';
const isId = (v: unknown): v is string => typeof v === 'string' && !v.startsWith(STARTED);
export type Settled = { now: 'settled' } | { now: 'sent'; id: string } | { now: 'changed' } | { now: 'unsaved' };

export const partKey = (bytes: ArrayBuffer | Uint8Array, ...about: string[]): string =>
  Utils.toHex(
    Hash.sha256([
      ...Hash.sha256(Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))),
      ...Utils.toArray(JSON.stringify(about), 'utf8'),
    ]),
  );
/** The key of a part that is words, not a file. */
export const wordsKey = (...about: string[]): string => partKey(new Uint8Array(), ...about);

export type PaidParts = ReturnType<typeof paidParts>;
export const paidParts = (
  job: string,
  account: string | undefined,
  store: Store | undefined = globalThis.localStorage,
) => {
  const at = `bwx.paidParts.${job}.${account ?? 'default'}`;
  const read = (): Record<string, string> => {
    try {
      const v = JSON.parse(store?.getItem(at) ?? '{}') as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  /** False when it isn't kept: then nothing may be sent on the strength of it. */
  const write = (v: Record<string, string>): boolean => {
    const rows = Object.entries(v).slice(-MOST);
    try {
      if (!store) return false;
      if (rows.length) store.setItem(at, JSON.stringify(Object.fromEntries(rows)));
      else store.removeItem(at);
      return true;
    } catch {
      return false;
    }
  };
  const without = (keys: readonly string[]) =>
    write(Object.fromEntries(Object.entries(read()).filter(([k]) => !keys.includes(k))));
  return {
    /** Where it is kept: what a lock on one of its parts is named after. */
    at,
    /** Its id, when it certainly went out. */
    get: (key: string): string | undefined => {
      const v = read()[key];
      return isId(v) ? v : undefined;
    },
    /** The attempt that was started and never answered for: it may have gone out. */
    maybe: (key: string): string | undefined => {
      const v = read()[key];
      return v === undefined || isId(v) ? undefined : String(v);
    },
    /** The new attempt's mark, or null when it isn't kept. */
    start: (key: string): string | null => {
      const mark = `${STARTED}${crypto.randomUUID()}`;
      return write({ ...read(), [key]: mark }) ? mark : null;
    },
    /**
     * The person's answer about the attempt `mark`: its id, or null for "it didn't go out". Only while that attempt is
     * still the open question: an id noted since, or a newer attempt, is never touched.
     */
    settle: (key: string, mark: string, id: string | null): Settled => {
      const v = read()[key];
      if (isId(v)) return { now: 'sent', id: v };
      if (v === undefined || v !== mark) return { now: 'changed' };
      return (id === null ? without([key]) : write({ ...read(), [key]: id })) ? { now: 'settled' } : { now: 'unsaved' };
    },
    /** "Do it again anyway": the person means to pay again for the part that went out as `id`. */
    again: (key: string, id: string): boolean => read()[key] === id && without([key]),
    add: (key: string, id: string) => write({ ...read(), [key]: id }),
    /** The wallet proved it didn't go out (payOnce.ts). Never for a person's answer: that is `settle`. */
    forget: (key: string) => without([key]),
    /** The job is finished: the same files may be used in a new one. */
    done: (keys: readonly string[]) => without(keys),
  };
};
