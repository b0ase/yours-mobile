/**
 * One writer at a time for the accounts' stored keys: a password change, the key upgrade, adding an account. Shared by
 * every window of the wallet where the browser has locks. Otherwise one could write keys sealed for a password the
 * other has just replaced, and only the 12 words would open them.
 */
const LOCK = 'bwx-stored-keys';
let tail: Promise<unknown> = Promise.resolve();

export const withStoredKeys = <T>(run: () => Promise<T>): Promise<T> => {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  const task = () => (typeof locks?.request === 'function' ? (locks.request(LOCK, run) as Promise<T>) : run());
  const result = tail.then(task, task);
  tail = result.catch(() => undefined);
  return result;
};
