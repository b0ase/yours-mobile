/**
 * A site's BRC-147 listOutputs({ basket: '1sat' }) (services/ordinalsBasketRead.ts; Pixel Reef, 12 Dec 2026): answered
 * behind the collectibles grant with rebuilt rows only, the basket still reserved in the permissions manager.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  COLLECTIBLES_CACHE_MS,
  COLLECTIBLES_GRANT_REASON,
  CollectiblesSummaryMemory,
  isCurrentCollectiblesGrant,
  runCollectiblesSummary,
  type CollectiblesSources,
  type CollectiblesSummaryDeps,
  type NftHold,
  type OrdinalRow,
} from './collectiblesSummary';
import {
  ORDINALS_LIMIT_DEFAULT,
  ORDINALS_LIMIT_MAX,
  OrdinalsBasketMemory,
  asMediaType,
  isOrdinalsBasketRead,
  ordinalTags,
  publicOrdinals,
  readOrdinalsBasket,
  runOrdinalsBasketRead,
  toListOutputsResult,
  type OrdinalsBasket,
  type OrdinalsBasketDeps,
} from './ordinalsBasketRead';
import { guardReservedBaskets, isReservedBasket } from './reservedBaskets';
import type { SiteReadAnswer } from './siteRead';

const ADMIN = 'admin.originator';
const ACCOUNT = '1CollectorIdentityAddress';
const ADDRESS = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const SCRIPT = '76a914' + 'cd'.repeat(20) + '88ac';
const tx = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const SITE = 'https://pixelreef.example';

const emptyHold = (): NftHold => ({ quarantined: new Set(), legacy: new Set(), keptOrigins: new Set(), kept: [] });
const noStates = { offChain: new Set<string>(), pending: new Set<string>() };

/** A wallet row as listOrdinals returns it, with everything a row carries (script, labels, key derivation, notes). */
const row = (
  n: number,
  over: Partial<OrdinalRow> & {
    origin?: string;
    type?: string;
    name?: string;
    satoshis?: number;
    extraTags?: string[];
  } = {},
) => {
  const origin = over.origin ?? `${tx(n)}_0`;
  return {
    outpoint: over.outpoint ?? `${tx(n + 100)}.1`,
    satoshis: over.satoshis ?? 1,
    lockingScript: SCRIPT,
    tags: over.tags ?? [
      `origin:${origin}`,
      `type:${over.type ?? 'image/png'}`,
      `name:${over.name ?? `Fox ${n}`}`,
      ...(over.extraTags ?? []),
    ],
    labels: ['ordinal', ADDRESS],
    customInstructions:
      over.customInstructions ??
      JSON.stringify({ protocolID: [1, 'onesat'], keyID: ADDRESS, derivationPrefix: 'secret-prefix', note: 'private' }),
  } as OrdinalRow;
};

const sources = (rows: OrdinalRow[], over: Partial<CollectiblesSources> = {}) => {
  const pages: number[] = [];
  const src: CollectiblesSources = {
    hold: async () => emptyHold(),
    txStates: async () => noStates,
    page: async (offset, limit) => {
      pages.push(offset);
      return rows.slice(offset, offset + limit);
    },
    meta: async () => new Map(),
    ...over,
  };
  return { src, pages };
};

const listed = async (rows: OrdinalRow[], args: Parameters<typeof toListOutputsResult>[1], over = {}) =>
  toListOutputsResult(publicOrdinals(await readOrdinalsBasket(sources(rows, over).src)), args);

