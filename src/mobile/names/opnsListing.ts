import type { Fetch } from './names';

/**
 * Which 1Sat market "op-ns" listings are real OpNS names (queue item 31, 13 Dec 2026).
 *
 * Most op-ns listings on the 1Sat order book are not registered names: someone lists look-alike coins whose
 * inscription reads a name ("atlante") but whose origin is not the name's registered origin (1sat name index,
 * opns/origin/<name>). Sampled 13 Dec 2026: 92 of the newest 2,000 listings were registered names. A listing counts
 * only when its coin's origin IS the name's registered origin. This file holds that rule once: the buy check
 * (opnsBuy.ts assertListedName), the name lookup (names.ts checkOpnsAvailability) and the listing feeds
 * (opnsSell.ts: Exchange › Names, Name Store, Stock) all use isRegisteredListing.
 *
 * The listings feed is reached by name, never by paging: market/listings ignores `offset` (a page past the first
 * 1,000 rows is unreachable that way), and its `q=` is a PREFIX search ("cont" also returns contains, container…),
 * so a lookup for one name keeps only rows whose name is exactly that name.
 */

export const OPNS_CONTENT_TYPE = 'application/op-ns';
export const OPNS_MARKET_URL = `https://api.1sat.app/1sat/market/listings?status=active&type=${OPNS_CONTENT_TYPE}`;
/** POST a JSON array of outpoints; answers { "<txid>.<vout>": true } for each that is a registered name's origin. */
export const OPNS_ORIGINS_URL = 'https://api.1sat.app/1sat/opns/origins';

export type OpnsListing = { name: string; outpoint: string; origin: string; priceSats: number; seller: string };

/** One market/listings row as api.1sat.app returns it (all fields optional: a third-party server). */
export type ListingRow = {
  outpoint?: string;
  score?: number;
  data?: { ordlock?: { name?: string; origin?: string; price?: number; seller?: string; content_type?: string } };
};

const dot = (o: string) => o.replace('_', '.').toLowerCase();
export const sameOutpoint = (a: string | undefined, b: string | undefined) => !!a && !!b && dot(a) === dot(b);

/**
 * THE rule: a listed coin is the name only when it is an op-ns inscription and its origin is the name's registered
 * origin. No registered origin (unregistered name, or the index didn't answer) → not the name.
 */
export const isRegisteredListing = (
  coin: { origin?: string; contentType?: string },
  registeredOrigin: string | undefined,
): boolean =>
  (coin.contentType ?? '').split(';')[0].trim() === OPNS_CONTENT_TYPE && sameOutpoint(coin.origin, registeredOrigin);

/** Rows → listings (no dedupe yet): rows without a name, a price or the op-ns type are left out. */
export const rowsToListings = (rows: ListingRow[]): (OpnsListing & { contentType: string })[] => {
  const out: (OpnsListing & { contentType: string })[] = [];
  for (const r of rows) {
    const l = r?.data?.ordlock;
    const name = (l?.name ?? '').trim().toLowerCase();
    const price = Number(l?.price);
    // A row with no content type is read as op-ns only because the feed is already filtered by type.
    const contentType = l?.content_type ?? OPNS_CONTENT_TYPE;
    if (!r.outpoint || !name || !(price > 0) || contentType !== OPNS_CONTENT_TYPE) continue;
    out.push({
      name,
      outpoint: r.outpoint.replace('_', '.'),
      origin: (l?.origin ?? '').replace('_', '.'),
      priceSats: price,
      seller: l?.seller ?? '',
      contentType,
    });
  }
  return out;
};

const PAGE = 100;
const MAX_PAGES = 5;

/**
 * The cheapest live listing of THE registered name `name` (origin `registeredOrigin`), or undefined. Searches the
 * order book by name (q= prefix search, exact name kept), following the `from=<score>` cursor while pages are full.
 * Throws when the order book can't be read, so a caller can tell "not listed" from "couldn't check".
 */
export const findRegisteredListing = async (
  f: Fetch,
  name: string,
  registeredOrigin: string,
): Promise<OpnsListing | undefined> => {
  const want = name.trim().toLowerCase();
  const base = `${OPNS_MARKET_URL}&q=${encodeURIComponent(want)}&limit=${PAGE}`;
  const rows: ListingRow[] = [];
  let from: number | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await f(from === null ? base : `${base}&from=${from}`);
    if (!res.ok) throw new Error(`Listings unavailable (${res.status})`);
    const page = ((await res.json().catch(() => null)) ?? []) as ListingRow[];
    const fresh = (Array.isArray(page) ? page : []).filter((r) => from === null || (r.score ?? Infinity) < from);
    rows.push(...fresh);
    const last = fresh[fresh.length - 1]?.score;
    if (fresh.length < PAGE || typeof last !== 'number') break;
    from = last;
  }
  const hit = rowsToListings(rows)
    .filter((l) => l.name === want && isRegisteredListing(l, registeredOrigin))
    .sort((a, b) => a.priceSats - b.priceSats)[0];
  return (
    hit && { name: hit.name, outpoint: hit.outpoint, origin: hit.origin, priceSats: hit.priceSats, seller: hit.seller }
  );
};

const ORIGINS_CHUNK = 1000;

/**
 * Keep only listings whose coin is a registered name (bulk: one POST per 1,000 origins). A listing passes when the
 * index says its origin is a registered name's origin, through the same isRegisteredListing rule. The index
 * answers per origin, not per name, so a list row's name is the feed's; Buy re-checks the name itself
 * (assertListedName) before paying. Throws when the index can't be asked: nothing unchecked is shown.
 */
export const keepRegisteredListings = async <T extends OpnsListing & { contentType?: string }>(
  f: Fetch,
  listings: T[],
): Promise<T[]> => {
  const origins = [...new Set(listings.map((l) => dot(l.origin)).filter(Boolean))];
  const registered = new Set<string>();
  for (let i = 0; i < origins.length; i += ORIGINS_CHUNK) {
    const res = await f(OPNS_ORIGINS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(origins.slice(i, i + ORIGINS_CHUNK)),
    });
    if (!res.ok) throw new Error(`Couldn't check which names are registered (${res.status})`);
    const map = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(map)) if (v === true) registered.add(dot(k));
  }
  return listings.filter((l) =>
    isRegisteredListing(
      { origin: l.origin, contentType: l.contentType ?? OPNS_CONTENT_TYPE },
      registered.has(dot(l.origin)) ? l.origin : undefined,
    ),
  );
};
