/**
 * How one storage key becomes backup records and back. Text in, text out, so every rule here is tested without a device.
 *
 * Record ids are `<key>|<account>|<item>`: the storage key without its account, the account's identity address ('' for
 * what belongs to the whole device), and the item inside it ('' when the whole value is one record).
 */
import { ORDER } from './records';

export type Account = { id: string; pub: string };
export type Kind = 'letters' | 'posts' | 'payments' | 'notes' | 'settings';
export type Items = Map<string, unknown>;

export type Source = {
  /** The storage key. `*` stands for the account: its identity address, or its public key with `by: 'pub'`. */
  key: string;
  kind: Kind;
  by?: 'pub';
  /** One storage key that holds every account's items: read and written per account all the same. */
  shared?: true;
  /**
   * 'keep': an item that isn't here any more was not deleted by the person (a letter this device trimmed, a pot whose
   * account left), so its record stays; or a test for which items that goes for. Without it, an item gone from a list that is still there is a delete.
   */
  gone?: 'keep' | ((item: string) => boolean);
  /**
   * The items in the stored text. null: it is missing or can't be read, which is a loss and never a delete, so the
   * backup's copy comes back. `known`: whether this device has had the item in the backup before.
   */
  read(raw: string | null, a: Account | null, known: (item: string) => boolean): Items | null;
  /** The stored text with `changes` in it (null: deleted). undefined: leave it. */
  write?(raw: string | null, changes: Items, a: Account | null): string | null | undefined;
  /** Instead of `write`, for what must go through its own store. */
  apply?(changes: Items, a: Account): void;
  /** Tell the screens. */
  changed?(a: Account | null): void;
  /** Ids to leave out of the merged set: the same answer on every device. */
  drop?(items: { item: string; v: unknown; at: number }[], now: number): string[];
};

const parsed = (raw: string | null): unknown => {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};
export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
type Base = Pick<Source, 'key' | 'kind'> & Partial<Pick<Source, 'by' | 'changed'>>;

/**
 * The whole value is one record. `clears`: the wallet removes this key to say "the default", so missing means deleted;
 * for the others a missing key is a loss.
 */
export const value = (b: Base & { clears?: boolean }): Source => ({
  ...b,
  read: (raw) => (raw !== null ? new Map([['', raw]]) : b.clears ? new Map() : null),
  write: (_raw, changes) => {
    const v = changes.get('');
    return v === null ? null : typeof v === 'string' ? v : undefined;
  },
});

/** Only the named parts of a settings object. Anything else in it is neither read nor written. */
export const fields = (b: Base & { only: readonly string[] }): Source => ({
  ...b,
  read: (raw) => {
    const o = parsed(raw);
    if (!isObject(o)) return null;
    return new Map(b.only.filter((f) => o[f] !== undefined && o[f] !== null).map((f) => [f, o[f]]));
  },
  write: (raw, changes) => {
    const was = parsed(raw);
    const o = isObject(was) ? { ...was } : {};
    for (const [f, v] of changes)
      if (b.only.includes(f)) {
        if (v === null) delete o[f];
        else o[f] = v;
      }
    return JSON.stringify(o);
  },
});

/** Each entry of an object. */
export const entries = (b: Base): Source => ({
  ...b,
  read: (raw) => {
    const o = parsed(raw);
    return isObject(o) ? new Map(Object.entries(o).filter(([, v]) => v !== null)) : null;
  },
  write: (raw, changes) => {
    const was = parsed(raw);
    const m = new Map(isObject(was) ? Object.entries(was) : []);
    for (const [k, v] of changes) {
      if (v === null) m.delete(k);
      else m.set(k, v);
    }
    return JSON.stringify(Object.fromEntries(m));
  },
});

/**
 * Each item of a list, and the order they are in. `idOf` gives undefined for something that isn't an item.
 * `empties`: this list's key is removed when its last item goes, so a missing key is an empty list.
 */
export const list = (b: Base & { idOf: (x: unknown) => string | undefined; empties?: boolean }): Source => {
  const items = (raw: string | null): Map<string, unknown> | null => {
    if (raw === null && b.empties) return new Map();
    const xs = parsed(raw);
    if (!Array.isArray(xs)) return null;
    const m = new Map<string, unknown>();
    for (const x of xs) {
      const id = b.idOf(x);
      if (id && !m.has(id)) m.set(id, x);
    }
    return m;
  };
  return {
    ...b,
    read: (raw) => {
      const m = items(raw);
      return m?.size ? new Map([...m, [ORDER, [...m.keys()]]]) : m;
    },
    write: (raw, changes) => {
      const m = items(raw) ?? new Map<string, unknown>();
      for (const [id, v] of changes) {
        if (id === ORDER) continue;
        if (v === null) m.delete(id);
        else if (b.idOf(v) === id) m.set(id, v);
      }
      const order = changes.get(ORDER);
      const first = Array.isArray(order) ? order.filter((id): id is string => m.has(id as string)) : [];
      const all = [...new Set([...first, ...m.keys()])];
      if (!all.length && b.empties) return null;
      return JSON.stringify(all.map((id) => m.get(id)));
    },
  };
};

export const text = (x: unknown): string | undefined => (typeof x === 'string' && x ? x : undefined);
/** A list of plain strings. */
export const names = (b: Base & { empties?: boolean }): Source => list({ ...b, idOf: text });
