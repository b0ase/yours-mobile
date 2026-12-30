import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import {
  GEO_URL,
  REGION_CACHE_KEY,
  REGION_CACHE_MS,
  REGION_GATE_ON,
  UK_COUNTRIES,
  __setRegionStatusForTests,
  buyCryptoAllowed,
  exchangeAllowed,
  exchangeShape,
  exchangeTabShown,
  isExchangeSite,
  gateView,
  getRegionStatus,
  isRestrictedStatus,
  isUkCountry,
  isUkRestricted,
  lookupCountry,
  marketAllowed,
  readRegionCache,
  resolveRegion,
  retryRegionCheck,
  startRegionCheck,
  statusForCountry,
  swapAllowed,
  writeRegionCache,
} from './region';
import { TAB_ORDER, routeFor, tabFor, visibleTabs } from '../tabs/tabs';
import { feedsFor } from '../feed/feeds';
import { BWALLET_GUIDE, UK_GUIDE_LINE, ukRestrictedGuide } from '../agent/guide';
import { parseInlineActions, regionActions } from '../agent/inlineActions';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NotInRegion, RegionGate } from './RegionGate';
import { PriceCell } from '../wallet/BuyBsv';
import { defaultDock, shownDockFor } from '../phone/dockModel';

/** In-memory Storage stand-in; `broken` throws on every call (private mode, blocked site data). */
const memStore = (broken = false) => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => {
      if (broken) throw new Error('blocked');
      return m.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (broken) throw new Error('blocked');
      m.set(k, v);
    },
  };
};

const jsonFetch = (body: unknown, ok = true) => {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(String(url));
    return { ok, json: async () => body } as Response;
  }) as unknown as typeof fetch;
  return { f, calls };
};

const NOW = 1_800_000_000_000;

describe('UK region gate: country → status', () => {
  test('GB and the Crown dependencies are UK; case and spaces do not matter', () => {
    expect(UK_COUNTRIES).toEqual(['GB', 'GG', 'JE', 'IM']);
    for (const c of ['GB', 'gb', ' GB ', 'GG', 'JE', 'IM']) {
      expect(isUkCountry(c)).toBe(true);
      expect(statusForCountry(c)).toBe('uk');
    }
  });
  test('other countries are allowed; IE and FR are not UK', () => {
    for (const c of ['US', 'IE', 'FR', 'DE', 'JP']) expect(statusForCountry(c)).toBe('allowed');
  });
  test('no country or a bad code is unknown (restricted)', () => {
    for (const c of [null, undefined, '', 'G', 'GBR', '12', 'XX1']) expect(statusForCountry(c)).toBe('unknown');
  });
  test('only a positive "not UK" answer unlocks (fail closed)', () => {
    expect(isRestrictedStatus('allowed')).toBe(false);
    for (const s of ['checking', 'uk', 'unknown'] as const) expect(isRestrictedStatus(s)).toBe(true);
  });
});