describe("listOutputs('1sat') from a site: which calls take this path", () => {
  test('the ordinals basket after BRC-46 normalisation, and nothing else', () => {
    for (const b of ['1sat', ' 1SAT ', '1Sat']) expect(isOrdinalsBasketRead(b)).toBe(true);
    for (const b of [
      'default',
      'bsv21',
      'lock',
      'opns',
      '1sat-deposit',
      'p 1sat ordinals',
      'ordinals',
      'bmintx private',
      '',
      undefined,
      1,
    ])
      expect(isOrdinalsBasketRead(b)).toBe(false);
    // Not plain ASCII (a lookalike): refused like isReservedBasket refuses it, never treated as '1sat'.
    expect(isOrdinalsBasketRead('1ѕat')).toBe(false);
    expect(isOrdinalsBasketRead('1sat ')).toBe(false);
    // A 64-hex special operation is never the ordinals read.
    expect(isOrdinalsBasketRead('ab'.repeat(32))).toBe(false);
  });
  test('the permissions manager still refuses the basket to sites: only the background answers, behind the grant', async () => {
    expect(isReservedBasket('1sat')).toBe(true);
    const calls: string[] = [];
    const m = guardReservedBaskets(
      {
        ensureBasketAccess: async () => (calls.push('ensure'), true),
        listOutputs: async () => (calls.push('list'), { outputs: [] }),
        relinquishOutput: async () => (calls.push('relinquish'), {}),
      },
      ADMIN,
    );
    await expect(m.listOutputs({ basket: '1sat' }, SITE)).rejects.toThrow(/reserved/);
    await expect(m.relinquishOutput({ basket: '1sat' }, SITE)).rejects.toThrow(/reserved/);
    for (const basket of ['default', 'bsv21', 'lock', 'opns', '1sat-deposit', 'bmintx private', 'ab'.repeat(32)])
      await expect(m.listOutputs({ basket }, SITE)).rejects.toThrow(/reserved/);
    expect(calls).toEqual([]);
  });
});

describe("listOutputs('1sat') from a site: what a row carries", () => {
  test('outpoint (dot form), 1 sat, spendable; tags and custom instructions only when asked', async () => {
    const plain = await listed([row(1)], {});
    expect(plain).toEqual({ totalOutputs: 1, outputs: [{ outpoint: `${tx(101)}.1`, satoshis: 1, spendable: true }] });
    const full = await listed([row(1, { extraTags: [`collection:${tx(9)}.0`] })], {
      includeTags: true,
      includeCustomInstructions: true,
    });
    expect(full.outputs[0]).toEqual({
      outpoint: `${tx(101)}.1`,
      satoshis: 1,
      spendable: true,
      tags: ['ordinal', `origin:${tx(1)}_0`, 'type:image/png', `collection:${tx(9)}_0`],
      customInstructions: JSON.stringify({ origin: `${tx(1)}_0`, name: 'Fox 1' }),
    });
  });
  test('never the script, labels, BEEF, the wallet tags or its stored custom instructions (key derivation, notes)', async () => {
    const r = await listed([row(1, { extraTags: ['secret-wallet-tag', 'id:local-7', 'app:private-app'] })], {
      includeTags: true,
      includeCustomInstructions: true,
      includeLabels: true,
      include: 'entire transactions',
    } as never);
    const text = JSON.stringify(r);
    for (const bad of [
      SCRIPT,
      ADDRESS,
      'secret-prefix',
      'private',
      'protocolID',
      'keyID',
      'secret-wallet-tag',
      'id:local-7',
      'labels',
      'BEEF',
      'lockingScript',
      'name:',
    ])
      expect(text).not.toContain(bad);
    expect(Object.keys(r).sort()).toEqual(['outputs', 'totalOutputs']);
    expect(Object.keys(r.outputs[0]).sort()).toEqual([
      'customInstructions',
      'outpoint',
      'satoshis',
      'spendable',
      'tags',
    ]);
  });
  test('content is carried when the wallet has it; a bad type or collection is dropped, never passed on', async () => {
    const r = await listed(
      [row(1, { type: 'IMAGE/PNG; charset=binary', extraTags: [`content:${tx(7)}.0`, 'collection:not-an-outpoint'] })],
      { includeTags: true, includeCustomInstructions: true },
    );
    expect(r.outputs[0].tags).toEqual(['ordinal', `origin:${tx(1)}_0`, 'type:image/png', `content:${tx(7)}_0`]);
    expect(JSON.parse(r.outputs[0].customInstructions!)).toEqual({
      origin: `${tx(1)}_0`,
      name: 'Fox 1',
      content: `${tx(7)}_0`,
    });
    expect(asMediaType('text/html<script>')).toBeNull();
    expect(asMediaType('../../etc')).toBeNull();
  });
  test('an untagged row the indexer knows: origin and name from the indexer, as the NFT library shows it', async () => {
    const bare = { outpoint: `${tx(150)}.0`, satoshis: 1, tags: [] } as OrdinalRow;
    const { src } = sources([bare], {
      meta: async () => new Map([[`${tx(150)}_0`, { origin: `${tx(5)}_0`, type: 'image/webp', name: 'Pixel Fox' }]]),
    });
    const r = toListOutputsResult(publicOrdinals(await readOrdinalsBasket(src)), {
      includeTags: true,
      includeCustomInstructions: true,
    });
    expect(r.outputs[0].tags).toEqual(['ordinal', `origin:${tx(5)}_0`, 'type:image/webp']);
    expect(JSON.parse(r.outputs[0].customInstructions!)).toEqual({ origin: `${tx(5)}_0`, name: 'Pixel Fox' });
  });
  test('publicOrdinals rebuilds every item: extra fields and bad outpoints never ride out', () => {
    const s = publicOrdinals({
      items: [
        {
          outpoint: `${tx(1)}_0`,
          origin: `${tx(2)}_0`,
          name: 'A\u0000B',
          type: 'image/png',
          collection: null,
          content: null,
          lockingScript: SCRIPT,
        } as never,
        { outpoint: 'nope', origin: `${tx(2)}_0`, name: null, type: null, collection: null, content: null },
        { outpoint: `${tx(3)}_0`, origin: 'nope', name: null, type: null, collection: null, content: null },
      ],
      more: false,
    });
    expect(s.items).toEqual([
      { outpoint: `${tx(1)}_0`, origin: `${tx(2)}_0`, name: 'A B', type: 'image/png', collection: null, content: null },
    ]);
  });
});

