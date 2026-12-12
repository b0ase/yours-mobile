/**
 * A site's BRC-100 `listOutputs({ basket: '1sat' })`: the BRC-147 way a game or app reads the NFTs a person holds
 * (Pixel Reef / foxplorer, 12 Dec 2026). The ordinals basket stays reserved (services/reservedBaskets.ts): the
 * permissions manager still refuses it for every outside originator, and no site can list, relinquish or spend from it.
 * Instead the background answers this one call itself, behind the same read-only grant as getCollectiblesSummary
 * (services/collectiblesSummary.ts): one line on the connect sheet, "See your collectibles (read-only)", unticked,
 * remembered per site and account, removed by Disconnect and Forget site, refused for a blocked site.
 *
 * What a site gets is rebuilt here, never the wallet's own rows:
 *
 *   { totalOutputs, outputs: [{ outpoint: '<txid>.<vout>', satoshis: 1, spendable: true,
 *       tags?: ['ordinal', 'origin:<txid_vout>', 'type:image/png', 'collection:<txid_vout>', 'content:<txid_vout>'],
 *       customInstructions?: '{"origin":"<txid_vout>","name":"…","content":"<txid_vout>"}' }] }
 *
 * `tags` only with includeTags, `customInstructions` only with includeCustomInstructions, in BRC-147's vocabulary and
 * schema only. Never a locking script, a BEEF, labels, the wallet's own tags or its stored custom instructions (they
 * carry key derivation and private notes). The rows are exactly the NFTs getCollectiblesSummary shows (collectibleFrom:
 * no Quarantine, no unkept legacy take-ins, no sale listings, no mints still going out, no OpNS names, no token
 * inscriptions, nothing whose origin the wallet can't tell), plus BRC-147's own rule that a tip holds 1 sat. Unlike
 * getCollectiblesSummary, each row's CURRENT outpoint is given: BRC-147 needs it, and a game uses it to tell tips apart.
 * Fails closed the same way: until the UI has mirrored the Quarantine, no outputs.
 *
 * Pure over sources: unit-tested in ordinalsBasketRead.test.ts.
 */
import {
  COLLECTIBLES_CACHE_MS,
  COLLECTIBLES_PAGE,
  COLLECTIBLES_SCAN_MAX,
  CollectiblesSummaryMemory,
  asOrigin,
  collectibleFrom,
  type CollectiblesSources,
  type NftHold,
  type OrdinalMeta,
  type OrdinalRow,
} from './collectiblesSummary';
import { SiteReadMemory, runSiteRead, type SiteReadDeps, type SiteReadResult } from './siteRead';
import { getTagValue } from '../utils/format';

/** The BRC-147 basket name. */
export const ORDINALS_BASKET = '1sat';

/**
 * Pure: is this a site's read of the ordinals basket? BRC-46 normalisation (trim, lower case), and plain ASCII only, as
 * isReservedBasket requires (a database that folds accents could read another name as this one).
 */
export const isOrdinalsBasketRead = (basket: unknown): boolean =>
  typeof basket === 'string' && /^[\x20-\x7e]*$/.test(basket) && basket.trim().toLowerCase() === ORDINALS_BASKET;

/** Most outputs one call returns (BRC-100's cap), and the default when the site gives no limit (BRC-100's default). */
export const ORDINALS_LIMIT_MAX = 10_000;
export const ORDINALS_LIMIT_DEFAULT = 10;

/** What a site may know of one held NFT. Outpoints in underscore form here; the wire `outpoint` is dot form. */
export interface PublicOrdinal {
  /** The current tip, `<txid>_<vout>`. */
  outpoint: string;
  /** The inscription's origin, `<txid>_<vout>`. */
  origin: string;
  name: string | null;
  /** The origin's media type, `type/subtype`, when the wallet knows it. */
  type: string | null;
  /** The collection's origin, when the wallet knows it. */
  collection: string | null;
  /** A shared media outpoint (BRC-147 `content`), when the wallet has one. */
  content: string | null;
}
export interface OrdinalsBasket {
  items: PublicOrdinal[];
  /** The scan stopped with rows left unread. */
  more: boolean;
}