describe('UK region gate: lookup', () => {
  test('GB → restricted, cached for an hour', async () => {
    const st = memStore();
    const { f, calls } = jsonFetch({ country: 'GB' });
    expect(await resolveRegion({ fetchImpl: f, storage: st, now: NOW })).toEqual({ status: 'uk', country: 'GB' });
    expect(calls).toEqual([GEO_URL]);
    expect(JSON.parse(st.m.get(REGION_CACHE_KEY)!)).toEqual({ country: 'GB', at: NOW });
  });
  test('US → allowed', async () => {
    const { f } = jsonFetch({ country: 'US' });
    expect(await resolveRegion({ fetchImpl: f, storage: memStore(), now: NOW })).toEqual({
      status: 'allowed',
      country: 'US',
    });
  });
  test('fetch error → restricted (unknown), nothing cached', async () => {
    const st = memStore();
    const f = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await resolveRegion({ fetchImpl: f, storage: st, now: NOW })).toEqual({ status: 'unknown', country: null });
    expect(st.m.size).toBe(0);
  });
  test('HTTP error, a null country or a bad body → restricted (unknown)', async () => {
    for (const [body, ok] of [
      [{ country: 'US' }, false],
      [{ country: null }, true],
      [{}, true],
      [null, true],
      [{ country: 'USA' }, true],
    ] as const) {
      const st = memStore();
      const { f } = jsonFetch(body, ok);
      expect((await resolveRegion({ fetchImpl: f, storage: st, now: NOW })).status).toBe('unknown');
      expect(st.m.size).toBe(0);
    }
  });
  test('no answer within the timeout → restricted (unknown)', async () => {
    const hang = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const t0 = Date.now();
    expect(await lookupCountry(hang, 30)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect((await resolveRegion({ fetchImpl: hang, storage: memStore(), now: NOW, timeoutMs: 30 })).status).toBe(
      'unknown',
    );
  });
  test('a fresh cached answer is used without asking again', async () => {
    const st = memStore();
    writeRegionCache('US', st, NOW);
    const { f, calls } = jsonFetch({ country: 'GB' });
    expect(await resolveRegion({ fetchImpl: f, storage: st, now: NOW + REGION_CACHE_MS - 1 })).toEqual({
      status: 'allowed',
      country: 'US',
    });
    expect(calls).toHaveLength(0);
  });
  test('cache expiry: after an hour the endpoint is asked again', async () => {
    const st = memStore();
    writeRegionCache('US', st, NOW);
    expect(readRegionCache(st, NOW + REGION_CACHE_MS)).toBeNull();
    const { f, calls } = jsonFetch({ country: 'GB' });
    expect((await resolveRegion({ fetchImpl: f, storage: st, now: NOW + REGION_CACHE_MS })).status).toBe('uk');
    expect(calls).toHaveLength(1);
  });
  test('a cache entry from the future or a junk entry is ignored', () => {
    const st = memStore();
    st.setItem(REGION_CACHE_KEY, JSON.stringify({ country: 'US', at: NOW + 60_000 }));
    expect(readRegionCache(st, NOW)).toBeNull();
    st.setItem(REGION_CACHE_KEY, '{not json');
    expect(readRegionCache(st, NOW)).toBeNull();
    st.setItem(REGION_CACHE_KEY, JSON.stringify({ country: 'nope', at: NOW }));
    expect(readRegionCache(st, NOW)).toBeNull();
  });
  test('Retry (force) skips the cache', async () => {
    const st = memStore();
    writeRegionCache('US', st, NOW);
    const { f, calls } = jsonFetch({ country: 'JE' });
    expect((await resolveRegion({ fetchImpl: f, storage: st, now: NOW, force: true })).status).toBe('uk');
    expect(calls).toHaveLength(1);
  });
  test('blocked storage: still answers, never throws', async () => {
    const { f } = jsonFetch({ country: 'US' });
    expect((await resolveRegion({ fetchImpl: f, storage: memStore(true), now: NOW })).status).toBe('allowed');
    expect(readRegionCache(memStore(true), NOW)).toBeNull();
    expect(() => writeRegionCache('US', memStore(true), NOW)).not.toThrow();
  });
  test('asks our own endpoint, never a third-party IP service', () => {
    expect(GEO_URL).toBe('https://web.bwalletx.com/api/geo');
    const src = readFileSync(new URL('./region.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/ipapi|ipinfo|ip-api|geoip|ipify|cloudflare.*trace/i);
  });
});

describe('UK region gate: effective gates and routes', () => {
  test('this (bWalletX) test build has the gate on', () => expect(REGION_GATE_ON).toBe(true));
  test('market / swap / buy are open only after a "not UK" answer', () => {
    __setRegionStatusForTests('checking');
    expect([isUkRestricted(), marketAllowed(), swapAllowed(), buyCryptoAllowed()]).toEqual([true, false, false, false]);
    __setRegionStatusForTests('uk');
    expect([marketAllowed(), swapAllowed(), buyCryptoAllowed()]).toEqual([false, false, false]);
    __setRegionStatusForTests('unknown');
    expect([marketAllowed(), swapAllowed(), buyCryptoAllowed()]).toEqual([false, false, false]);
    __setRegionStatusForTests('allowed');
    expect([isUkRestricted(), marketAllowed(), swapAllowed(), buyCryptoAllowed()]).toEqual([false, true, true, true]);
    __setRegionStatusForTests('checking');
  });
  test('a guarded route shows the page only when allowed', () => {
    for (const kind of ['market', 'swap', 'buy'] as const) {
      expect(gateView(kind, 'allowed')).toBe('page');
      expect(gateView(kind, 'uk')).toBe('uk');
      expect(gateView(kind, 'unknown')).toBe('unknown');
      expect(gateView(kind, 'checking')).toBe('checking');
    }
  });
  test('Exchange shape: off in a build without it, full after a "not UK" answer, uk otherwise (fail closed)', () => {
    expect(exchangeShape('allowed')).toBe('full');
    for (const st of ['uk', 'unknown', 'checking'] as const) expect(exchangeShape(st)).toBe('uk');
    for (const st of ['allowed', 'uk', 'unknown', 'checking'] as const) {
      expect(exchangeShape(st, false)).toBe('off');
      expect(exchangeTabShown(exchangeShape(st))).toBe(true);
      expect(exchangeTabShown(exchangeShape(st, false))).toBe(false);
    }
    // Full trading still needs the "not UK" answer: the UK shape does not open marketAllowed / swap / buy.
    __setRegionStatusForTests('uk');
    expect([exchangeShape(), exchangeTabShown(), marketAllowed(), swapAllowed(), buyCryptoAllowed()]).toEqual([
      'uk',
      true,
      false,
      false,
      false,
    ]);
    __setRegionStatusForTests('checking');
  });
  test('a restricted visitor gets the Exchange tab and dock slot again (the UK shape is inside the page)', () => {
    const tab = exchangeTabShown(exchangeShape('uk'));
    expect(visibleTabs(tab)).toEqual(TAB_ORDER);
    expect(visibleTabs(tab)).toContain('market');
    expect(routeFor('market', tab)).toBe('/m/exchange');
    expect(shownDockFor(defaultDock(false), tab, false).some((i) => i.kind === 'screen' && i.id === 'exchange')).toBe(
      true,
    );
  });
  test('tabs: with no Exchange tab, Media in its slot (still five tabs) and market ids land on Wallet', () => {
    expect(visibleTabs(true)).toEqual(TAB_ORDER);
    expect(visibleTabs(false)).toEqual(TAB_ORDER.map((t) => (t === 'market' ? 'media' : t)));
    expect(visibleTabs(false)).toHaveLength(5);
    expect(visibleTabs(false)).not.toContain('market');
    expect(tabFor('market', false)).toBe('bsv');
    expect(routeFor('market', false)).toBe('/bsv-wallet');
    expect(tabFor('market', true)).toBe('market');
    expect(routeFor('market', true)).toBe('/m/exchange');
    // Defaults keep the build flag (storeBuild.test.ts relies on them).
    expect(routeFor('market')).toBe('/m/exchange');
  });
  test('Feed: no bExchange reel when restricted', () => {
    expect(feedsFor(true).some((f) => f.id === 'bexchange')).toBe(true);
    expect(feedsFor(false).some((f) => f.id === 'bexchange')).toBe(false);
  });
  test('Ask b: the restricted guide keeps the Market (UK shape) but has no way to Swap, Buy BSV or the Launchpad', () => {
    const uk = ukRestrictedGuide(BWALLET_GUIDE);
    expect(uk).toContain(UK_GUIDE_LINE);
    const rest = uk.replace(UK_GUIDE_LINE, '');
    for (const banned of [/Exchange \u203a/, /Launchpad/i, /Buy BSV/i, /Market: buy and sell/, /\btrade tokens\b/i])
      expect(rest).not.toMatch(banned);
    // The Market tab is back in every region (one bar: Wallet · Market · b · Feed · Chat); tokens are a directory.
    expect(rest).toContain('\u00b7 Market');
    expect(rest).toContain('Tokens are listed in a directory only.');
    // The rest of the guide is still there, and a non-UK visitor's guide is untouched.
    expect(rest).toContain('MAKING THINGS');
    expect(rest).toContain('- Contracts: Wallet › Mint › Contracts');
    expect(rest).toContain('List an app as a bApp');
    expect(BWALLET_GUIDE).toContain('Exchange \u203a Launchpad');
  });
  test('Ask b: no button to the Market for a restricted visitor; other buttons stay', () => {
    const { actions } = parseInlineActions('Here [[Market|/m/market]] [[Names|/m/names]]');
    expect(actions).toHaveLength(2);
    expect(regionActions(actions, true)).toEqual(actions);
    expect(regionActions(actions, false).map((x) => x.href)).toEqual(['/m/names']);
    expect(regionActions([{ label: 'Swap', href: '/m/exchange/swap' }], false)).toEqual([]);
  });
  test('exchangeAllowed: only a not-UK answer', () => {
    expect(exchangeAllowed('allowed')).toBe(true);
    for (const st of ['uk', 'unknown', 'checking'] as const) expect(exchangeAllowed(st)).toBe(false);
  });
  test('outside marketplaces and the launchpad are recognised; games and other sites are not', () => {
    for (const u of [
      'https://1sat.market/',
      'https://www.tokenblaster.lol',
      'https://www.tokenblaster.lol/launch?name=a',
    ])
      expect(isExchangeSite(u)).toBe(true);
    for (const u of ['https://www.tokenblaster.lol/arcade/terrornode', 'https://bchatx.com'])
      expect(isExchangeSite(u)).toBe(false);
  });
  const buyBsv = readFileSync(new URL('../wallet/BuyBsv.tsx', import.meta.url), 'utf8');
  test('rendered: a gated route shows the page only outside the UK; UK and unknown get the not-available screen', () => {
    const page = () =>
      renderToStaticMarkup(createElement(RegionGate, { kind: 'market', children: createElement('p', null, 'PAGE') }));
    const line = () => renderToStaticMarkup(createElement(NotInRegion));
    __setRegionStatusForTests('allowed');
    expect(page()).toBe('<p>PAGE</p>');
    expect(line()).toBe('');
    for (const st of ['uk', 'unknown'] as const) {
      __setRegionStatusForTests(st);
      for (const html of [page(), line()]) {
        // Unknown is closed too, but we don't say the person is in the UK.
        expect(html.includes('Not available in the UK')).toBe(st === 'uk');
        expect(html.includes('We couldn’t confirm where you are')).toBe(st === 'unknown');
        expect(html).not.toContain('PAGE');
        expect(html).not.toContain('href=');
        expect(html.includes('Retry')).toBe(st === 'unknown');
      }
    }
    // Where the place alone doesn't say what is missing, the line names it.
    const named = () => renderToStaticMarkup(createElement(NotInRegion, { what: 'Buying and swapping BSV' }));
    expect(named()).toContain('We couldn’t confirm where you are');
    expect(named()).not.toContain('Buying');
    __setRegionStatusForTests('uk');
    expect(named()).toContain('Buying and swapping BSV: not available in the UK');
    // Only what this build has: a store build has neither, so home shows no line at all (and the store check bans it).
    expect(buyBsv).toContain(
      '{(SWAP_ENABLED || BUY_CRYPTO_ENABLED) && <NotInRegion className="w-[92%] mb-2" what={HOME_GATED} />}',
    );
    __setRegionStatusForTests('checking');
    expect(page()).not.toContain('PAGE');
    expect(line()).toBe('');
  });
  test('the price tile is a button only where it opens the charts', () => {
    const cell = (onOpen?: () => void) => renderToStaticMarkup(createElement(PriceCell, { rate: 13.98, onOpen }));
    expect(cell(() => undefined)).toContain('<button');
    const plain = cell();
    expect(plain).toContain('$13.98');
    expect(plain).not.toMatch(/<button|role="button"|cursor-pointer|border/);
    expect(buyBsv).toContain('onOpen={chartsOk ? () => setPortfolioOpen(true) : undefined}');
  });
  test('every other entry point goes through the gate', () => {
    const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    for (const f of [
      '../onboarding/funnel/FunnelSheets.tsx',
      '../sell/SellSheet.tsx',
      '../sell/ListAfterMint.tsx',
      '../wallet/CardDesignPanels.tsx',
      '../tokens/TokenIdPanel.tsx',
      '../names/OpnsNameActions.tsx',
      '../wide/BappsDock.tsx',
      '../themeStore/StoreFront.tsx',
      '../BrowserPage.tsx',
      '../agent/AgentConversation.tsx',
      '../tabs/ChatPage.tsx',
      '../wallet/BalanceCarousel.tsx',
      '../../pages/BsvWallet.tsx',
    ])
      expect(src(f)).toMatch(/use(Market|Swap|BuyCrypto)Allowed\(\)/);
  });
});

describe('UK region gate: app-wide lookup', () => {
  test('one automatic lookup per run; after a failure only Retry asks again', async () => {
    const real = globalThis.fetch;
    let calls = 0;
    let answer: unknown = { country: 'US' };
    globalThis.fetch = (async () => {
      calls++;
      if (answer instanceof Error) throw answer;
      return { ok: true, json: async () => answer } as Response;
    }) as unknown as typeof fetch;
    try {
      __setRegionStatusForTests('checking');
      expect(await startRegionCheck()).toBe('allowed');
      expect(getRegionStatus()).toBe('allowed');
      expect(calls).toBe(1);
      answer = new Error('offline');
      expect(await retryRegionCheck()).toBe('unknown');
      expect(calls).toBe(2);
      expect(await startRegionCheck()).toBe('unknown');
      expect(calls).toBe(2);
      answer = { country: 'GB' };
      expect(await retryRegionCheck()).toBe('uk');
      expect(marketAllowed()).toBe(false);
    } finally {
      globalThis.fetch = real;
      __setRegionStatusForTests('checking');
    }
  });
});

describe('UK region gate: wiring', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('the Exchange and phone Exchange open in every region and pick their shape inside; Name stock, OpNS store go through RegionGate', () => {
    const routes = src('../tabs/MobileRoutes.tsx');
    expect(routes).toContain('const ExchangeRoute = () => (ExchangePage ? <ExchangePage /> : null);');
    expect(routes).toMatch(/\{ExchangePage && <Route path="exchange\/\*" element=\{<ExchangeRoute \/>\} \/>\}/);
    expect(src('../phone/pager.tsx')).toContain('return MarketPage ? <MarketPage /> : null;');
    expect(src('../exchange/ExchangePage.tsx')).toContain("const uk = useExchangeShape() === 'uk';");
    expect(src('../market/MarketPage.tsx')).toContain('const shape = useExchangeShape();');
    expect(routes).toMatch(/path="names\/store"\s*element=\{\s*<RegionGate kind="market">/);
    expect(src('../bmint/BmintPage.tsx')).toMatch(/path="store"\s*element=\{\s*<RegionGate kind="market">/);
    expect(src('../names/store/GuestNames.tsx')).toMatch(/<RegionGate kind="market">/);
    expect(src('../feed/FeedPage.tsx')).toMatch(/<RegionGate kind="market">\s*<Suspense fallback=\{null\}>\s*<BexReel/);
  });
  test('Swap, Buy BSV and price charts gate themselves, whoever mounts them', () => {
    expect(src('../swap/SwapLinkCard.tsx')).toMatch(/const view = gateView\('swap', useRegionStatus\(\)\)/);
    const buy = src('../wallet/BuyBsv.tsx');
    // The Get BSV sheet (?get=bsv): on-ramps only when allowed, otherwise the not-available line.
    expect(buy).toMatch(/const BuyBsvSheetImpl[\s\S]*?<NotInRegion[\s\S]*?\(buyOk \? PROVIDERS : \[\]\)\.map/);
    expect(buy).toMatch(/const swapOn = SWAP_ENABLED && swapOk &&/);
    expect(src('../wallet/PriceChart.tsx')).toMatch(/return useChartsAllowed\(\) \? <BsvPriceChartImpl/);
  });
  test('the web banner hides Swap / Buy until the region check allows them', () => {
    const css = src('../../web/web.css');
    expect(css).toMatch(/html:not\(\[data-bw-swap\]\) \.bwallet-web-banner__link\[data-bw-banner='swap'\]/);
    expect(css).toMatch(/html:not\(\[data-bw-buy\]\) \.bwallet-web-banner__link\[data-bw-banner='buy'\]/);
    const banner = src('../../web/BannerActions.tsx');
    expect(banner).toContain("if (a === 'swap' && SWAP_ENABLED && swapAllowed())");
    expect(banner).toContain("if (a === 'buy' && BUY_CRYPTO_ENABLED && buyCryptoAllowed())");
  });
  test('the bottom bar, phone dock, Desktop sidebar and tab routing use the Exchange tab gate (every region)', () => {
    const bar = src('../tabs/BottomMenu.tsx');
    expect(bar).toContain('const market = useExchangeTab();');
    expect(bar).toMatch(/const shown = visibleTabs\(market\);/);
    expect(src('../phone/PhoneShell.tsx')).toContain('const marketOk = useExchangeTab();');
    const wide = src('../wide/WideShell.tsx');
    expect(wide).toContain('const market = useExchangeTab();');
    expect(wide).toContain('hidden: !MARKET_PAGE_ENABLED || !market');
    expect(src('../tabs/useBottomMenu.tsx')).toContain('routeFor(context.selected, exchangeTabShown())');
  });
});

describe('UK region gate: store builds', () => {
  const storeEval = (expr: string, env: Record<string, string>) => {
    const r = Bun.spawnSync(
      ['bun', '-e', `const g = await import('./src/mobile/region/region.ts'); console.log(JSON.stringify(${expr}));`],
      { env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env } },
    );
    return JSON.parse(r.stdout.toString());
  };
  test('store builds ask too (one app): the Market shows with the UK shape; Market trading, Swap and Buy BSV stay shut', () => {
    for (const env of [{ VITE_STORE_BUILD: '1' }, { VITE_CHANNEL: 'ios-store' }, { VITE_CHANNEL: 'android-play' }]) {
      const r = storeEval(
        '{ on: g.REGION_GATE_ON, url: g.GEO_URL, m: g.marketAllowed(), s: g.swapAllowed(), b: g.buyCryptoAllowed(), shape: [g.exchangeShape("allowed"), g.exchangeShape("uk")], tab: g.exchangeTabShown() }',
        env,
      );
      // The Market page is in every build (MARKET_PAGE_ENABLED), so the region shape applies in store builds too.
      // marketAllowed / swap / buy keep their store-literal flags (still off in store builds).
      expect(r).toEqual({
        on: true,
        url: 'https://web.bwalletx.com/api/geo',
        m: false,
        s: false,
        b: false,
        shape: ['full', 'uk'],
        tab: true,
      });
    }
  });
});