describe("listOutputs('1sat') from a site: what is left out (the same as getCollectiblesSummary)", () => {
  test('Quarantine (by where it arrived or by origin) and unkept legacy take-ins are left out', async () => {
    const rows = [row(1), row(2), row(3), row(4)];
    const hold = emptyHold();
    hold.quarantined.add(rows[0].outpoint.replace('.', '_'));
    hold.quarantined.add(`${tx(2)}_0`);
    hold.legacy.add(rows[2].outpoint.replace('.', '_'));
    const r = await listed(rows, { includeTags: true }, { hold: async () => hold });
    expect(r.totalOutputs).toBe(1);
    expect(r.outputs[0].tags).toContain(`origin:${tx(4)}_0`);
  });
  test('sale listings, mints not on chain or going out, OpNS names, tokens, wallet tags and multi-sat outputs are left out', async () => {
    const rows = [
      row(1, { tags: [`origin:${tx(1)}_0`, 'type:image/png', 'ordlock2'] }),
      row(2, { tags: [`origin:${tx(2)}_0`, 'type:image/png', 'ordlock'] }),
      row(3, { outpoint: `${tx(203)}_0` }),
      row(4, { outpoint: `${tx(204)}_0` }),
      row(5, { type: 'application/op-ns' }),
      row(6, { type: 'application/bsv-20' }),
      row(7, { type: 'panda/tag' }),
      row(8, { satoshis: 2 }),
      row(9),
    ];
    const r = await listed(
      rows,
      { includeTags: true },
      {
        txStates: async () => ({ offChain: new Set([tx(203)]), pending: new Set([tx(204)]) }),
      },
    );
    expect(r.totalOutputs).toBe(1);
    expect(r.outputs[0].tags).toContain(`origin:${tx(9)}_0`);
  });
  test('an item whose origin the wallet cannot tell is left out: its outpoint is never offered on its own', async () => {
    const r = await listed([{ outpoint: `${tx(160)}.0`, satoshis: 1, tags: ['type:image/png'] } as OrdinalRow], {});
    expect(r).toEqual({ totalOutputs: 0, outputs: [] });
  });
  test('never mirrored (Quarantine unknown): no outputs, the basket is not even read. Fails closed', async () => {
    const { src, pages } = sources([row(1)], { hold: async () => null });
    expect(await readOrdinalsBasket(src)).toEqual({ items: [], more: false });
    expect(pages).toEqual([]);
  });
});

