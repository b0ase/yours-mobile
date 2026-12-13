import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkOpnsAvailability, type Fetch } from './names';
import {
  findRegisteredListing,
  isRegisteredListing,
  keepRegisteredListings,
  OPNS_CONTENT_TYPE,
  OPNS_ORIGINS_URL,
  type ListingRow,
} from './opnsListing';
import { fetchAllOpnsListings, fetchOpnsListings } from './opnsSell';
import { resultFor } from './store/inventory';

/**
 * Queue item 31: the Name Store showed a listed name ("haven", 0.6 BSV) as just "taken", and look-alike op-ns coins
 * (e.g. "atlante": listed, never registered) must never show as a name for sale. Fixtures are unedited api.1sat.app
 * answers captured 13 Dec 2026 (testdata/opnsListings.json):
 *  haven       registered, listed (its coin's origin is the registered origin)
 *  atlante     listed, NOT registered (opns/origin answers 404): a look-alike coin
 *  cont        registered, not listed; q=cont (a prefix search) returns 8 other names' look-alike listings
 *  zqxvbwtest  free (not registered, not listed)
 */
type Case = { listings: ListingRow[]; origin: unknown; originStatus?: number; mine?: unknown };
const FX = JSON.parse(readFileSync(join(import.meta.dir, 'testdata', 'opnsListings.json'), 'utf8')) as Record<
  'haven' | 'atlante' | 'cont' | 'zqxvbwtest',
  Case
> & { bulkOrigins: { request: string[]; response: Record<string, boolean> } };

const HAVEN_ORIGIN = '6b0584605c15e00bf08f073aebfa6f7618575b48370fa6086c84e56d1310939d.2';
const HAVEN_LISTING = '684ef6d239f9aa6a31f3f2653916eeafa55a29fb62875695c4c9acfcee944570.0';
const ATLANTE_COIN_ORIGIN = '0f3be638d18e93d613a08daa13bc9815fb0c9a6908d56e2869c35299f695b215.2';
const REGISTERED = new Set(Object.keys(FX.bulkOrigins.response));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * api.1sat.app as captured: opns/origin and opns/mine per name, market/listings?q= by name (the captured prefix
 * result), POST opns/origins answering only for registered origins (like the real one). GorillaPool's OpNS record
 * and latest location answer nothing useful (as for haven). `extraRows` adds rows to a name's search.
 */
const api = (opts: { extraRows?: Record<string, ListingRow[]>; marketDown?: boolean } = {}) => {
  const calls: string[] = [];
  const f: Fetch = async (url, init) => {
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === 'ordinals.gorillapool.io') return json({ message: 'not found' }, 404);
    const name = decodeURIComponent(u.pathname.split('/').pop() ?? '') as keyof typeof FX;
    const c = FX[name] as Case | undefined;
    if (u.pathname.startsWith('/1sat/opns/origin/'))
      return c ? json(c.origin, c.originStatus ?? 200) : json({ error: 'Name not registered' }, 404);
    if (u.pathname.startsWith('/1sat/opns/mine/')) return c?.mine ? json(c.mine) : json({}, 404);
    if (url === OPNS_ORIGINS_URL) {
      const asked = JSON.parse(String(init?.body)) as string[];
      return json(Object.fromEntries(asked.filter((o) => REGISTERED.has(o)).map((o) => [o, true])));
    }
    if (u.pathname === '/1sat/market/listings') {
      if (opts.marketDown) return json({}, 502);
      const q = u.searchParams.get('q') ?? '';
      const fx = FX[q as keyof typeof FX] as Case | undefined;
      return json([...(fx?.listings ?? []), ...(opts.extraRows?.[q] ?? [])]);
    }
    return json({}, 404);
  };
  return { f, calls };
};

