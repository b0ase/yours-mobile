import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  COLLECTIBLES_CACHE_MS,
  COLLECTIBLES_MAX,
  COLLECTIBLES_READ_BASKET,
  COLLECTIBLES_READ_DETAIL,
  COLLECTIBLES_READ_LABEL,
  COLLECTIBLES_READ_LINE,
  COLLECTIBLES_SUMMARY_ACTION,
  CollectiblesSummaryMemory,
  collectibleFrom,
  isCollectiblesReadRequestId,
  isCollectiblesSummaryAction,
  publicCollectibles,
  readCollectiblesSummary,
  runCollectiblesSummary,
  type CollectiblesSources,
  type CollectiblesSummaryDeps,
  type NftHold,
  type OrdinalRow,
} from './collectiblesSummary';
import { BALANCE_READ_LINE, BALANCE_SUMMARY_ACTION } from './balanceSummary';
import { approvalKindForSheet } from './approvalKind';
import { buildSheetModel, sheetAnswer, sheetView, type BundleRequest } from './permissionBundle';
import { isReservedBasket, revokeBasketGrantsForOriginator, revokeReservedBasketGrants } from './reservedBaskets';
import {
  NFT_HOLD_MIRROR_PREFIX,
  keep,
  mirrorQuarantine,
  nftHoldFor,
  readNftHoldMirror,
  saveInbox,
  saveItems,
  loadInbox,
  type MirrorArea,
} from '../mobile/airdrops/inbox';
import { COLLECTIBLES_GRANT_KEY, mergeConnections } from '../mobile/wallet/connectionLog';
import { parseXdmRequest } from '../mobile/bappFrame/frameBridge';
import type { SiteReadAnswer } from './siteRead';

const ACCOUNT = '1CollectorIdentityAddress';
const ADDRESS = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const SCRIPT = '76a914' + 'cd'.repeat(20) + '88ac';
/** Distinct 64-hex txids from a byte. */
const tx = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const ORIGIN_TX = tx(1);
const NOW_TX = tx(2);

const emptyHold = (): NftHold => ({ quarantined: new Set(), legacy: new Set(), keptOrigins: new Set(), kept: [] });
const noStates = { offChain: new Set<string>(), pending: new Set<string>() };

/** A wallet row as listOrdinals returns it: moved since its mint (current outpoint ≠ origin), with everything a row carries. */
const row = (n: number, over: Partial<OrdinalRow> & { origin?: string; type?: string; name?: string } = {}) => {
  const origin = over.origin ?? `${tx(n)}_0`;
  return {
    outpoint: over.outpoint ?? `${tx(n + 100)}.1`,
    satoshis: 1,
    lockingScript: SCRIPT,
    tags: over.tags ?? [`origin:${origin}`, `type:${over.type ?? 'image/png'}`, `name:${over.name ?? `Fox ${n}`}`],
    labels: ['ordinal', ADDRESS],
    customInstructions:
      over.customInstructions ??
      JSON.stringify({ protocolID: [1, 'onesat'], keyID: ADDRESS, derivationPrefix: 'secret-prefix' }),
  } as OrdinalRow;
};

/** Sources over a fixed list of rows, paged as listOrdinals pages them. */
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

describe('getCollectiblesSummary: the action and the line', () => {
  test('the action is its own, and the frame bridge accepts it', () => {
    expect(COLLECTIBLES_SUMMARY_ACTION).toBe('bwxCollectiblesSummary');
    expect(isCollectiblesSummaryAction(COLLECTIBLES_SUMMARY_ACTION)).toBe(true);
    expect(isCollectiblesSummaryAction(BALANCE_SUMMARY_ACTION)).toBe(false);
    expect(isCollectiblesSummaryAction('listOutputs')).toBe(false);
    const ok = parseXdmRequest({
      type: 'CWI',
      isInvocation: true,
      id: '1',
      call: COLLECTIBLES_SUMMARY_ACTION,
      args: {},
    });
    expect(ok?.call).toBe(COLLECTIBLES_SUMMARY_ACTION);
    expect(isCollectiblesReadRequestId('reconnect-collectibles-1')).toBe(true);
    expect(isCollectiblesReadRequestId('reconnect-balance-1')).toBe(false);
  });
  test('the words', () => {
    expect(COLLECTIBLES_READ_LINE).toBe('See your collectibles (read-only)');
    expect(COLLECTIBLES_READ_LABEL).toBe('collectibles (read-only)');
    // Both reads behind this grant (ordinalsBasketRead.ts gives current outpoints): the line says so, and what is never shared.
    expect(COLLECTIBLES_READ_DETAIL).toContain('where each one is on chain');
    expect(COLLECTIBLES_READ_DETAIL).toContain('Never your money, your other coins or your keys');
  });
});

