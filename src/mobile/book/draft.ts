import { useState } from 'react';

/**
 * What the person is typing on a card. A field they haven't touched shows what the card says now, also when that
 * changes while the page is open. One they have touched keeps their words and remembers what it said when they began,
 * so saving can tell their change from somebody else's (cards.ts editCard).
 */
export type Draft = Record<string, { typed: string; was: string }>;
type Texts<K extends string> = Partial<Record<K, string>>;

export const typing = (d: Draft, k: string, live: string, typed: string): Draft => ({
  ...d,
  [k]: { typed, was: d[k]?.was ?? live },
});
export const shownIn = (d: Draft, k: string, live: string): string => d[k]?.typed ?? live;
/** Only the fields that were changed, and what each said before. Null: nothing to save. */
export const changedIn = <K extends string>(
  d: Draft,
  keys: readonly K[],
  clean: (v: string) => string = (v) => v.trim(),
): { change: Texts<K>; was: Texts<K> } | null => {
  const change: Texts<K> = {};
  const was: Texts<K> = {};
  for (const k of keys) {
    const x = d[k];
    if (!x || clean(x.typed) === clean(x.was)) continue;
    change[k] = clean(x.typed);
    was[k] = x.was;
  }
  return Object.keys(change).length ? { change, was } : null;
};

/** The typed fields of one card, with `live` what it says now. `save` is given only what changed. */
export const useDraft = <K extends string>(
  live: Record<K, string>,
  save: (change: Texts<K>, was: Texts<K>) => void,
) => {
  const [draft, setDraft] = useState<Draft>({});
  return {
    text: (k: K) => shownIn(draft, k, live[k]),
    type: (k: K, typed: string) => setDraft((d) => typing(d, k, live[k], typed)),
    /** Save these fields if they were changed, and follow the card again. */
    keep: (...keys: K[]) => {
      const now = changedIn(draft, keys);
      if (now) save(now.change, now.was);
      setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !(keys as string[]).includes(k))));
    },
  };
};