describe('the rule: a listing is the name only when its coin is the registered name', () => {
  test('same origin and op-ns → the name; anything else → not', () => {
    const coin = { origin: HAVEN_ORIGIN, contentType: OPNS_CONTENT_TYPE };
    expect(isRegisteredListing(coin, HAVEN_ORIGIN.replace('.', '_'))).toBe(true);
    expect(isRegisteredListing({ ...coin, contentType: 'application/op-ns; charset=utf-8' }, HAVEN_ORIGIN)).toBe(true);
    expect(isRegisteredListing(coin, ATLANTE_COIN_ORIGIN)).toBe(false);
    expect(isRegisteredListing(coin, undefined)).toBe(false);
    expect(isRegisteredListing({ ...coin, contentType: 'text/plain' }, HAVEN_ORIGIN)).toBe(false);
    expect(isRegisteredListing({ origin: HAVEN_ORIGIN }, HAVEN_ORIGIN)).toBe(false);
  });
});

describe('checkOpnsAvailability reads the listing from the order book (queue item 31)', () => {
  test('haven: registered and listed at 0.6 BSV → taken WITH its listing (was "taken", no Buy)', async () => {
    const { f, calls } = api();
    const a = await checkOpnsAvailability(f, 'haven', false);
    expect(a).toEqual({
      status: 'taken',
      name: 'haven',
      origin: HAVEN_ORIGIN,
      listing: { outpoint: HAVEN_LISTING, price: 60_000_000, seller: '1F8nK9tAD4Tck5py9rhnZL1pMk94A3Z4SG' },
    });
    // Searched by name, never by paging the whole feed.
    expect(calls.some((u) => u.includes('/market/listings') && u.includes('q=haven'))).toBe(true);
    expect(calls.some((u) => u.includes('offset='))).toBe(false);
  });

  test('the Name Store card for haven offers Buy', async () => {
    const { f } = api();
    const r = resultFor(await checkOpnsAvailability(f, 'haven', false), []);
    expect(['listed', 'house']).toContain(r.kind);
    if (r.kind === 'listed' || r.kind === 'house') expect(r.listing.priceSats).toBe(60_000_000);
  });

  test('atlante: listed but not registered → free to mine, and its listing is never offered', async () => {
    const { f } = api();
    const a = await checkOpnsAvailability(f, 'atlante', false);
    expect(a).toEqual({
      status: 'available',
      name: 'atlante',
      mineFrom: (FX.atlante.mine as { outpoint: string }).outpoint,
    });
    // Even a book that carries the look-alike row doesn't make it a listed name.
    const book = await keepRegisteredListings(f, [
      { name: 'atlante', outpoint: 'c'.repeat(64) + '.0', origin: ATLANTE_COIN_ORIGIN, priceSats: 1, seller: '' },
    ]);
    expect(book).toEqual([]);
  });

  test('cont: registered, not listed; the prefix search returns 8 other names → taken, no listing', async () => {
    expect(FX.cont.listings.length).toBe(8);
    expect(FX.cont.listings.some((r) => r.data?.ordlock?.name === 'cont')).toBe(false);
    const { f } = api();
    const a = await checkOpnsAvailability(f, 'cont', false);
    expect(a.status).toBe('taken');
    expect(a.status === 'taken' && a.listing).toBeFalsy();
  });

  test('zqxvbwtest: free', async () => {
    const { f } = api();
    expect(await checkOpnsAvailability(f, 'zqxvbwtest', false)).toEqual({
      status: 'available',
      name: 'zqxvbwtest',
      mineFrom: (FX.zqxvbwtest.mine as { outpoint: string }).outpoint,
    });
  });

  test('a look-alike coin listed under the exact name (cheaper) is skipped; the real listing is offered', async () => {
    const fake: ListingRow = {
      outpoint: `${'d'.repeat(64)}.0`,
      score: 1,
      data: {
        ordlock: {
          content_type: OPNS_CONTENT_TYPE,
          name: 'haven',
          origin: ATLANTE_COIN_ORIGIN,
          price: 1000,
          seller: '1X',
        },
      },
    };
    const { f } = api({ extraRows: { haven: [fake] } });
    const a = await checkOpnsAvailability(f, 'haven', false);
    expect(a.status === 'taken' && a.listing?.outpoint).toBe(HAVEN_LISTING);
  });

  test('order book down → taken without a Buy (never a guess)', async () => {
    const { f } = api({ marketDown: true });
    const a = await checkOpnsAvailability(f, 'haven', false);
    expect(a.status).toBe('taken');
    expect(a.status === 'taken' && a.listing).toBeFalsy();
  });

  test('a store build never asks the market', async () => {
    const { f, calls } = api();
    const a = await checkOpnsAvailability(f, 'haven', true);
    expect(a.status === 'taken' && a.listing).toBeFalsy();
    expect(calls.some((u) => u.includes('/market/'))).toBe(false);
  });
});

