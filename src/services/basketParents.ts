/**
 * Coins filed under a basket this device was never sent (owner's account, 6 Dec 2026: "Retry moving this account to
 * this device" failed every time, on the phone and on the web, with "WERR_INTERNAL: An integer is required.").
 *
 * The toolbox files a backup's coin under its basket through this device's sync map for that backup
 * (EntityOutput.mergeNew / mergeExisting: `mappedBasketId`, which in @bopen-io/wallet-toolbox-client 2.14.5 throws on
 * a basket the map doesn't hold: "A missing foreign basket is an incoherent sync chunk"). The map only learns a basket
 * from a page that carried it, and a pull asks only for rows changed at or after its cursor. A basket another copy of
 * the wallet made, and pushed to the backup later with its own older time, is never sent; when a coin in it changes
 * (spent, admitted, moved), the coin comes alone and `verifyId(undefined)` refuses the whole page. Every later pull,
 * and the move to this device (setActive copies the backup in with the same pull), stops at that page.
 * It is the basket form of the 6 Nov transaction gap (inboundSync.ts, "rows filed under a transaction this device was
 * never sent"; pushParents.ts for pushes).
 *
 * The fix, before the toolbox merges a page:
 *  - each page a backup client reads carries (out of band: a symbol, never sent on) a way to read that backup's
 *    baskets for the account (`offerBasketParents`, installed on StorageClient);
 *  - the device's merge (inboundSync's guard) asks for them only when a coin on the page names a basket neither the
 *    page nor the map holds, finds or adds each by name exactly as the toolbox's own basket merge does
 *    (EntityOutputBasket.mergeFind / mergeNew), and records it in the sync map (`fileMissingBaskets`). The page then
 *    merges as it is: nothing is added to it, so its paging is unchanged;
 *  - a basket that still can't be found goes the way of an unfiled transaction (the pass is pulled again from further
 *    back), never through the toolbox to fail as "An integer is required.";
 *  - a merge that fails anyway names the row it failed on (`pageProblems`), so the next one isn't a mystery.
 */
import { EntitySyncState } from '@bsv/wallet-toolbox-client';
import { TAIL_ENTITIES } from './pullTail';

export type BasketRow = {
  basketId?: number;
  userId?: number;
  name?: string;
  numberOfDesiredUTXOs?: number;
  minimumDesiredUTXOValue?: number;
  isDeleted?: boolean;
  created_at?: Date | string;
  updated_at?: Date | string;
};
type OutputLike = { outputId?: unknown; basketId?: unknown; transactionId?: unknown; vout?: unknown };
type Page = Record<string | symbol, unknown> & {
  outputs?: OutputLike[];
  outputBaskets?: BasketRow[];
  transactions?: { transactionId?: unknown }[];
};
type IdMap = Record<string, number>;
type Maps = Record<string, { idMap?: IdMap } | undefined>;

/** A page's way to read its backup's baskets for the account: a symbol, so it is never serialised onward. */
export const BASKET_SOURCE = Symbol.for('bwx.sync.basketSource');
type BasketSource = () => Promise<BasketRow[]>;

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

const parseMaps = (raw: unknown): Maps | undefined => {
  if (!raw) return undefined;
  if (typeof raw === 'object') return raw as Maps;
  try {
    const m = JSON.parse(String(raw)) as unknown;
    return m && typeof m === 'object' ? (m as Maps) : undefined;
  } catch {
    return undefined;
  }
};

/** Hand `page` a way to read its backup's baskets (only called when a merge needs it). */
export function attachBasketSource<T>(page: T, source: BasketSource): T {
  if (page && typeof page === 'object')
    try {
      Object.defineProperty(page, BASKET_SOURCE, { value: source, enumerable: false, configurable: true });
    } catch {
      // a frozen page: merged without it, as before
    }
  return page;
}

/**
 * Each page a backup client (StorageClient) reads carries a way to read that backup's baskets for the account: one
 * findOutputBasketsAuth call, made only if the merge needs it. Idempotent; returns the undo.
 */