/** A media type as BRC-147 writes it (`image/png`, parameters removed), or null. */
export const asMediaType = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,126}$/.test(t) ? t : null;
};

/** One ordinals-basket row as listOrdinals returns it (only these fields are read). */
export type OrdinalBasketRow = OrdinalRow & { satoshis?: number };

/** Pure: one wallet row → what a site may see of it, or null when it is left out. */
export const publicOrdinalFrom = (
  row: OrdinalBasketRow,
  hold: NftHold,
  states: { offChain: Set<string>; pending: Set<string> },
  meta?: OrdinalMeta,
): PublicOrdinal | null => {
  // BRC-147 eligibility: a tip holds exactly 1 sat.
  if (!row || (row.satoshis !== undefined && row.satoshis !== 1)) return null;
  const c = collectibleFrom(row, hold, states, meta);
  if (!c) return null;
  const outpoint = asOrigin(row.outpoint);
  if (!outpoint) return null;
  const tags = Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === 'string') : [];
  return {
    outpoint,
    origin: c.origin,
    name: c.name,
    type: asMediaType(getTagValue(tags, 'type') || meta?.type),
    collection: c.collection?.origin ?? null,
    content: asOrigin(getTagValue(tags, 'content')),
  };
};

/** The read behind the call: pages the whole ordinals basket (up to the scan cap), keeping what a site may see. */
export const readOrdinalsBasket = async (src: CollectiblesSources): Promise<OrdinalsBasket> => {
  const hold = await src.hold();
  if (!hold) return { items: [], more: false };
  const states = await src.txStates().catch(() => ({ offChain: new Set<string>(), pending: new Set<string>() }));
  const items: PublicOrdinal[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset < COLLECTIBLES_SCAN_MAX) {
    const rows = (await src.page(offset, COLLECTIBLES_PAGE)) as OrdinalBasketRow[];
    const untagged = rows
      .filter((r) => r && typeof r.outpoint === 'string' && !getTagValue(r.tags, 'origin'))
      .map((r) => r.outpoint.replace('.', '_'));
    const meta = untagged.length ? await src.meta(untagged).catch(() => new Map<string, OrdinalMeta>()) : new Map();
    for (const row of rows) {
      const p = publicOrdinalFrom(row, hold, states, meta.get(String(row?.outpoint ?? '').replace('.', '_')));
      if (!p || seen.has(p.outpoint)) continue;
      seen.add(p.outpoint);
      items.push(p);
    }
    if (rows.length < COLLECTIBLES_PAGE) return { items, more: false };
    offset += rows.length;
  }
  return { items, more: true };
};

const NAME_MAX = 120;
const asName = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? s.slice(0, NAME_MAX) : null;
};

/** Rebuilds the answer from its known fields only, each checked again, so nothing else a reader returns rides out. */
export const publicOrdinals = (s: OrdinalsBasket): OrdinalsBasket => {
  const items: PublicOrdinal[] = [];
  for (const i of Array.isArray(s?.items) ? s.items : []) {
    const outpoint = asOrigin(i?.outpoint);
    const origin = asOrigin(i?.origin);
    if (!outpoint || !origin) continue;
    items.push({
      outpoint,
      origin,
      name: asName(i.name),
      type: asMediaType(i.type),
      collection: asOrigin(i.collection),
      content: asOrigin(i.content),
    });
  }
  return { items, more: s?.more === true };
};

/**
 * BRC-147 tags for one NFT (outpoint values in underscore form). An NFT that has never moved IS its origin: BRC-147
 * writes the bare tag `origin` for it, and `origin:<outpoint>` only on a later tip.
 */
export const ordinalTags = (p: PublicOrdinal): string[] => [
  'ordinal',
  p.outpoint === p.origin ? 'origin' : `origin:${p.origin}`,
  ...(p.type ? [`type:${p.type}`] : []),
  ...(p.collection ? [`collection:${p.collection}`] : []),
  ...(p.content ? [`content:${p.content}`] : []),
];

