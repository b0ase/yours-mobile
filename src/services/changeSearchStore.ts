import { type ChangeSearch, type ChangeSearchStore, wanted } from './changeSearch';

/** Where the search after a restore is kept (services/changeSearch.ts): one for each identity, beside the scan's own. */
export const changeSearchKey = (identityKey: string): string => `bwx.changeSearch.v1.${identityKey.slice(0, 16)}`;

type Local = {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
};
const local = (): Local | undefined =>
  (globalThis as { chrome?: { storage?: { local?: Local } } }).chrome?.storage?.local;
/** What couldn't be written (storage full): kept here, or the count of tries would never move. */
const unwritten = new Map<string, ChangeSearch>();

export const changeSearchStore = (identityKey: string): ChangeSearchStore => {
  const key = changeSearchKey(identityKey);
  return {
    load: async () => unwritten.get(key) ?? ((await local()?.get(key))?.[key] as ChangeSearch | undefined) ?? null,
    save: async (s) => {
      unwritten.set(key, s);
      await local()
        ?.set({ [key]: s })
        .then(
          () => unwritten.delete(key),
          () => undefined,
        );
    },
  };
};

/**
 * An account is about to be stored from its words: its older change is to be looked for. Nothing else is touched here.
 * The scan saved on this device may hold the only way to some coins (paid by name, on no address the words make), so
 * the first run begins a new one from every coin it knew, and only that replaces it (seedChange.ts restartFor).
 */
export const wantChangeSearch = (identityKey: string, now = Date.now()): Promise<void> =>
  changeSearchStore(identityKey).save(wanted(now));