describe("listOutputs('1sat') from a site: query, count and pages", () => {
  const many = Array.from({ length: 25 }, (_, i) =>
    row(i + 1, { extraTags: i % 2 ? [`collection:${tx(200)}_0`] : [] }),
  );
  test('BRC-100 defaults: 10 at a time; totalOutputs counts every NFT the site may see, not the wallet rows', async () => {
    const r = await listed([...many, row(90, { type: 'application/bsv-20' })], {});
    expect(r.totalOutputs).toBe(25);
    expect(r.outputs.length).toBe(ORDINALS_LIMIT_DEFAULT);
    expect(r.outputs[0].outpoint).toBe(`${tx(101)}.1`);
  });
  test('limit and offset page through, in the NFT library order; bad values are clamped', async () => {
    const s = publicOrdinals(await readOrdinalsBasket(sources(many).src));
    const p2 = toListOutputsResult(s, { limit: 10, offset: 20 });
    expect(p2.outputs.map((o) => o.outpoint)).toEqual([21, 22, 23, 24, 25].map((n) => `${tx(n + 100)}.1`));
    expect(toListOutputsResult(s, { limit: 0 }).outputs.length).toBe(1);
    expect(toListOutputsResult(s, { limit: 1e9 }).outputs.length).toBe(25);
    expect(ORDINALS_LIMIT_MAX).toBe(10_000);
    expect(toListOutputsResult(s, { offset: -5, limit: 2 }).outputs[0].outpoint).toBe(`${tx(101)}.1`);
    expect(toListOutputsResult(s, { offset: 99 })).toEqual({ totalOutputs: 25, outputs: [] });
    expect(toListOutputsResult(s, { limit: 'x', offset: 'y' } as never).outputs.length).toBe(10);
  });
  test('tag filters match the public BRC-147 tags (any by default, all on request), outpoints in either form', async () => {
    const s = publicOrdinals(await readOrdinalsBasket(sources(many).src));
    expect(toListOutputsResult(s, { tags: [`collection:${tx(200)}.0`] }).totalOutputs).toBe(12);
    expect(toListOutputsResult(s, { tags: [` COLLECTION:${tx(200)}_0 `], limit: 100 }).outputs.length).toBe(12);
    expect(toListOutputsResult(s, { tags: [`collection:${tx(200)}_0`, `origin:${tx(1)}_0`] }).totalOutputs).toBe(13);
    expect(
      toListOutputsResult(s, { tags: [`collection:${tx(200)}_0`, `origin:${tx(2)}_0`], tagQueryMode: 'all' })
        .totalOutputs,
    ).toBe(1);
    // A wallet-only tag never matches: the site can't probe for it.
    expect(toListOutputsResult(s, { tags: ['name:fox 1'] }).totalOutputs).toBe(0);
  });
  test('the whole basket is scanned in pages (no 200 cap as on the summary), up to the scan limit', async () => {
    const lots = Array.from({ length: 250 }, (_, i) =>
      row(i + 1, { outpoint: `${(i + 1000).toString(16).padStart(64, '0')}.0` }),
    );
    const { src, pages } = sources(lots);
    const s = await readOrdinalsBasket(src);
    expect(s.items.length).toBe(250);
    expect(s.more).toBe(false);
    expect(pages).toEqual([0, 100, 200]);
  });
});

