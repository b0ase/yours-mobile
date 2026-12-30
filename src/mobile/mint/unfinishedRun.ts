import { oneJobAtATime } from '../account/payOnce';
import type { NumberedRunInput } from './numberedRun';

/**
 * Numbered runs that aren't finished, kept on this device for the account that began them, so they can be carried on
 * after a reload. Written before each part is sent and after it is answered (numberedRun.ts `save`), so a page that
 * closes at any moment leaves the truth: `sending` is what may have gone out. Carrying on needs only the small copy
 * picture: the full file is on chain already, in the master.
 */
export type UnfinishedRun = {
  id: string;
  /** The account that began it (accountWatch.ts pageAccount): nobody else may carry it on. */
  account: string;
  /** '' until the master is known to be on chain. */
  masterId: string;
  /** The first copy number still to mint. */
  from: number;
  editions: number;
  title: string;
  app: string;
  kind?: string;
  copyCover: { base64Content: string; contentType: string };
  /** The part whose answer hasn't come: it may be on chain. */
  sending?: 'master' | [number, number];
  /** That attempt's own name: an answer about an earlier one never settles it. */
  attempt?: string;
  /** Why it stopped, when it did. */
  note?: string;
};
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const accountName = (account: string | undefined) => account ?? 'default';
const keyOf = (account: string) => `bwx.numberedRuns.${account}`;

const isRun = (r: UnfinishedRun | null, account: string): r is UnfinishedRun =>
  !!r &&
  typeof r.id === 'string' &&
  r.account === account &&
  (/^[0-9a-f]{64}_\d+$/.test(r.masterId) || (r.masterId === '' && r.sending === 'master')) &&
  Number.isInteger(r.from) &&
  Number.isInteger(r.editions) &&
  r.from >= 1 &&
  r.from <= r.editions &&
  typeof r.title === 'string' &&
  typeof r.copyCover?.base64Content === 'string' &&
  typeof r.copyCover.contentType === 'string';

export const loadRuns = (account: string, store: Store | undefined = globalThis.localStorage): UnfinishedRun[] => {
  try {
    const all = JSON.parse(store?.getItem(keyOf(account)) ?? '[]') as unknown;
    return Array.isArray(all) ? (all as UnfinishedRun[]).filter((r) => isRun(r, account)) : [];
  } catch {
    return [];
  }
};
/** The run somebody is about to pay for again: the same title and number of copies, begun and not finished. */
export const sameUnfinished = (runs: readonly UnfinishedRun[], title: string, editions: number) =>
  runs.find((r) => r.editions === editions && r.title.trim().toLowerCase() === title.trim().toLowerCase());
const write = (account: string, runs: UnfinishedRun[], store: Store | undefined): boolean => {
  try {
    if (!store) return false;
    if (runs.length) store.setItem(keyOf(account), JSON.stringify(runs));
    else store.removeItem(keyOf(account));
    return true;
  } catch {
    return false;
  }
};
/** Under its own account, always. False when it couldn't be kept: then nothing may be sent. */
export const saveRun = (run: UnfinishedRun, store: Store | undefined = globalThis.localStorage): boolean => {
  const all = loadRuns(run.account, store);
  const next = all.some((r) => r.id === run.id) ? all.map((r) => (r.id === run.id ? run : r)) : [...all, run];
  return write(run.account, next, store);
};
export const clearRun = (
  run: Pick<UnfinishedRun, 'id' | 'account'>,
  store: Store | undefined = globalThis.localStorage,
) =>
  write(
    run.account,
    loadRuns(run.account, store).filter((r) => r.id !== run.id),
    store,
  );

/** The person looked in History: the part that wasn't answered for went out, or it didn't. Null when nothing is left. */
export const settled = (
  run: UnfinishedRun,
  went: { out: false } | { out: true; txid?: string },
): UnfinishedRun | null => {
  const { sending, note: _note, attempt: _attempt, ...rest } = run;
  if (!sending) return rest;
  if (sending === 'master') return went.out && went.txid ? { ...rest, masterId: `${went.txid}_0`, from: 1 } : null;
  if (!went.out) return { ...rest, from: sending[0] };
  return sending[1] >= run.editions ? null : { ...rest, from: sending[1] + 1 };
};

/** What mintNumberedRun needs to carry it on. */
export const resumeInput = (r: UnfinishedRun): NumberedRunInput => ({
  base64Content: '',
  contentType: r.copyCover.contentType,
  title: r.title,
  description: '',
  map: { app: r.app, ...(r.kind && { kind: r.kind }) },
  copyCover: r.copyCover,
  editions: r.editions,
  feeSats: 0,
  resume: { masterId: r.masterId, from: r.from },
});

/** One tab at a time works on a run. */
export const runLock = (run: Pick<UnfinishedRun, 'id' | 'account'>) => `numbered.${run.account}.${run.id}`;

/**
 * Begin a new run, unless the same one (account, title, number of copies) is part-way or being begun. One lock for the
 * look and the first save, so two tabs that start it in the same instant can't both find nothing and both pay; it is held
 * until the run ends, since `begin` makes that save itself, just before it sends anything.
 */
export const beginRun = <T>(
  run: UnfinishedRun,
  begin: () => Promise<T>,
  store: Store | undefined = globalThis.localStorage,
  locks?: Parameters<typeof oneJobAtATime>[2],
): Promise<T> =>
  oneJobAtATime(
    `numbered.new.${run.account}.${run.editions}.${run.title.trim().toLowerCase()}`,
    async () => {
      const again = sameUnfinished(loadRuns(run.account, store), run.title, run.editions);
      if (again)
        throw new Error(
          `“${again.title}” is already part-way. Finish it at the top of this page, or use another title for a new run.`,
        );
      return oneJobAtATime(runLock(run), begin, locks);
    },
    locks,
  );

/** Keeps a run's place; a finished one goes. */
export const keepPlace =
  (run: UnfinishedRun) =>
  (place: Pick<UnfinishedRun, 'masterId' | 'from' | 'sending'>): boolean => {
    const { sending: _s, note: _n, attempt: _a, ...rest } = run;
    return place.from > run.editions
      ? clearRun(run)
      : saveRun({ ...rest, ...place, ...(place.sending && { attempt: crypto.randomUUID() }) });
  };