describe('getCollectiblesSummary: the shape never carries more than the origin', () => {
  test('an item is { origin, name, image, collection } and nothing of the current outpoint, address or script', async () => {
    const r0 = row(1, {
      tags: [`origin:${ORIGIN_TX}.0`, 'type:image/png', `collection:${tx(9)}_0`, `address:${ADDRESS}`],
      outpoint: `${NOW_TX}.3`,
      customInstructions: JSON.stringify({ name: 'Pixel Fox #1', keyID: ADDRESS }),
    });
    const { src } = sources([r0]);
    const s = await readCollectiblesSummary(src);
    expect(s).toEqual({
      items: [
        {
          origin: `${ORIGIN_TX}_0`,
          name: 'Pixel Fox #1',
          image: `https://ordfs.network/${ORIGIN_TX}_0`,
          collection: { origin: `${tx(9)}_0`, name: null },
        },
      ],
      more: false,
    });
    expect(Object.keys(s).sort()).toEqual(['items', 'more']);
    expect(Object.keys(s.items[0]).sort()).toEqual(['collection', 'image', 'name', 'origin']);
    const text = JSON.stringify(s);
    for (const secret of [NOW_TX, ADDRESS, SCRIPT, 'secret-prefix', 'outpoint', 'satoshis', 'lockingScript', 'labels'])
      expect(text).not.toContain(secret);
  });
  test('an item whose origin the wallet cannot tell is left out: its outpoint is never offered instead', async () => {
    const untagged = row(1, { tags: ['type:image/png'], outpoint: `${NOW_TX}_0` });
    const { src } = sources([untagged]);
    const s = await readCollectiblesSummary(src);
    expect(s.items).toEqual([]);
    expect(JSON.stringify(s)).not.toContain(NOW_TX);
  });
  test('an untagged item the indexer knows comes out by its origin and the indexer name', async () => {
    const untagged = row(1, { tags: [], outpoint: `${NOW_TX}.0` });
    const asked: string[][] = [];
    const { src } = sources([untagged], {
      meta: async (ops) => {
        asked.push(ops);
        return new Map([[`${NOW_TX}_0`, { origin: `${ORIGIN_TX}_5`, type: 'image/webp', name: 'From the indexer' }]]);
      },
    });
    const s = await readCollectiblesSummary(src);
    expect(asked).toEqual([[`${NOW_TX}_0`]]);
    expect(s.items.map((i) => [i.origin, i.name])).toEqual([[`${ORIGIN_TX}_5`, 'From the indexer']]);
  });
  test('no name known: null, never a made-up one', () => {
    const c = collectibleFrom(
      row(1, { tags: [`origin:${ORIGIN_TX}_0`, 'type:image/png'], customInstructions: '' }),
      emptyHold(),
      noStates,
    );
    expect(c?.name).toBeNull();
  });
  test('publicCollectibles rebuilds every item: extra fields, bad origins and foreign image URLs never ride out', () => {
    const out = publicCollectibles({
      items: [
        {
          origin: `${ORIGIN_TX}.0`,
          name: 'ok',
          image: 'https://evil.example/track.png',
          collection: { origin: `${tx(9)}_0`, name: 'C', outpoint: `${NOW_TX}_0` } as never,
          outpoint: `${NOW_TX}_1`,
          address: ADDRESS,
        } as never,
        { origin: ADDRESS, name: 'bad', image: '', collection: null },
      ],
      more: false,
      history: [NOW_TX],
    } as never);
    expect(out).toEqual({
      items: [
        {
          origin: `${ORIGIN_TX}_0`,
          name: 'ok',
          image: `https://ordfs.network/${ORIGIN_TX}_0`,
          collection: { origin: `${tx(9)}_0`, name: 'C' },
        },
      ],
      more: false,
    });
    expect(JSON.stringify(out)).not.toContain(NOW_TX);
    expect(JSON.stringify(out)).not.toContain(ADDRESS);
  });
  test('names are plain, short text', () => {
    const c = collectibleFrom(
      row(1, { tags: [`origin:${ORIGIN_TX}_0`, 'type:image/png', `name:${'x'.repeat(500)}\u0000`] }),
      emptyHold(),
      noStates,
    );
    expect(c?.name?.length).toBe(120);
  });
});