/** The same grant deps the background builds (siteReadGrantDeps) over a map, with this call's reader. */
const makeDeps = (answer: SiteReadAnswer, opts: { locked?: boolean; blocked?: boolean } = {}) => {
  const grants = new Map<string, number | undefined>();
  const calls = { asked: [] as string[], read: 0 };
  const denied = new Set<string>();
  let clock = 1_000_000;
  const grant = {
    locked: async () => !!opts.locked,
    account: () => ACCOUNT,
    blocked: async () => !!opts.blocked,
    granted: async (o: string) => grants.has(o),
    grant: async (o: string, expiry?: number) => void grants.set(o, expiry),
    denied: async (o: string) => denied.has(o),
    noteDenied: async (o: string) => void denied.add(o),
    ask: async (o: string) => {
      calls.asked.push(o);
      await new Promise((r) => setTimeout(r, 5));
      return answer;
    },
    now: () => clock,
  };
  const basket = (): OrdinalsBasketDeps => ({
    ...grant,
    read: async (): Promise<OrdinalsBasket> => {
      calls.read++;
      return {
        items: [
          {
            outpoint: `${tx(1)}_0`,
            origin: `${tx(2)}_0`,
            name: 'Fox',
            type: 'image/png',
            collection: null,
            content: null,
          },
        ],
        more: false,
      };
    },
  });
  const summary = (): CollectiblesSummaryDeps => ({
    ...grant,
    read: async () => ({ items: [], more: false }),
  });
  return { grants, calls, denied, basket, summary, tick: (ms: number) => void (clock += ms) };
};

