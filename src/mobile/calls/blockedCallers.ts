/**
 * The identity keys this account doesn't take calls from, as bit-sign last said (calls/store.ts). In memory only: null
 * until it has been asked, and again after the wallet locks or changes account.
 */
let keys: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

export const setBlockedCallers = (next: readonly string[] | null) => {
  keys = next && new Set(next.map((k) => k.toLowerCase()));
  listeners.forEach((f) => f());
};
export const blockedCallers = () => keys;
export const isBlockedCaller = (key: string | null | undefined) => !!key && !!keys?.has(key.toLowerCase());
export const onBlockedCallers = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