describe('getCollectiblesSummary: what is left out', () => {
  test('quarantined airdrops are excluded, by where they arrived or by origin; kept ones are shown', async () => {
    const rows = [row(1), row(2), row(3)];
    const hold = emptyHold();
    hold.quarantined.add(rows[0].outpoint.replace('.', '_')); // by current outpoint
    hold.quarantined.add(`${tx(2)}_0`); // by origin
    const { src } = sources(rows, { hold: async () => hold });
    expect((await readCollectiblesSummary(src)).items.map((i) => i.origin)).toEqual([`${tx(3)}_0`]);
  });
  test('NFTs taken in from the legacy ord address stay out until kept', async () => {
    const rows = [row(1), row(2)];
    const hold = emptyHold();
    for (const r of rows) hold.legacy.add(r.outpoint.replace('.', '_'));
    const { src } = sources(rows, { hold: async () => hold });
    expect((await readCollectiblesSummary(src)).items).toEqual([]);
    hold.keptOrigins.add(`${tx(2)}_0`);
    expect((await readCollectiblesSummary(src)).items.map((i) => i.origin)).toEqual([`${tx(2)}_0`]);
  });
  test('never mirrored (unknown): no items at all, the wallet is not even listed. Fails closed', async () => {
    const { src, pages } = sources([row(1)], { hold: async () => null });
    expect(await readCollectiblesSummary(src)).toEqual({ items: [], more: false });
    expect(pages).toEqual([]);
  });
  test('locked in a listing, not on chain, OpNS names, tokens and wallet tags are left out', async () => {
    const locked2 = row(1, { tags: [`origin:${tx(1)}_0`, 'type:image/png', 'ordlock2', 'price:1000'] });
    const locked1 = row(2, { tags: [`origin:${tx(2)}_0`, 'type:image/png', 'ordlock'] });
    const failed = row(3, { outpoint: `${tx(203)}_0` });
    const pending = row(4, { outpoint: `${tx(204)}_0` });
    const name = row(5, { type: 'application/op-ns' });
    const token = row(6, { type: 'application/bsv-20' });
    const tag = row(7, { type: 'panda/tag' });
    const mine = row(8);
    const { src } = sources([locked2, locked1, failed, pending, name, token, tag, mine], {
      txStates: async () => ({ offChain: new Set([tx(203)]), pending: new Set([tx(204)]) }),
    });
    expect((await readCollectiblesSummary(src)).items.map((i) => i.origin)).toEqual([`${tx(8)}_0`]);
  });
  test('the same inscription twice (a page overlap) is one item', async () => {
    const { src } = sources([row(1), row(1, { outpoint: `${tx(150)}_0` })]);
    expect((await readCollectiblesSummary(src)).items.length).toBe(1);
  });
});

describe('getCollectiblesSummary: at most 200, with more', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => row(0, { origin: `${tx(1)}_${i}`, outpoint: `${tx(2)}_${i}` }));
  test('250 held: the first 200 in the wallet order, more = true', async () => {
    const { src } = sources(many(250));
    const s = await readCollectiblesSummary(src);
    expect(COLLECTIBLES_MAX).toBe(200);
    expect(s.items.length).toBe(200);
    expect(s.more).toBe(true);
    expect(s.items[0].origin).toBe(`${tx(1)}_0`);
    expect(s.items[199].origin).toBe(`${tx(1)}_199`);
  });
  test('exactly 200 held: all of them, more = false', async () => {
    const { src } = sources(many(200));
    const s = await readCollectiblesSummary(src);
    expect(s.items.length).toBe(200);
    expect(s.more).toBe(false);
  });
  test('left-out rows do not count toward the cap', async () => {
    const rows = [
      ...Array.from({ length: 30 }, (_, i) => row(0, { origin: `${tx(5)}_${i}`, type: 'application/bsv-20' })),
      ...many(200),
    ];
    const { src, pages } = sources(rows);
    const s = await readCollectiblesSummary(src);
    expect(s.items.length).toBe(200);
    expect(s.more).toBe(false);
    expect(pages).toEqual([0, 100, 200]);
  });
  test('publicCollectibles caps a reader that returned too many', () => {
    const items = Array.from({ length: 205 }, (_, i) => ({
      origin: `${tx(1)}_${i}`,
      name: null,
      image: '',
      collection: null,
    }));
    const out = publicCollectibles({ items, more: false });
    expect(out.items.length).toBe(200);
    expect(out.more).toBe(true);
  });
});

