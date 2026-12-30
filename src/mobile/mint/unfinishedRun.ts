import type { NumberedRunInput } from './numberedRun';

/**
 * A numbered run that stopped part-way, kept on this device for the account that began it, so it can be carried on after
 * a reload. Carrying on needs only the small copy picture: the full file is on chain already, in the master.
 */
export type UnfinishedRun = {
  masterId: string;
  /** The first copy number still to mint. */
  from: number;
  editions: number;
  title: string;
  app: string;
  kind?: string;
  copyCover: { base64Content: string; contentType: string };
};
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const keyOf = (account: string | undefined) => `bwx.numberedRun.${account ?? 'default'}`;

export const saveUnfinishedRun = (
  account: string | undefined,
  run: UnfinishedRun,
  store: Store | undefined = globalThis.localStorage,
) => {
  try {
    store?.setItem(keyOf(account), JSON.stringify(run));
  } catch {
    /* storage full or blocked: it can still be carried on from the open page */
  }
};
export const clearUnfinishedRun = (
  account: string | undefined,
  masterId: string,
  store: Store | undefined = globalThis.localStorage,
) => {
  if (loadUnfinishedRun(account, store)?.masterId !== masterId) return;
  try {
    store?.removeItem(keyOf(account));
  } catch {
    /* nothing to clear */
  }
};
export const loadUnfinishedRun = (
  account: string | undefined,
  store: Store | undefined = globalThis.localStorage,
): UnfinishedRun | null => {
  try {
    const r = JSON.parse(store?.getItem(keyOf(account)) ?? 'null') as UnfinishedRun | null;
    const ok =
      !!r &&
      /^[0-9a-f]{64}_\d+$/.test(r.masterId) &&
      Number.isInteger(r.from) &&
      Number.isInteger(r.editions) &&
      r.from >= 1 &&
      r.from <= r.editions &&
      typeof r.title === 'string' &&
      typeof r.copyCover?.base64Content === 'string' &&
      typeof r.copyCover.contentType === 'string';
    return ok ? r : null;
  } catch {
    return null;
  }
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