/** BRC-147 custom instructions for one NFT: origin, and name and content when known. Nothing else. */
export const ordinalInstructions = (p: PublicOrdinal): string =>
  JSON.stringify({
    origin: p.origin,
    ...(p.name ? { name: p.name } : {}),
    ...(p.content ? { content: p.content } : {}),
  });

/** A query tag in BRC-46 form, with an outpoint value in underscore form (BRC-147: readers normalise). */
const normalTag = (t: string): string => {
  const s = t.trim().toLowerCase();
  const i = s.indexOf(':');
  if (i < 0) return s;
  const op = asOrigin(s.slice(i + 1));
  return op ? `${s.slice(0, i)}:${op}` : s;
};

const whole = (v: unknown, dflt: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : dflt;

export type OrdinalsListArgs = {
  tags?: unknown;
  tagQueryMode?: unknown;
  limit?: unknown;
  offset?: unknown;
  includeTags?: unknown;
  includeCustomInstructions?: unknown;
};
export type SiteWalletOutput = {
  outpoint: string;
  satoshis: number;
  spendable: true;
  tags?: string[];
  customInstructions?: string;
};

/**
 * Pure: the site's own query over what it may see → a BRC-100 listOutputs answer. Tag filters (any by default, or all)
 * match the public BRC-147 tags only; totalOutputs counts the NFTs that match, never the wallet's other rows; a
 * negative or missing offset reads from the start.
 */
export const toListOutputsResult = (
  s: OrdinalsBasket,
  args: OrdinalsListArgs | undefined,
): { totalOutputs: number; outputs: SiteWalletOutput[] } => {
  const want = Array.isArray(args?.tags)
    ? [...new Set(args.tags.filter((t): t is string => typeof t === 'string').map(normalTag))].filter(Boolean)
    : [];
  const all = args?.tagQueryMode === 'all';
  const matched = want.length
    ? s.items.filter((p) => {
        const have = new Set(ordinalTags(p));
        return all ? want.every((t) => have.has(t)) : want.some((t) => have.has(t));
      })
    : s.items;
  const offset = Math.max(0, whole(args?.offset, 0));
  const limit = Math.min(ORDINALS_LIMIT_MAX, Math.max(1, whole(args?.limit, ORDINALS_LIMIT_DEFAULT)));
  const withTags = args?.includeTags === true;
  const withInstructions = args?.includeCustomInstructions === true;
  return {
    totalOutputs: matched.length,
    outputs: matched.slice(offset, offset + limit).map((p) => ({
      outpoint: p.outpoint.replace('_', '.'),
      satoshis: 1,
      spendable: true as const,
      ...(withTags ? { tags: ordinalTags(p) } : {}),
      ...(withInstructions ? { customInstructions: ordinalInstructions(p) } : {}),
    })),
  };
};

export type OrdinalsBasketDeps = SiteReadDeps<OrdinalsBasket>;
/** Its own short cache (a different answer), sharing the collectibles' sheet so two calls at once ask once. */
export class OrdinalsBasketMemory extends SiteReadMemory<OrdinalsBasket> {
  constructor(collectibles?: CollectiblesSummaryMemory) {
    super(COLLECTIBLES_CACHE_MS, collectibles?.sheets);
  }
}

/** The shared read-only flow (services/siteRead.ts), then the site's own query over the answer. */
export const runOrdinalsBasketRead = async (
  origin: string | undefined,
  args: OrdinalsListArgs | undefined,
  deps: OrdinalsBasketDeps,
  walletName = 'your wallet',
  memory: OrdinalsBasketMemory = new OrdinalsBasketMemory(),
): Promise<SiteReadResult<{ totalOutputs: number; outputs: SiteWalletOutput[] }>> => {
  const r = await runSiteRead(origin, deps, walletName, memory, publicOrdinals);
  return r.success ? { success: true, data: toListOutputsResult(r.data, args) } : r;
};