describe('getCollectiblesSummary: the UI mirrors what is still in Quarantine (the background has no localStorage)', () => {
  const makeArea = (): MirrorArea & { data: Record<string, unknown> } => {
    const data: Record<string, unknown> = {};
    return {
      data,
      get: async (k) => (k in data ? { [k]: data[k] } : {}),
      set: async (v) => void Object.assign(data, v),
    };
  };
  const uiStore = () => {
    const ui: Record<string, string> = {};
    return { getItem: (k: string) => ui[k] ?? null, setItem: (k: string, v: string) => void (ui[k] = v) };
  };
  const airdrop = {
    key: `${tx(7)}:${tx(7)}_0`,
    txid: tx(7),
    time: 1,
    issuer: '1Spammer',
    from: '1Spammer',
    asset: { kind: 'nft', id: `${tx(7)}_0` },
    outpoint: `${tx(8)}_0`,
  } as never;

  test('an unkept NFT airdrop is mirrored by where it arrived and where it sits, and filtered from the real read', async () => {
    const st = uiStore();
    const area = makeArea();
    saveItems(ACCOUNT, [airdrop], Date.now(), st);
    mirrorQuarantine(ACCOUNT, st, area);
    await Promise.resolve();
    const hold = await readNftHoldMirror(ACCOUNT, area);
    expect(hold && [...hold.quarantined].sort()).toEqual([`${tx(7)}_0`, `${tx(8)}_0`]);
    const spam = row(0, { origin: `${tx(7)}_0`, outpoint: `${tx(8)}.0` });
    const { src } = sources([spam, row(3)], { hold: () => readNftHoldMirror(ACCOUNT, area) });
    expect((await readCollectiblesSummary(src)).items.map((i) => i.origin)).toEqual([`${tx(3)}_0`]);
    // Kept in bMail: out of Quarantine, and the next mirror lets the site see it.
    saveInbox(ACCOUNT, keep(loadInbox(ACCOUNT, st), `${tx(7)}:${tx(7)}_0`, [`${tx(7)}_0`]), st);
    mirrorQuarantine(ACCOUNT, st, area);
    await Promise.resolve();
    expect((await readCollectiblesSummary(src)).items.map((i) => i.origin)).toEqual([`${tx(7)}_0`, `${tx(3)}_0`]);
  });
  test('the legacy take-ins ride in the mirror', () => {
    const hold = nftHoldFor(ACCOUNT, uiStore(), new Set([`${tx(4)}.1`]));
    expect(hold.legacy).toEqual([`${tx(4)}_1`]);
  });
  test('never written, or no storage: null (callers fail closed)', async () => {
    expect(await readNftHoldMirror(ACCOUNT, makeArea())).toBeNull();
    expect(await readNftHoldMirror(ACCOUNT, null)).toBeNull();
    const area = makeArea();
    area.data[NFT_HOLD_MIRROR_PREFIX + ACCOUNT] = { junk: true };
    expect(await readNftHoldMirror(ACCOUNT, area)).toBeNull();
  });
});

/** A grant store keyed by origin, as the background keeps one (a basket grant under the site's own originator). */
const makeDeps = (answer: SiteReadAnswer, opts: { locked?: boolean; blocked?: boolean } = {}) => {
  const grants = new Map<string, number | undefined>();
  const calls = { asked: [] as string[], read: 0 };
  const denied = new Set<string>();
  let clock = 1_000_000;
  const depsFor = (): CollectiblesSummaryDeps => ({
    locked: async () => !!opts.locked,
    account: () => ACCOUNT,
    blocked: async () => !!opts.blocked,
    granted: async (o) => grants.has(o),
    grant: async (o, expiry) => void grants.set(o, expiry),
    denied: async (o) => denied.has(o),
    noteDenied: async (o) => void denied.add(o),
    ask: async (o) => {
      calls.asked.push(o);
      return answer;
    },
    read: async () => {
      calls.read++;
      return { items: [{ origin: `${ORIGIN_TX}_0`, name: 'Fox', image: '', collection: null }], more: false };
    },
    now: () => clock,
  });
  return { grants, calls, denied, depsFor, tick: (ms: number) => void (clock += ms) };
};