const OFFERED = Symbol.for('bwx.sync.basketSource.installed');
export function offerBasketParents(cls: { prototype: object }): () => void {
  const proto = cls.prototype as Record<string | symbol, unknown>;
  const original = proto.getSyncChunk as ((args: { identityKey?: string }) => Promise<unknown>) | undefined;
  if (typeof original !== 'function' || proto[OFFERED]) return () => undefined;
  const wrapped = async function (this: Record<string, unknown>, args: { identityKey?: string }) {
    const page = await original.call(this, args);
    const find = this.findOutputBasketsAuth as
      | ((auth: { identityKey: string }, a: { partial: Record<string, unknown> }) => Promise<BasketRow[]>)
      | undefined;
    const identityKey = args?.identityKey;
    if (!identityKey || typeof find !== 'function') return page;
    // The server fills the account's user id from the authenticated identity (StorageServer validateParam0).
    return attachBasketSource(page, () => find.call(this, { identityKey }, { partial: {} }));
  };
  proto.getSyncChunk = wrapped;
  proto[OFFERED] = true;
  return () => {
    if (proto.getSyncChunk === wrapped) proto.getSyncChunk = original;
    delete proto[OFFERED];
  };
}

/** The reader's basket ids this page files coins under that neither the page nor the sync map holds. */
export function unmappedBaskets(chunk: Page | undefined, syncMap: unknown): number[] {
  const outputs = chunk?.outputs ?? [];
  if (!outputs.length) return [];
  const idMap = parseMaps(syncMap)?.outputBasket?.idMap ?? {};
  const onPage = new Set((chunk?.outputBaskets ?? []).map((b) => b?.basketId));
  const out = new Set<number>();
  for (const o of outputs) {
    const id = o?.basketId;
    if (id == null || onPage.has(id as number)) continue;
    if (typeof id !== 'number' || typeof idMap[String(id)] !== 'number') out.add(id as number);
  }
  return [...out];
}

/** The device store's reads and writes this needs (StorageIdb). */
export type BasketStore = {
  findUsers(a: { partial: { identityKey: string } }): Promise<{ userId: number }[]>;
  findOutputBaskets(a: { partial: Record<string, unknown> }): Promise<BasketRow[]>;
  insertOutputBasket(b: Record<string, unknown>): Promise<number>;
};
type SyncStateRow = { syncStateId?: number; syncMap?: unknown };

const asDate = (v: unknown, fallback: Date): Date => {
  const d = v instanceof Date ? v : v == null ? undefined : new Date(String(v));
  return d && Number.isFinite(d.getTime()) ? d : fallback;
};

/**
 * File the baskets this page's coins name and this device's sync map lacks (see the file comment). `row` is the sync
 * state the toolbox will merge the page under (it reloads it, so what is recorded here is what it reads). Returns how
 * many were filed and the ids still missing (no source, the backup doesn't list them, or it couldn't be asked).
 */
