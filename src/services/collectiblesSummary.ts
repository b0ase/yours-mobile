/**
 * `window.CWI.getCollectiblesSummary()` (Scam City / scammerscartel.com, 5 Dec 2026): a connected game or app shows the
 * person's own NFTs, and nothing else about their wallet.
 *
 *   await window.CWI.getCollectiblesSummary()
 *     → { items: [{ origin, name, image, collection: { origin, name } | null }], more }
 *
 * The sibling of getBalanceSummary (services/balanceSummary.ts), on the same flow (services/siteRead.ts): the first call
 * per site shows one line, "See your collectibles (read-only)", on the wallet's connect sheet. It starts unticked and a
 * site that never makes this call never gets it. Ticking it and allowing is remembered for that site and account only,
 * and Disconnect or Forget site removes it. A blocked site is refused before any sheet; Not now stands for the session.
 *
 * What a site gets, per item: the inscription's ORIGIN (its first outpoint, the id that never changes), its name when the
 * wallet already knows one, an ordfs.network picture URL built from the origin, and its collection's origin. Never the
 * current outpoint, an address, a transfer's txid, a value, a script, a tag, a label or any history. At most 200 items,
 * in the order the NFT library's Newest sort shows them; `more` says there are others.
 *
 * Left out: NFTs that arrived unasked and were not kept (the airdrops Quarantine, and items taken in from the legacy ord
 * address until kept: services/legacyOrd.ts legacyOrdVisible), anything locked in an OrdLock listing, mints that never
 * reached the chain or are still going out, OpNS names, token inscriptions and wallet tags, and any item whose origin
 * the wallet cannot tell (its outpoint is never offered in its place). Only the ordinals basket is read: no other
 * reserved basket is ever listed for a site. Until the UI has mirrored the Quarantine for the account, the answer is
 * empty (fail closed, as the balance's tokens are). Pure over sources: unit-tested in collectiblesSummary.test.ts.
 */
import { ORDLOCK_V2_TAG } from '@1sat/types';
import { COLLECTIBLES_READ_BASKET } from './reservedBaskets';
import { SiteReadMemory, runSiteRead, type SiteReadDeps, type SiteReadResult } from './siteRead';
import { legacyOrdVisible } from './legacyOrd';
import { getOutputName, getTagValue } from '../utils/format';
import { isMediaOutput } from '../mobile/media/media';
import { isOpnsType } from '../mobile/names/opnsName';
import { txidOf } from '../mobile/media/unbroadcast';

export * from './collectiblesRead';
export { COLLECTIBLES_READ_BASKET };

/** Most items one answer carries. */
export const COLLECTIBLES_MAX = 200;
/** The answer is reused for this long per account and site, so a page that polls does not re-list the wallet. */
export const COLLECTIBLES_CACHE_MS = 30_000;
/** Where a site loads an item's picture: the public ORDFS gateway, by origin. */
export const COLLECTIBLE_IMAGE_BASE = 'https://ordfs.network/';
/** How many wallet rows one listing page asks for, and the most rows one answer looks through. */
export const COLLECTIBLES_PAGE = 100;
export const COLLECTIBLES_SCAN_MAX = 5_000;
/** Longest name passed on. */
export const COLLECTIBLE_NAME_MAX = 120;

export interface Collectible {
  /** The inscription's origin, `<txid>_<vout>` (its first outpoint). */
  origin: string;
  name: string | null;
  /** `https://ordfs.network/<origin>`. */
  image: string;
  collection: { origin: string; name: string | null } | null;
}
export interface CollectiblesSummary {
  items: Collectible[];
  more: boolean;
}

const ORIGIN_RE = /^[0-9a-f]{64}_\d{1,10}$/;
/** `txid.vout` / `txid_vout` → `txid_vout` lower case, or null when it is not an outpoint. */
export const asOrigin = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const o = v.trim().toLowerCase().replace('.', '_');
  return ORIGIN_RE.test(o) ? o : null;
};

const asName = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? s.slice(0, COLLECTIBLE_NAME_MAX) : null;
};

/**
 * What the UI mirrors for the background (airdrops/inbox.ts NFT_HOLD_MIRROR_PREFIX): the NFTs that are not the
 * person's to show yet. `quarantined`: ids (arrival outpoint and current outpoint) of airdropped NFTs not kept;
 * `legacy`: outpoints taken in from the legacy ord address; `kept` / `keptOrigins`: what was kept since.
 */
export type NftHold = {
  quarantined: Set<string>;
  legacy: Set<string>;
  keptOrigins: Set<string>;
  kept: { txid: string; outpoint?: string }[];
};

/** One row of the ordinals basket, as listOrdinals returns it (only these fields are read). */
export type OrdinalRow = { outpoint: string; tags?: string[]; customInstructions?: string };
/** Facts the indexer knows of an outpoint (media/resolveMeta.ts), for rows the wallet never tagged. */
export type OrdinalMeta = { origin?: string; type?: string; name?: string };

/**
 * Pure: one wallet row → what a site may see of it, or null when it is left out (see the header for why). `hold` is the
 * mirrored Quarantine, `states` the wallet's own not-on-chain transactions, `meta` the indexer facts for this row.
 */