describe('findRegisteredListing', () => {
  test('a full page of prefix matches → follows the from=<score> cursor to find the exact name', async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({
      outpoint: `${'e'.repeat(63)}${i % 10}.${i}`,
      score: 1000 - i,
      data: {
        ordlock: { content_type: OPNS_CONTENT_TYPE, name: `haven${i}`, origin: `${'e'.repeat(64)}.${i}`, price: 5 },
      },
    }));
    const real = { ...FX.haven.listings[0], score: 10 };
    const urls: string[] = [];
    const f: Fetch = async (url) => {
      urls.push(url);
      return json(url.includes('from=901') ? [real] : filler);
    };
    const l = await findRegisteredListing(f, 'haven', HAVEN_ORIGIN);
    expect(l?.outpoint).toBe(HAVEN_LISTING);
    expect(urls.length).toBe(2);
    expect(urls.every((u) => u.includes('q=haven') && !u.includes('offset='))).toBe(true);
  });

  test('the order book failing throws (the caller tells "not listed" from "couldn\'t check")', async () => {
    const f: Fetch = async () => json({}, 503);
    await expect(findRegisteredListing(f, 'haven', HAVEN_ORIGIN)).rejects.toThrow('503');
  });
});

describe('listing feeds show registered names only (Exchange › Names, Name Store rails, Stock)', () => {
  const feed = [...FX.haven.listings, ...FX.atlante.listings, ...FX.cont.listings];

  test('fetchOpnsListings keeps haven and drops the 9 look-alikes', async () => {
    const { f } = api();
    const book: Fetch = async (url, init) => (url.startsWith(OPNS_ORIGINS_URL) ? f(url, init) : json(feed));
    const l = await fetchOpnsListings(book);
    expect(l.map((x) => [x.name, x.outpoint, x.priceSats])).toEqual([['haven', HAVEN_LISTING, 60_000_000]]);
  });

  test('fetchAllOpnsListings filters the same way', async () => {
    const { f } = api();
    let served = false;
    const book: Fetch = async (url, init) => {
      if (url.startsWith(OPNS_ORIGINS_URL)) return f(url, init);
      if (served) return json([]);
      served = true;
      return json(feed);
    };
    expect((await fetchAllOpnsListings(book)).map((x) => x.name)).toEqual(['haven']);
  });

  test('a look-alike seen first never hides the real listing of the same name', async () => {
    const { f } = api();
    const fake = {
      outpoint: `${'d'.repeat(64)}.0`,
      data: { ordlock: { content_type: OPNS_CONTENT_TYPE, name: 'haven', origin: ATLANTE_COIN_ORIGIN, price: 1000 } },
    };
    const book: Fetch = async (url, init) =>
      url.startsWith(OPNS_ORIGINS_URL) ? f(url, init) : json([fake, ...FX.haven.listings]);
    expect((await fetchOpnsListings(book)).map((x) => x.outpoint)).toEqual([HAVEN_LISTING]);
  });

  test("the registered-origin index can't be asked → nothing unchecked is shown", async () => {
    const book: Fetch = async (url) => (url.startsWith(OPNS_ORIGINS_URL) ? json({}, 502) : json(feed));
    await expect(fetchOpnsListings(book)).rejects.toThrow("Couldn't check");
  });

  test('origins are asked in chunks of 1,000', async () => {
    const bodies: string[][] = [];
    const f: Fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json({});
    };
    const many = Array.from({ length: 2500 }, (_, i) => ({
      name: `n${i}`,
      outpoint: `${'a'.repeat(60)}${String(i).padStart(4, '0')}.0`,
      origin: `${'b'.repeat(60)}${String(i).padStart(4, '0')}.2`,
      priceSats: 1,
      seller: '',
    }));
    expect(await keepRegisteredListings(f, many)).toEqual([]);
    expect(bodies.map((b) => b.length)).toEqual([1000, 1000, 500]);
  });
});
