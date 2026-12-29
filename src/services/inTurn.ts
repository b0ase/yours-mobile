/**
 * One change to a stored record at a time: read, change, write, then the next. Two at once would both read the old
 * record, and the later write would drop what the earlier one added. Named after the record, so every page and worker
 * of the wallet waits for the others (Web Locks), and within one of them it holds even where there are no locks.
 */
const queues = new Map<string, Promise<unknown>>();

export function inTurn<T>(record: string, change: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  const alone = (): Promise<T> =>
    typeof locks?.request === 'function'
      ? (locks.request(`bwx-record:${record}`, change) as unknown as Promise<T>)
      : change();
  const run = (queues.get(record) ?? Promise.resolve()).then(alone);
  const settled = run.catch(() => undefined);
  queues.set(record, settled);
  void settled.then(() => queues.get(record) === settled && queues.delete(record));
  return run;
}