export const collectibleFrom = (
  row: OrdinalRow,
  hold: NftHold,
  states: { offChain: Set<string>; pending: Set<string> },
  meta?: OrdinalMeta,
): Collectible | null => {
  if (!row || typeof row.outpoint !== 'string') return null;
  const tags = Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === 'string') : [];
  // Token inscriptions and wallet tags are not collectibles (the library leaves them out too).
  if (!isMediaOutput({ ...row, tags } as never)) return null;
  const type = getTagValue(tags, 'type') || meta?.type;
  if (isOpnsType(type)) return null;
  // Locked in a listing (OrdLock v2, or a withdrawn v1 lock).
  if (tags.includes(ORDLOCK_V2_TAG) || tags.includes('ordlock')) return null;
  const txid = txidOf(row.outpoint).toLowerCase();
  if (states.offChain.has(txid) || states.pending.has(txid)) return null;
  // The origin or nothing: the current outpoint is never offered in its place.
  const origin = asOrigin(getTagValue(tags, 'origin') || meta?.origin);
  if (!origin) return null;
  const here = asOrigin(row.outpoint);
  if (!here) return null;
  if (hold.quarantined.has(here) || hold.quarantined.has(origin)) return null;
  if (!legacyOrdVisible(here, hold.legacy, hold.kept, hold.keptOrigins, origin)) return null;
  const collectionId = asOrigin(getTagValue(tags, 'collection') || getTagValue(tags, 'collectionId'));
  return {
    origin,
    name: asName(getOutputName({ ...row, tags }, '')) ?? asName(meta?.name),
    image: `${COLLECTIBLE_IMAGE_BASE}${origin}`,
    collection: collectionId ? { origin: collectionId, name: null } : null,
  };
};

export type CollectiblesSources = {
  /** The mirrored Quarantine for the active account, or null when it was never written (unknown: fail closed). */
  hold: () => Promise<NftHold | null>;
  /** The wallet's own transactions not on chain (media/unbroadcast.ts walletTxStates). */
  txStates: () => Promise<{ offChain: Set<string>; pending: Set<string> }>;
  /** One page of the ordinals basket (listOrdinals), newest first as the NFT library reads it. */
  page: (offset: number, limit: number) => Promise<OrdinalRow[]>;
  /** Indexer facts for untagged rows, by outpoint (`txid_vout`). */
  meta: (outpoints: string[]) => Promise<Map<string, OrdinalMeta>>;
};

/** The read behind the call: pages the ordinals basket until 200 items are found or the rows run out. */
export const readCollectiblesSummary = async (src: CollectiblesSources): Promise<CollectiblesSummary> => {
  const hold = await src.hold();
  if (!hold) return { items: [], more: false };
  const states = await src.txStates().catch(() => ({ offChain: new Set<string>(), pending: new Set<string>() }));
  const items: Collectible[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset < COLLECTIBLES_SCAN_MAX) {
    const rows = await src.page(offset, COLLECTIBLES_PAGE);
    const untagged = rows
      .filter((r) => r && typeof r.outpoint === 'string' && !getTagValue(r.tags, 'origin'))
      .map((r) => r.outpoint.replace('.', '_'));
    const meta = untagged.length ? await src.meta(untagged).catch(() => new Map<string, OrdinalMeta>()) : new Map();
    for (const row of rows) {
      const c = collectibleFrom(row, hold, states, meta.get(String(row?.outpoint ?? '').replace('.', '_')));
      if (!c || seen.has(c.origin)) continue;
      if (items.length === COLLECTIBLES_MAX) return { items, more: true };
      seen.add(c.origin);
      items.push(c);
    }
    if (rows.length < COLLECTIBLES_PAGE) return { items, more: false };
    offset += rows.length;
  }
  // Stopped looking with rows left unread: say there may be more.
  return { items, more: true };
};

/**
 * Rebuilds the answer from its known fields only, so nothing else a reader returns can ride out to a site: each origin
 * is checked again, the picture URL is rebuilt from it, and the list is capped.
 */
export const publicCollectibles = (s: CollectiblesSummary): CollectiblesSummary => {
  const items: Collectible[] = [];
  for (const i of Array.isArray(s?.items) ? s.items : []) {
    const origin = asOrigin(i?.origin);
    if (!origin) continue;
    const c = asOrigin(i.collection?.origin);
    items.push({
      origin,
      name: asName(i.name),
      image: `${COLLECTIBLE_IMAGE_BASE}${origin}`,
      collection: c ? { origin: c, name: asName(i.collection?.name) } : null,
    });
  }
  return { items: items.slice(0, COLLECTIBLES_MAX), more: s?.more === true || items.length > COLLECTIBLES_MAX };
};

export type CollectiblesSummaryDeps = SiteReadDeps<CollectiblesSummary>;
export class CollectiblesSummaryMemory extends SiteReadMemory<CollectiblesSummary> {
  constructor() {
    super(COLLECTIBLES_CACHE_MS);
  }
}
export type CollectiblesSummaryResult = SiteReadResult<CollectiblesSummary>;

/** The shared read-only flow (services/siteRead.ts) with the collectibles' own answer shape. */
export const runCollectiblesSummary = (
  origin: string | undefined,
  deps: CollectiblesSummaryDeps,
  walletName = 'your wallet',
  memory: CollectiblesSummaryMemory = new CollectiblesSummaryMemory(),
): Promise<CollectiblesSummaryResult> => runSiteRead(origin, deps, walletName, memory, publicCollectibles);