describe("listOutputs('1sat') from a site: the collectibles grant", () => {
  test('no grant: one sheet (the collectibles line); Not now refuses with the standard code and is remembered', async () => {
    const m = makeDeps(false);
    const r = await runOrdinalsBasketRead(SITE, { basket: '1sat' } as never, m.basket());
    expect(r).toEqual({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
    expect(m.calls).toEqual({ asked: [SITE], read: 0 });
    expect((await runOrdinalsBasketRead(SITE, {}, m.basket())).success).toBe(false);
    expect(m.calls.asked.length).toBe(1);
    // Not now covers getCollectiblesSummary too: it is the same grant.
    expect((await runCollectiblesSummary(SITE, m.summary())).success).toBe(false);
    expect(m.calls.asked.length).toBe(1);
  });
  test('a blocked site is refused before any sheet; a locked wallet answers LOCKED; no origin is refused', async () => {
    const blocked = makeDeps({}, { blocked: true });
    expect(await runOrdinalsBasketRead(SITE, {}, blocked.basket())).toEqual({
      success: false,
      error: 'This site is blocked',
      code: 'ERR_PERMISSION_DENIED',
    });
    expect(blocked.calls.asked).toEqual([]);
    const locked = makeDeps({}, { locked: true });
    expect(await runOrdinalsBasketRead(SITE, {}, locked.basket(), 'bWalletX')).toEqual({
      success: false,
      error: 'Unlock bWalletX first',
      code: 'LOCKED',
    });
    expect((await runOrdinalsBasketRead(undefined, {}, makeDeps({}).basket())).success).toBe(false);
  });
  test('Allow: the grant is stored for that site and covers both reads; the basket answer is cached 30 s', async () => {
    const m = makeDeps({ expiry: 77 });
    const memory = new OrdinalsBasketMemory();
    const r = await runOrdinalsBasketRead(SITE, { includeTags: true }, m.basket(), 'b', memory);
    expect(r).toEqual({
      success: true,
      data: {
        totalOutputs: 1,
        outputs: [
          {
            outpoint: `${tx(1)}.0`,
            satoshis: 1,
            spendable: true,
            tags: ['ordinal', `origin:${tx(2)}_0`, 'type:image/png'],
          },
        ],
      },
    });
    expect([...m.grants]).toEqual([[SITE, 77]]);
    await runOrdinalsBasketRead(SITE, { limit: 5 }, m.basket(), 'b', memory);
    expect(m.calls.read).toBe(1);
    m.tick(COLLECTIBLES_CACHE_MS);
    await runOrdinalsBasketRead(SITE, {}, m.basket(), 'b', memory);
    expect(m.calls.read).toBe(2);
    expect((await runCollectiblesSummary(SITE, m.summary())).success).toBe(true);
    expect(m.calls.asked).toEqual([SITE]);
  });
  test('getCollectiblesSummary and listOutputs at once: one sheet answers both', async () => {
    const m = makeDeps({});
    const summaryMemory = new CollectiblesSummaryMemory();
    const basketMemory = new OrdinalsBasketMemory(summaryMemory);
    const [a, b] = await Promise.all([
      runCollectiblesSummary(SITE, m.summary(), 'b', summaryMemory),
      runOrdinalsBasketRead(SITE, {}, m.basket(), 'b', basketMemory),
    ]);
    expect(a.success && b.success).toBe(true);
    expect(m.calls.asked).toEqual([SITE]);
  });
});

describe("listOutputs('1sat') from a site: the background", () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  test('a site call for the ordinals basket is answered before the permissions manager, behind the collectibles grant', () => {
    const start = bg.indexOf('const processCWIListOutputs = async');
    const fn = bg.slice(start, bg.indexOf('w.listOutputs(message.params, message.originator)', start));
    expect(fn).toContain('origin !== ADMIN_ORIGINATOR && isOrdinalsBasketRead(message.params?.basket)');
    expect(fn).toContain('runOrdinalsBasketRead(');
    expect(fn).toContain('ordinalsBasketDeps()');
    expect(fn).toContain('return;');
    const deps = bg.slice(bg.indexOf('const ordinalsBasketDeps = () => ({'), bg.indexOf('const revokeBalanceGrant'));
    expect(deps).toMatch(/siteReadGrantDeps\(\s*COLLECTIBLES_READ_BASKET,/);
    expect(deps).toContain('askCollectiblesRead(o)');
    expect(deps).toContain('readOrdinalsBasket(await collectiblesSources())');
  });
  test('b-Aware 924: a collectibles grant allowed on the older sheet asks once more; a new Allow answers', () => {
    // Control: the reason every grant made before 12 Dec 2026 was stored with no longer answers.
    expect(isCurrentCollectiblesGrant({ reason: 'See your collectibles (read-only)' })).toBe(false);
    expect(isCurrentCollectiblesGrant({})).toBe(false);
    expect(isCurrentCollectiblesGrant(null)).toBe(false);
    expect(isCurrentCollectiblesGrant({ reason: COLLECTIBLES_GRANT_REASON })).toBe(true);
    expect(COLLECTIBLES_GRANT_REASON).toContain('on chain');
    // The background stores new Allows under that reason and checks it on both reads behind the grant.
    const fn = bg.slice(bg.indexOf('const siteReadGrantDeps = ('), bg.indexOf('const adminReadContext'));
    expect(fn).toContain('blockActive(grant as { expiry: number } | null) && current(grant)');
    expect(fn).toContain('reason,');
    for (const name of ['const collectiblesSummaryDeps = () => ({', 'const ordinalsBasketDeps = () => ({']) {
      const start = bg.indexOf(name);
      const deps = bg.slice(start, bg.indexOf('read:', start));
      expect(deps).toContain('COLLECTIBLES_GRANT_REASON');
      expect(deps).toContain('isCurrentCollectiblesGrant');
    }
    // The balance read is unchanged: any stored grant still answers.
    expect(bg).toContain(
      "siteReadGrantDeps(BALANCE_READ_BASKET, 'See your balance (read-only)', (o) => askBalanceRead(o))",
    );
  });
  test('one sheet for both reads, and Disconnect forgets the cached basket answer too', () => {
    expect(bg).toContain('new OrdinalsBasketMemory(collectiblesMemory)');
    const start = bg.indexOf('const revokeBalanceGrant = async');
    expect(bg.slice(start, bg.indexOf('};', start))).toContain('ordinalsBasketMemory.forget(');
  });
});

describe('BRC-147 origin tag', () => {
  const base = { name: null, type: null, collection: null, content: null };
  test('an NFT that never moved is its own origin: bare `origin`', () => {
    expect(ordinalTags({ ...base, outpoint: `${tx(1)}_0`, origin: `${tx(1)}_0` })).toEqual(['ordinal', 'origin']);
  });
  test('a later tip names its origin: `origin:<outpoint>`', () => {
    expect(ordinalTags({ ...base, outpoint: `${tx(2)}_0`, origin: `${tx(1)}_0` })).toEqual([
      'ordinal',
      `origin:${tx(1)}_0`,
    ]);
  });
});