export async function fileMissingBaskets(
  store: BasketStore,
  args: { identityKey?: string } | undefined,
  chunk: Page | undefined,
  row: SyncStateRow | undefined,
  log?: (...a: unknown[]) => void,
  /** The sync map as the caller already parsed it (the guard parses it once a page); else `row.syncMap`. */
  parsed?: () => unknown,
): Promise<{ filed: number; missing: number[] }> {
  if (!chunk?.outputs?.length) return { filed: 0, missing: [] };
  const ids = unmappedBaskets(chunk, parsed ? parsed() : row?.syncMap);
  if (!ids.length || !row || typeof row.syncStateId !== 'number' || !args?.identityKey)
    return { filed: 0, missing: [] };
  const source = chunk?.[BASKET_SOURCE] as BasketSource | undefined;
  if (typeof source !== 'function') return { filed: 0, missing: ids };
  let theirs: BasketRow[];
  try {
    theirs = await source();
  } catch (e) {
    log?.('[inbound-sync] could not read the backup’s baskets:', e);
    return { filed: 0, missing: ids };
  }
  const userId = (await store.findUsers({ partial: { identityKey: args.identityKey } }))[0]?.userId;
  if (typeof userId !== 'number') return { filed: 0, missing: ids };
  const mapped: [number, number][] = [];
  const missing: number[] = [];
  for (const id of ids) {
    const b = isId(id) ? theirs.find((x) => x?.basketId === id) : undefined;
    if (!b) {
      missing.push(id);
      continue;
    }
    // As the toolbox's basket merge files it: by name for this user (EntityOutputBasket.mergeFind), else a new row with
    // the backup's settings (mergeNew).
    const name = b.name || 'default';
    let local = (await store.findOutputBaskets({ partial: { userId, name } }))[0]?.basketId;
    if (typeof local !== 'number') {
      const now = new Date();
      local = await store.insertOutputBasket({
        basketId: 0,
        userId,
        name,
        numberOfDesiredUTXOs: b.numberOfDesiredUTXOs ?? 0,
        minimumDesiredUTXOValue: b.minimumDesiredUTXOValue ?? 0,
        isDeleted: b.isDeleted === true,
        created_at: asDate(b.created_at, now),
        updated_at: asDate(b.updated_at, now),
      });
    }
    if (isId(local)) mapped.push([id, local]);
    else missing.push(id);
  }
  if (mapped.length) {
    const ss = new EntitySyncState(row as never);
    const m = (ss.syncMap as unknown as Maps).outputBasket as { idMap: IdMap };
    for (const [theirId, ourId] of mapped) m.idMap[String(theirId)] = ourId;
    await ss.updateStorage(store as never, false);
    log?.(
      `[inbound-sync] backup page names ${mapped.length} basket(s) an earlier pull never sent: filed by name (backup basket ${mapped.map(([a]) => a).join(', ')})`,
    );
  }
  return { filed: mapped.length, missing };
}

/**
 * What on a page the toolbox's merge can't file: a row with no usable id, a coin under a basket or payment neither the
 * page nor the map holds. Ids only. Undefined when nothing is found.
 */
export function pageProblems(chunk: Page | undefined, syncMap: unknown, max = 3): string | undefined {
  if (!chunk || typeof chunk !== 'object') return undefined;
  const maps = parseMaps(syncMap);
  const found: string[] = [];
  for (const e of TAIL_ENTITIES) {
    if (!e.id) continue;
    for (const r of (chunk[e.key] as Record<string, unknown>[] | undefined) ?? []) {
      const v = r?.[e.id];
      if (!isId(v)) found.push(`${e.name} with ${e.id} ${v === undefined ? 'missing' : JSON.stringify(v)}`);
    }
  }
  const txOnPage = new Set((chunk.transactions ?? []).map((t) => t?.transactionId));
  const txMap = maps?.transaction?.idMap ?? {};
  for (const o of chunk.outputs ?? []) {
    const at = `output ${String(o?.outputId)}`;
    if (typeof o?.vout !== 'number' || !Number.isInteger(o.vout)) found.push(`${at} with no output index`);
    const t = o?.transactionId;
    if (!txOnPage.has(t) && typeof txMap[String(t)] !== 'number')
      found.push(`${at} under payment ${String(t)}, which this device was never sent`);
  }
  for (const b of unmappedBaskets(chunk, syncMap)) {
    const o = (chunk.outputs ?? []).find((x) => x?.basketId === b);
    found.push(`output ${String(o?.outputId)} under basket ${String(b)}, which this device was never sent`);
  }
  if (!found.length) return undefined;
  return found.length > max ? `${found.slice(0, max).join('; ')} and ${found.length - max} more` : found.join('; ');
}

/** The merge's error, its message naming what on the page it couldn't file (when that can be seen). Never throws. */
export function explainMergeError<E>(e: E, chunk: Page | undefined, syncMap: unknown): E {
  try {
    const p = pageProblems(chunk, syncMap);
    if (!p || !e || typeof e !== 'object') return e;
    const err = e as { message?: unknown };
    const message = typeof err.message === 'string' ? err.message : '';
    if (message.includes('(backup page:')) return e;
    err.message = `${message} (backup page: ${p})`;
  } catch {
    // diagnostics never change behaviour
  }
  return e;
}
