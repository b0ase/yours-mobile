import { Hash, Utils } from '@bsv/sdk';

/**
 * Parts of a longer job already paid for (a release's tracks, a post's media), kept on this device per account until
 * the job is done. A job that stops half-way, by an account switch and its reload or anything else, is finished without
 * paying for those parts again.
 */
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const MOST = 100;

export const partKey = (bytes: ArrayBuffer | Uint8Array, ...about: string[]): string =>
  Utils.toHex(
    Hash.sha256([
      ...Hash.sha256(Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))),
      ...Utils.toArray(JSON.stringify(about), 'utf8'),
    ]),
  );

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
  const write = (v: Record<string, string>) => {
    const rows = Object.entries(v).slice(-MOST);
    try {
      if (rows.length) store?.setItem(at, JSON.stringify(Object.fromEntries(rows)));
      else store?.removeItem(at);
    } catch {
      /* storage full or blocked: only the shortcut is lost */
    }
  };
  return {
    get: (key: string): string | undefined => (typeof read()[key] === 'string' ? read()[key] : undefined),
    add: (key: string, id: string) => write({ ...read(), [key]: id }),
    /** The job is finished: the same files may be used in a new one. */
    done: (keys: readonly string[]) =>
      write(Object.fromEntries(Object.entries(read()).filter(([k]) => !keys.includes(k)))),
  };
};