describe('getCollectiblesSummary: refused without the grant', () => {
  test('Not now: refused with the standard code, nothing read, nothing stored, not asked again this session', async () => {
    const m = makeDeps(false);
    const r = await runCollectiblesSummary('https://game.example', m.depsFor());
    expect(r).toEqual({ success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' });
    expect(m.calls.read).toBe(0);
    expect(m.grants.size).toBe(0);
    expect((await runCollectiblesSummary('https://game.example', m.depsFor())).success).toBe(false);
    expect(m.calls.asked.length).toBe(1);
  });
  test('a blocked site is refused before any sheet; a locked wallet answers LOCKED; no origin is refused', async () => {
    const blocked = makeDeps({}, { blocked: true });
    expect((await runCollectiblesSummary('https://bad.example', blocked.depsFor())).success).toBe(false);
    expect(blocked.calls.asked).toEqual([]);
    const locked = makeDeps({}, { locked: true });
    const l = await runCollectiblesSummary('https://game.example', locked.depsFor(), 'bWalletX');
    expect(l).toEqual({ success: false, error: 'Unlock bWalletX first', code: 'LOCKED' });
    expect(locked.calls.asked).toEqual([]);
    const none = await runCollectiblesSummary(undefined, makeDeps({}).depsFor());
    expect(none.success).toBe(false);
  });
  test('Allow: stored for that site only, read once, then cached for 30 s', async () => {
    const m = makeDeps({ expiry: 123 });
    const memory = new CollectiblesSummaryMemory();
    const r = await runCollectiblesSummary('https://game.example', m.depsFor(), 'b', memory);
    expect(r.success).toBe(true);
    expect([...m.grants]).toEqual([['https://game.example', 123]]);
    await runCollectiblesSummary('https://game.example', m.depsFor(), 'b', memory);
    expect(m.calls.read).toBe(1);
    m.tick(COLLECTIBLES_CACHE_MS);
    await runCollectiblesSummary('https://game.example', m.depsFor(), 'b', memory);
    expect(m.calls.read).toBe(2);
    expect(m.calls.asked).toEqual(['https://game.example']);
  });
  test('the grant record is reserved, survives the unlock cleanup and goes with Disconnect / Forget site', async () => {
    expect(isReservedBasket(COLLECTIBLES_READ_BASKET)).toBe(true);
    const rows = [
      { type: 'basket', originator: 'a.example', basket: COLLECTIBLES_READ_BASKET },
      { type: 'basket', originator: 'b.example', basket: COLLECTIBLES_READ_BASKET },
    ];
    const store = {
      listGrants: async () => rows.map((k) => ({ key: k })),
      deleteGrant: async (k: { originator: string }) =>
        void rows.splice(
          rows.findIndex((x) => x.originator === k.originator),
          1,
        ),
    };
    expect(await revokeReservedBasketGrants(store as never, 'admin.originator')).toBe(0);
    expect(rows.length).toBe(2);
    expect(await revokeBasketGrantsForOriginator(store as never, 'a.example', (o) => o)).toBe(1);
    expect(rows.map((r) => r.originator)).toEqual(['b.example']);
  });
  test('Connections names the grant for people', () => {
    const rows = mergeConnections(
      {},
      [{ originator: 'game.example', permissions: [{ type: 'basket', basketName: COLLECTIBLES_READ_BASKET }] }],
      [],
    );
    expect(rows[0].grants[COLLECTIBLES_GRANT_KEY]).toBe(1);
    expect(rows[0].grants.basket).toBeUndefined();
  });
});

describe('getCollectiblesSummary: the sheet line', () => {
  const line = (): BundleRequest => ({
    requestID: 'reconnect-collectibles-1',
    type: 'protocol',
    originator: 'game.example',
    protocolID: [1, 'collectibles read'],
    counterparty: 'self',
    collectiblesRead: true,
  });
  const balance = (): BundleRequest => ({
    requestID: 'reconnect-balance-1',
    type: 'protocol',
    originator: 'game.example',
    protocolID: [1, 'balance read'],
    counterparty: 'self',
    balanceRead: true,
  });
  const identity = (): BundleRequest => ({
    requestID: 'r2',
    type: 'protocol',
    originator: 'game.example',
    protocolID: [1, 'identity key retrieval'],
    counterparty: 'self',
  });
  test('reads "See your collectibles (read-only)", starts unticked, not risky, beside the sign-in', () => {
    const model = buildSheetModel({ originator: 'game.example', items: [identity(), line()] });
    const l = model.lines.find((x) => x.requestID === 'reconnect-collectibles-1')!;
    expect(l.text).toBe(COLLECTIBLES_READ_LINE);
    expect(l.detail).toBe(COLLECTIBLES_READ_DETAIL);
    expect(l.checked).toBe(false);
    expect(l.risky).toBe(false);
    expect(model.lines.find((x) => x.requestID === 'r2')!.checked).toBe(true);
    expect(approvalKindForSheet(model)).not.toBe('careful');
  });
  test('with the balance line on the same sheet: two separate lines, both unticked', () => {
    const model = buildSheetModel({ originator: 'game.example', items: [balance(), line()] });
    expect(model.lines.map((x) => [x.text, x.checked])).toEqual([
      [BALANCE_READ_LINE, false],
      [COLLECTIBLES_READ_LINE, false],
    ]);
  });
  test('Allow without the tick grants nothing; ticking one never grants the other', () => {
    const model = buildSheetModel({ originator: 'game.example', items: [identity(), balance(), line()] });
    const view = sheetView(model, false, undefined, approvalKindForSheet(model));
    const none = sheetAnswer(model, 'allow', {}, true, view).decisions;
    expect(none['reconnect-collectibles-1']).toBe(false);
    expect(none.r2).toBe(true);
    const one = sheetAnswer(model, 'allow', { 'reconnect-collectibles-1': true }, true, view).decisions;
    expect(one['reconnect-collectibles-1']).toBe(true);
    expect(one['reconnect-balance-1']).toBe(false);
  });
  test('joined to an open sheet it is unticked too', () => {
    const model = buildSheetModel({ originator: 'game.example', items: [identity(), { ...line(), addedLive: true }] });
    expect(model.lines.find((x) => x.requestID === 'reconnect-collectibles-1')!.checked).toBe(false);
  });
  test('only a site that called gets the line: a site naming the protocol itself gets an ordinary key line', () => {
    const model = buildSheetModel({
      originator: 'game.example',
      items: [
        identity(),
        { requestID: 'r3', type: 'protocol', originator: 'game.example', protocolID: [1, 'collectibles read'] },
        { requestID: 'r4', type: 'basket', originator: 'game.example', basket: 'game items' },
      ],
    });
    expect(model.lines.map((l) => l.text)).not.toContain(COLLECTIBLES_READ_LINE);
  });
});

describe('getCollectiblesSummary: the background', () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  const count = (re: RegExp) => bg.match(re)?.length ?? 0;
  test('the line is made in one place, reached only from the two collectibles reads', () => {
    expect(count(/collectiblesRead: true/g)).toBe(1);
    // getCollectiblesSummary and a site's BRC-147 listOutputs of the ordinals basket (ordinalsBasketRead.ts).
    expect(count(/askCollectiblesRead\(/g)).toBe(2);
    expect(count(/collectiblesSummaryDeps\(\)/g)).toBe(1);
    expect(bg).toContain('runCollectiblesSummary(origin, collectiblesSummaryDeps()');
  });
  test('a site call takes its own path; our own pages are refused', () => {
    expect(bg).toContain('if (!isFromExtension && message?.action === COLLECTIBLES_SUMMARY_ACTION) {');
    expect(bg).toContain(
      "sendResponse({ type: COLLECTIBLES_SUMMARY_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });",
    );
  });
  test('Allow on the sheet carries the Remember expiry to the grant, as the balance line does', () => {
    expect(bg).toMatch(
      /if \(\s*isBalanceReadRequestId\(r\.requestID\) \|\|\s*isCollectiblesReadRequestId\(r\.requestID\) \|\|\s*isCollectibleProofRequestId\(r\.requestID\) \|\|\s*isMailReadRequestId\(r\.requestID\) \|\|\s*isContactsReadRequestId\(r\.requestID\) \|\|\s*isCallSessionRequestId\(r\.requestID\)\s*\)/,
    );
  });
  test('the reader lists the ordinals basket only, as the wallet itself, and reads the mirrored Quarantine', () => {
    const start = bg.indexOf('const collectiblesSources = async () => {');
    const deps = bg.slice(start, bg.indexOf('const revokeBalanceGrant', start));
    expect(deps).toContain('listOrdinals.execute(oneSat, { limit, offset })');
    expect(deps).toContain('readNftHoldMirror(balanceAccountId())');
    expect(deps).not.toMatch(/basket:\s/);
  });
  test('Disconnect revokes the collectibles grant too', () => {
    const start = bg.indexOf('const revokeBalanceGrant = async');
    const fn = bg.slice(start, bg.indexOf('};', start));
    expect(fn).toContain('COLLECTIBLES_READ_BASKET');
    expect(fn).toContain('collectiblesMemory.forget(');
  });
});
