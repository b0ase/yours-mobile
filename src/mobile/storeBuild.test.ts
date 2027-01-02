import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import {
  BUY_CRYPTO_ENABLED,
  ENVELOPES_ENABLED,
  PAID_FEATURES_ENABLED,
  buyCryptoEnabled,
  STORE_BUILD,
  agentModeFor,
  bcorpFeeAddress,
  marketFiltersFor,
  marketTradingEnabled,
  marketLabel,
  isBWalletX,
  APP_NAME,
  mintChoicesFor,
  ownerAppsFor,
  paidFeaturesEnabled,
  storeBannedWord,
  tokenRoomsEnabled,
  walletKindsFor,
} from './storeBuild';
import { parseAgentPrefs } from './agent/agentPrefs';

const KINDS = [
  ['tokens', 'Tokens'],
  ['nfts', 'NFTs'],
  ['tickets', 'Tickets'],
  ['shares', 'Shares'],
] as const;
const FILTERS = [
  ['all', 'All tokens', true],
  ['bapps', 'bApps', true],
  ['tickets', 'Tickets', true],
] as const;

describe('storeBuild', () => {
  test('store build leaves out the TokenBlaster app tile', () => {
    const apps = [{ name: 'TokenBlaster' }, { name: 'bMusic' }];
    expect(ownerAppsFor(apps, true).map((a) => a.name)).toEqual(['bMusic']);
    expect(ownerAppsFor(apps, false)).toHaveLength(2);
  });
  test('default (test) build is not a store build', () => {
    expect(STORE_BUILD).toBe(false);
    // The live default leaves paid mode alone.
    expect(parseAgentPrefs({ mode: 'paid' }).mode).toBe('paid');
  });

  test('b agent: own key only in a store build', () => {
    expect(agentModeFor('paid', true)).toBe('own');
    expect(agentModeFor('own', true)).toBe('own');
    expect(agentModeFor('paid', false)).toBe('paid');
  });

  test('no bCorp fee address in a store build', () => {
    expect(bcorpFeeAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpyT', true)).toBe('');
    expect(bcorpFeeAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpyT', false)).toBe('1BoatSLRHtKNngkdXEeobR76b53LETtpyT');
  });

  test('wallet kinds: no Tickets / Shares in a store build', () => {
    expect(walletKindsFor(KINDS, true).map((k) => k[0])).toEqual(['tokens', 'nfts']);
    expect(walletKindsFor(KINDS, false).map((k) => k[0])).toEqual(['tokens', 'nfts', 'tickets', 'shares']);
  });

  test('market filters: no bApps / Tickets in a store build', () => {
    expect(marketFiltersFor(FILTERS, true).map((f) => f[0])).toEqual(['all', 'bapps']);
    expect(marketFiltersFor(FILTERS, false)).toHaveLength(3);
  });

  test('trading, token rooms, paid features and mint choices', () => {
    expect(marketTradingEnabled(true)).toBe(false);
    expect(marketTradingEnabled(false)).toBe(true);
    expect(tokenRoomsEnabled(true)).toBe(false);
    expect(tokenRoomsEnabled(false)).toBe(true);
    expect(paidFeaturesEnabled(true)).toBe(false);
    expect(paidFeaturesEnabled(false)).toBe(true);
    // S8 (CTO + CEO, 16 Nov 2026): no fungible token minting in a store build.
    expect(mintChoicesFor(true)).toEqual(['media']);
    expect(mintChoicesFor(false)).toEqual(['ticket', 'token', 'media']);
  });

  test('bWalletX branding outside the store build', () => {
    expect(isBWalletX(true)).toBe(false);
    expect(isBWalletX(false)).toBe(true);
    // The name itself is a literal build constant now (storeGatesA9.test.ts checks it in every env).
    expect(APP_NAME).toBe('bWalletX');
  });
  test('marketLabel: Market in every build (RB, 9 Dec 2026)', () => {
    expect(marketLabel()).toBe('Market');
  });
});

describe('store build: no buying, no personal token, no bWalletX text', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

  test('buying crypto (Buy BSV, Get BSV, Get MNEE) is bWalletX only', () => {
    expect(buyCryptoEnabled(true)).toBe(false);
    expect(buyCryptoEnabled(false)).toBe(true);
    // The JSX constants match the functions for this build.
    expect(BUY_CRYPTO_ENABLED).toBe(buyCryptoEnabled());
    expect(PAID_FEATURES_ENABLED).toBe(paidFeaturesEnabled());
    const wallet = src('../pages/BsvWallet.tsx');
    // Store parity: both editions show the same top row; the bar itself swaps Buy BSV for Receive.
    expect(wallet).toMatch(/<BsvPriceBar/);
    expect(wallet).not.toMatch(/BsvHistoryBar/);
    expect(wallet).toMatch(/BUY_CRYPTO_ENABLED && \(\s*<BuyBsvButton/);
    expect(wallet).toContain('bsvBalance === 0 && BUY_CRYPTO_ENABLED');
    expect(wallet).toContain('BUY_CRYPTO_ENABLED && getBsvOpen &&');
    expect(wallet).toMatch(/BUY_CRYPTO_ENABLED && <Show when=\{!isProcessing && pageState === 'getMNEE'\}>/);
    expect(wallet).toContain('onGetMneeClick={BUY_CRYPTO_ENABLED ?');
  });

  test('envelopes (#87) and the game room balance card (#101) are bWalletX only', () => {
    expect(ENVELOPES_ENABLED).toBe(!STORE_BUILD);
    const bg = src('../background.ts');
    // A site asking for a spending authorization in a store build is refused, never approved.
    expect(bg).toMatch(/if \(!ENVELOPES_ENABLED\) return reply\(\{ success: false, error: 'Not supported' \}\);/);
    expect(bg).toContain(
      "if (!ENVELOPES_ENABLED) {\n        sendResponse({ type: message.action, success: false, error: 'Not supported' });",
    );
    expect(src('../initWallet.ts')).toMatch(/: ENVELOPES_ENABLED\s*\? guardEnvelopes\(/);
    expect(src('../pages/Settings.tsx')).toContain("ENVELOPES_ENABLED && page === 'envelopes'");
    expect(src('../prompt-tab.tsx')).toContain('ENVELOPES_ENABLED && screen.payload.envelope');
    expect(src('./tabs/ChatPage.tsx')).toContain('{!STORE_BUILD && <SiteRoomBalance');
  });

  // Owner, 26 Oct 2026: the launcher left Choose your handle (PersonalTokenLauncher, "Launch your tokens" card).
  test('the token + room launcher needs paid features, and is not in Choose your handle', () => {
    expect(src('./names/PersonalTokenLauncher.tsx')).toMatch(
      /PAID_FEATURES_ENABLED \? \(\s*<div[\s\S]*?Your token \+ room/,
    );
    expect(src('./names/HandleFlow.tsx')).not.toContain('Your token + room');
    expect(src('./names/HandleOnboarding.tsx')).toMatch(/hasName && PAID_FEATURES_ENABLED && !hasRoom/);
  });

  test('store-reachable screens take the app name from APP_NAME, not a literal bWalletX', () => {
    for (const f of [
      './names/PasswordFields.tsx',
      './onboardingError.ts',
      './settings/ChangePassword.tsx',
      './backup/BackupStep.tsx',
      './bappFrame/BappFrameHost.tsx',
      './tokens/TokenIconHeader.tsx',
      './tabs/ChatPage.tsx',
      './tabs/RoomSheets.tsx',
      './wallet/BuyBsv.tsx',
      './strategies/strategyNft.ts',
      './contracts/contractNft.ts',
    ]) {
      const code = src(f)
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(l))
        .join('\n');
      expect([f, /bWalletX/.test(code)]).toEqual([f, false]);
    }
  });
});

describe('TOKENBLASTER_ENABLED: tokenblaster.lol data and the 1Sat Ordnance 3D catalogue are bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { TOKENBLASTER_ENABLED } = await import('./storeBuild');
    expect(TOKENBLASTER_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'TOKENBLASTER_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the TokenBlaster tile and Home addition are data only behind the flag', () => {
    expect(src('./ownerApps.ts')).toContain('...(TOKENBLASTER_ENABLED ? TOKENBLASTER_APPS : [])');
    expect(src('./ownerAppsX.store.ts')).not.toContain('TokenBlaster');
    expect(src('../../vite.config.mobile.ts')).toContain("'src/mobile/ownerAppsX.store.ts'");
    const b = src('./BrowserPage.tsx');
    expect(b).toContain("...(TOKENBLASTER_ENABLED ? ['TERRORNODE'] : [])");
    expect(b).toMatch(/HOME_ADDITIONS[^=]*= TOKENBLASTER_ENABLED\s*\?/);
    // The TERRORNODE hero: behind the flag, and swapped for an empty stand-in in a store build.
    expect(b.match(/TOKENBLASTER_ENABLED && <TerrornodeHero /g)?.length).toBe(2);
    expect(src('../../vite.config.mobile.ts')).toContain("'src/mobile/games/TerrornodeHeroX.store.tsx'");
    expect(src('./games/TerrornodeHeroX.store.tsx')).not.toMatch(/tokenblaster|webp/i);
    expect(src('./feed/feeds.ts')).toContain(
      "...(TOKENBLASTER_ENABLED ? ([['tokenblaster', 'TokenBlaster']] as Entry[]) : [])",
    );
  });
  test('no static import of the Ordnance catalogue outside three3d/', () => {
    for (const f of ['./market/MarketPage.tsx', './media/MediaSection.tsx']) {
      const s = src(f);
      expect(s).not.toMatch(/^import (?!type )[^;]*from '\.\.\/three3d\/(ordnance|OrdnanceGrid|Cabinet)';/m);
      expect(s).toContain('TOKENBLASTER_ENABLED');
    }
    expect(src('./market/MarketPage.tsx')).toContain('...(TRADING && TOKENBLASTER_ENABLED');
  });
});

describe('HOLDER_DROP_ENABLED: Airdrop to holders is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { HOLDER_DROP_ENABLED } = await import('./storeBuild');
    expect(HOLDER_DROP_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'HOLDER_DROP_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the sheet is only a lazy import behind the flag', () => {
    const v = src('../components/SendBsv21View.tsx');
    expect(v).not.toMatch(/^import [^;]*holderDrop\//m);
    expect(v).toMatch(/HOLDER_DROP_ENABLED\s*\?\s*lazy\(\(\) => import\('\.\.\/mobile\/holderDrop\/HolderDropSheet'\)/);
  });
});

describe('BPOSITIVE_ENABLED: bPositive is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { BPOSITIVE_ENABLED } = await import('./storeBuild');
    expect(BPOSITIVE_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'BPOSITIVE_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the page is only a lazy import behind the flag, and the tile sits behind the literal env check', () => {
    const r = src('./tabs/MobileRoutes.tsx');
    expect(r).not.toMatch(/^import [^;]*bpositive\//m);
    expect(r).toMatch(/BPOSITIVE_ENABLED \? lazy\(\(\) => import\('\.\.\/bpositive\/BPositivePage'\)\)/);
    const b = src('./bapps.ts');
    const at = b.indexOf("name: 'bPositiveX'");
    expect(at).toBeGreaterThan(0);
    expect(b.lastIndexOf("import.meta.env.VITE_CHANNEL === 'android-play'", at)).toBeGreaterThan(
      b.lastIndexOf("name: '", at - 1),
    );
  });
});

describe('pots and subscriptions: pots + person standing orders everywhere, services and billing bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('pots and standing orders are on in both builds', async () => {
    const { potsEnabled, standingOrdersEnabled } = await import('./storeBuild');
    expect(potsEnabled(true)).toBe(true);
    expect(potsEnabled(false)).toBe(true);
    expect(standingOrdersEnabled(true)).toBe(true);
    expect(standingOrdersEnabled(false)).toBe(true);
  });
  test('service subscriptions and billing are off in a store build', async () => {
    const { subscriptionsEnabled, billingAllowed } = await import('./storeBuild');
    expect(subscriptionsEnabled(true)).toBe(false);
    expect(subscriptionsEnabled(false)).toBe(true);
    expect(billingAllowed(true)).toBe(false);
    expect(billingAllowed(false)).toBe(true);
  });
  test('SUBSCRIPTIONS_ENABLED / BILLING_ENABLED are the inverse of STORE_BUILD, from the same literal env', async () => {
    const { SUBSCRIPTIONS_ENABLED, BILLING_ENABLED } = await import('./storeBuild');
    expect(SUBSCRIPTIONS_ENABLED).toBe(!STORE_BUILD);
    expect(BILLING_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'SUBSCRIPTIONS_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
    expect(cond(s, 'BILLING_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('B_SUBSCRIBE_ENABLED (Subscribe to b, b credits) is the inverse of STORE_BUILD, from the same literal env', async () => {
    const { B_SUBSCRIBE_ENABLED } = await import('./storeBuild');
    expect(B_SUBSCRIBE_ENABLED).toBe(!STORE_BUILD);
    expect(cond(src('./storeBuild.ts'), 'B_SUBSCRIBE_ENABLED')).toBe(cond(src('./storeBuild.ts'), 'STORE_BUILD'));
  });
  test('own-service payees are data only behind SUBSCRIPTIONS_ENABLED', () => {
    expect(src('./pots/pots.ts')).toMatch(/ownServicePayees[^=]*=[^=]*=>\s*SUBSCRIPTIONS_ENABLED\s*\?/);
  });
});

/** The store-edition wording, read from a fresh process with the store env (STORE_BUILD is fixed at import). */
describe('store edition text', () => {
  const read = (env: Record<string, string>) => {
    const code =
      "const m = await import('./src/mobile/storeBuild.ts'); console.log(JSON.stringify({ banner: m.handleCardText(false), named: m.handleCardText(true), tokens: m.MY_TOKENS_DESC, note: m.MY_TOKENS_NOTE, agent: m.B_AGENT_DESC, subs: m.SUBSCRIPTIONS_DESC, pots: m.POTS_INTRO, pot: m.POT_NAME_PLACEHOLDER, name: m.APP_NAME, security: m.SECURITY_ISSUE_DESC }));";
    const r = Bun.spawnSync(['bun', '-e', code], {
      env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
    });
    return JSON.parse(r.stdout.toString()) as Record<string, string>;
  };
  test('store build: no chat rooms, token rooms, paid b agent or app subscriptions', () => {
    const t = read({ VITE_STORE_BUILD: '1' });
    expect(t.name).toBe('bWallet');
    expect(t.banner).toBe('A free handle people can pay.');
    expect(t.named).toBe('A free handle people can pay.');
    expect(t.agent).toBe('Use your own AI key');
    expect(t.tokens).not.toMatch(/room/i);
    expect(t.note).not.toMatch(/room/i);
    expect(t.subs).toBe('Regular payments to people, from pots you fill');
    expect(t.pots).not.toMatch(/subscri/i);
    expect(t.pot).not.toMatch(/bChat/);
    // Settings › Help & safety: no "rewards" (STORE_BANNED_WORDS), still names b-Aware.
    expect(t.security).toBe('b-Aware: responsible disclosure');
    expect(storeBannedWord(t.security)).toBeNull();
    expect(Object.values(t).join(' ')).not.toMatch(/chat room|bWalletX|paid for|\$1|Buy BSV|trad/i);
  });
  test('ios-store channel gets the same text', () => {
    expect(read({ VITE_CHANNEL: 'ios-store' }).agent).toBe('Use your own AI key');
  });
  test('bWalletX wording is unchanged', () => {
    const t = read({});
    expect(t.name).toBe('bWalletX');
    expect(t.banner).toBe('A free handle people can pay, plus your own chat room.');
    expect(t.agent).toBe('b, or use your own AI key');
    expect(t.tokens).toContain('list the ones 1Sat');
    expect(t.security).toBe('b-Aware: responsible disclosure, rewards paid in BSV');
  });
  test('Settings › Help & safety reads its b-Aware line from SECURITY_ISSUE_DESC', () => {
    const s = readFileSync(new URL('./settings/FeedSettings.tsx', import.meta.url), 'utf8');
    expect(s).toContain('description={SECURITY_ISSUE_DESC}');
    expect(s).not.toContain('rewards paid in BSV');
  });
});

/** The Market in a store build: the page since one app (RB, 9 Dec 2026); trading around it still off (App Review 3.1.5(iii), 7 Oct 2026). */
describe('store build: the Market page, browse-only (one app, 9 Dec 2026); trading around it stays off', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const storeEval = (expr: string, env: Record<string, string> = { VITE_STORE_BUILD: '1' }) => {
    const r = Bun.spawnSync(
      [
        'bun',
        '-e',
        `const s = await import('./src/mobile/storeBuild.ts'); const t = await import('./src/mobile/tabs/tabs.ts'); console.log(JSON.stringify(${expr}));`,
      ],
      {
        env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
      },
    );
    return JSON.parse(r.stdout.toString());
  };
  test('MARKET_ENABLED is the inverse of STORE_BUILD, from the same literal env', async () => {
    const { MARKET_ENABLED } = await import('./storeBuild');
    expect(MARKET_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'MARKET_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('Swap: SWAP_ENABLED mirrors MARKET_ENABLED; the balance header always has the price line; Swap is only the ChangeNOW link card (dropped in the store edition)', async () => {
    const { SWAP_ENABLED } = await import('./storeBuild');
    expect(SWAP_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'SWAP_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
    expect(storeEval('s.SWAP_ENABLED')).toBe(false);
    expect(storeEval('s.SWAP_ENABLED', { VITE_CHANNEL: 'android-play' })).toBe(false);
    expect(storeEval('s.SWAP_ENABLED', {})).toBe(true);
    const bar = src('./wallet/BuyBsv.tsx');
    expect(bar).toMatch(/const SwapLinkCard = SWAP_ENABLED \? lazy\(/);
    expect(bar).not.toMatch(/SwapFlow|SwapPromo|useSwapWatcher/);
    expect(bar).not.toMatch(/SwapCell/);
    // Top row restored (19 Oct 2026): price tile (opens Portfolio, or nothing where charts are off) · Buy BSV · History.
    expect(bar).toMatch(
      /<div className="bw-toprow[^"]*">\s*<PriceCell\s+rate=\{rate\}\s+onOpen=\{chartsOk \? \(\) => setPortfolioOpen\(true\) : undefined\}/,
    );
    expect(bar).toMatch(/<HistoryButton className=\{CELL\} \/>/);
    expect(bar).toMatch(/import\('..\/portfolio\/PortfolioScreen'\)/);
    // All cards | Swap row (15 Oct 2026): Swap only when swapOn; All cards only with the balance cards (bWalletX).
    expect(bar).toMatch(/const swapOn = SWAP_ENABLED && swapOk && !!SwapLinkCard;/);
    expect(bar).toMatch(/swapRowButtons\(swapOn, false\)/);
    // Permanent card (owner, 10 Oct 2026): no × and no dismissed flag, so nobody is left without a swap entry.
    const card = src('./swap/SwapLinkCard.tsx');
    expect(card).not.toMatch(/Hide the swap card|setDismissed|localStorage/);
    expect(bar).not.toMatch(/swapPromoDismissed/);
    const w = readFileSync(new URL('../pages/BsvWallet.tsx', import.meta.url), 'utf8');
    expect(w).not.toMatch(/BsvHistoryBar/);
    expect(bar).toMatch(/BUY_CRYPTO_ENABLED \? 'Buy BSV' : 'Receive'/);
    expect(bar).toMatch(/BUY_CRYPTO_ENABLED && open && \(/);
  });
  test('store tabs (one app, RB 9 Dec 2026): the same Market tab as bWalletX; trading around it stays off', () => {
    const t = storeEval(
      '{ order: t.TAB_ORDER, tab: t.tabFor("market"), route: t.routeFor("market"), m: s.MARKET_ENABLED, page: s.MARKET_PAGE_ENABLED, trade: s.marketTradingEnabled() }',
    );
    expect(t.page).toBe(true);
    expect(t.m).toBe(false);
    expect(t.trade).toBe(false);
    expect(t.order).toEqual(['bsv', 'market', 'askb', 'feed', 'chat']);
    expect(t.tab).toBe('market');
    expect(t.route).toBe('/m/exchange');
    expect(storeEval('t.TAB_ORDER', { VITE_CHANNEL: 'ios-store' })).toContain('market');
    expect(storeEval('t.TAB_ORDER', { VITE_CHANNEL: 'android-play' })).toContain('market');
  });
  test('bWalletX keeps the Exchange tab', () => {
    const t = storeEval('{ order: t.TAB_ORDER, route: t.routeFor("market") }', {});
    expect(t.order).toContain('market');
    expect(t.route).toBe('/m/exchange');
  });
  test('the Market route and its chunk are behind MARKET_PAGE_ENABLED (on in every build)', () => {
    const r = src('./tabs/MobileRoutes.tsx');
    expect(r).toMatch(/const ExchangePage = MARKET_PAGE_ENABLED \? lazy\(/);
    expect(r).toMatch(/\{ExchangePage && <Route path="exchange\/\*"/);
    expect(r).toMatch(/\{ExchangePage && <Route path="market\/\*"/);
  });
  test('Buy / Get PNEEs / Back PNEEs entry points are behind MARKET_ENABLED', () => {
    expect(src('./chat/OpenTokenRoomButton.tsx')).toMatch(/if \(!id \|\| !MARKET_ENABLED\) return null/);
    expect(src('./wallet/FriendToken.tsx')).toMatch(/!MARKET_ENABLED \? null/);
    const cards = src('./wallet/DefaultTokenCards.tsx');
    expect(cards).toMatch(/PNEE_TOKEN_ID && MARKET_ENABLED/);
    expect(cards).toMatch(/MARKET_ENABLED\s*\?\s*\{ label: BACK_PNEE_LABEL/);
    expect(src('./locks/LockScreen.tsx')).toMatch(/MARKET_ENABLED && backPnee === 'card' && \(\s*<BackPneeSheet/);
    expect(src('./radarApps.ts')).toMatch(/const BUY_APPS[^=]*= MARKET_ENABLED\s*\?/);
  });
  test('Apps tab: no exchange / swap tiles or market / on-ramp groups in a store build', async () => {
    const { appsTileShown, radarGroupShown } = await import('./storeBuild');
    expect(appsTileShown('bExchange', true)).toBe(false);
    expect(appsTileShown('bChat', true)).toBe(true);
    expect(appsTileShown('bExchange', false)).toBe(true);
    expect(radarGroupShown('market', true)).toBe(false);
    expect(radarGroupShown('buy', true)).toBe(false);
    expect(radarGroupShown('social', true)).toBe(true);
    expect(radarGroupShown('market', false)).toBe(true);
  });
  const appsEval = (expr: string, env: Record<string, string> = { VITE_STORE_BUILD: '1' }) => {
    const r = Bun.spawnSync(
      [
        'bun',
        '-e',
        `const b = await import('./src/mobile/bapps.ts'); const r = await import('./src/mobile/radarApps.ts'); console.log(JSON.stringify(${expr}));`,
      ],
      { env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env } },
    );
    return JSON.parse(r.stdout.toString());
  };
  const APPS_EXPR =
    '{ bapps: b.BAPPS.map((a) => a.name), groups: r.RADAR_GROUPS.map((g) => g.id), radar: r.RADAR_APPS.filter((a) => a.group === "market" || a.group === "buy").length }';
  test('store build: bExchange, the market group and its apps are not in the data at all', () => {
    for (const env of [{ VITE_STORE_BUILD: '1' }, { VITE_CHANNEL: 'ios-store' }, { VITE_CHANNEL: 'android-play' }]) {
      const a = appsEval(APPS_EXPR, env);
      expect(a.bapps).not.toContain('bExchange');
      expect(a.bapps).toContain('bMaps');
      expect(a.groups).not.toContain('market');
      expect(a.groups).toContain('social');
      expect(a.radar).toBe(0);
    }
  });
  test('bWalletX keeps bExchange and Markets & collectibles', () => {
    const a = appsEval(APPS_EXPR, {});
    expect(a.bapps).toContain('bExchange');
    expect(a.groups).toContain('market');
    expect(a.radar).toBeGreaterThan(10);
  });
  test('the exchange data lives in exchangeAppsX.ts: MARKET_ENABLED-gated, swapped for an empty file in store builds', () => {
    const x = src('./exchangeAppsX.ts');
    expect(x).toMatch(/EXCHANGE_BAPPS[^=]*= MARKET_ENABLED\s*\?/);
    expect(x).toMatch(/MARKET_APPS[^=]*= MARKET_ENABLED\s*\?/);
    expect(x).toContain("bappIconUrl('bexchange')");
    const st = src('./exchangeAppsX.store.ts');
    expect(st).not.toMatch(/bExchange|bexchange|Markets|\.png/);
    expect(st).toContain('EXCHANGE_BAPPS: BApp[] = []');
    expect(st).toContain("MARKET_APPS: Omit<RadarApp, 'source'>[] = []");
    const v = readFileSync(new URL('../../vite.config.mobile.ts', import.meta.url), 'utf8');
    expect(v).toMatch(
      /MOBILE_SWAPS\[resolve\(__dirname, 'src\/mobile\/exchangeAppsX\.ts'\)\] = resolve\(\s*__dirname,\s*'src\/mobile\/exchangeAppsX\.store\.ts'/,
    );
    // Nothing else imports the bExchange icon or holds a 'market' tile.
    expect(src('./bapps.ts')).not.toMatch(/bexchange|name: 'bExchange'/);
    const r = src('./radarApps.ts');
    expect(r).not.toContain("group: 'market'");
    expect(r).toMatch(
      /\.\.\.\(MARKET_ENABLED \? \[\{ id: 'market' as const, label: 'Markets & collectibles' \}\] : \[\]\)/,
    );
  });
  test('the inherited Ordinals › List ("Global orderbook") view is behind MARKET_ENABLED', () => {
    const v = readFileSync(new URL('../../vite.config.mobile.ts', import.meta.url), 'utf8');
    expect(v).toContain("['  const listView = (', '  const listView = MARKET_ENABLED && (']");
  });
});

describe('phone layout store gates', () => {
  test('Exchange (Market) screen: in every build since one app (9 Dec 2026); Games still hidden in a store build', async () => {
    const { screenShown, screensFor, dockItemsFor, peopleSellingEnabled } = await import('./storeBuild');
    expect(screenShown('exchange', false)).toBe(true);
    expect(screenShown('exchange', true)).toBe(true);
    expect(screenShown('games', true)).toBe(false);
    expect(screenShown('wallet', true)).toBe(true);
    const s = [{ id: 'wallet' }, { id: 'exchange' }, { id: 'games' }, { id: 'feed' }];
    expect(screensFor(s, true).map((x) => x.id)).toEqual(['wallet', 'exchange', 'feed']);
    expect(screensFor(s, false)).toHaveLength(4);
    const items = [
      { kind: 'screen', id: 'games' },
      { kind: 'screen', id: 'exchange' },
      { kind: 'action', id: 'sendReceive' },
      { kind: 'screen', id: 'chat' },
    ];
    expect(dockItemsFor(items, true)).toEqual([
      { kind: 'screen', id: 'exchange' },
      { kind: 'action', id: 'sendReceive' },
      { kind: 'screen', id: 'chat' },
    ]);
    expect(dockItemsFor(items, false)).toHaveLength(4);
    expect(peopleSellingEnabled(true)).toBe(false);
    expect(peopleSellingEnabled(false)).toBe(true);
  });

  test('the phone layout is on unless classic is chosen; explicit choices are kept', async () => {
    const { phoneLayoutOn, setPhoneLayout, PHONE_LAYOUT_KEY } = await import('./phone/flag');
    const g = globalThis as Record<string, unknown>;
    const had = { localStorage: g.localStorage, window: g.window };
    const store = new Map<string, string>();
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    g.window ??= { dispatchEvent: () => true };
    try {
      expect(phoneLayoutOn()).toBe(true);
      store.set(PHONE_LAYOUT_KEY, '1');
      expect(phoneLayoutOn()).toBe(true);
      store.set(PHONE_LAYOUT_KEY, '0');
      expect(phoneLayoutOn()).toBe(false);
      setPhoneLayout(true);
      expect(store.get(PHONE_LAYOUT_KEY)).toBe('1');
      setPhoneLayout(false);
      expect(store.get(PHONE_LAYOUT_KEY)).toBe('0');
    } finally {
      g.localStorage = had.localStorage;
      g.window = had.window;
    }
  });
});

describe('BSPACES_ENABLED: full bSpaces (token rooms, paid entry) is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { BSPACES_ENABLED } = await import('./storeBuild');
    expect(BSPACES_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'BSPACES_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the tile, the route and the in-room banner sit behind the flag', () => {
    expect(src('./BrowserPage.tsx')).toContain(
      'BSPACES_ENABLED ? [AGENT_TILE, BPICS_TILE, BSPACES_TILE] : [AGENT_TILE, BPICS_TILE]',
    );
    expect(src('./tabs/MobileRoutes.tsx')).toContain(
      "BSPACES_ENABLED ? lazy(() => import('../spaces/SpacesPage')) : null",
    );
    // The in-room banner: bWalletX in every room; the store edition only in open rooms (free Spaces).
    expect(src('./tabs/ChatPage.tsx')).toMatch(
      /\(BSPACES_ENABLED \|\| roomSpacesAllowed\(room\)\) && \(\s*<LiveBanner/,
    );
    // Paid entry stays bWalletX only.
    expect(src('./spaces/LiveBanner.tsx')).toContain("BSPACES_ENABLED ? lazy(() => import('./DoorKeeper')");
    // The Chat tab's Spaces filter: chips and list both behind the flag.
    expect(src('./tabs/ChatPage.tsx').match(/BSPACES_ENABLED && ROOMS && handle && rooms/g)?.length).toBe(2);
  });
});

describe('PAID_CALLS_ENABLED: bPhone paid calls are bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { PAID_CALLS_ENABLED, paidCallsEnabled } = await import('./storeBuild');
    expect(PAID_CALLS_ENABLED).toBe(!STORE_BUILD);
    expect(paidCallsEnabled(true)).toBe(false);
    expect(paidCallsEnabled(false)).toBe(true);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'PAID_CALLS_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the bPhone tabs, the quote and the pay loop sit behind the flag', () => {
    expect(src('./calls/CallsList.tsx')).toContain(
      "PAID_CALLS_ENABLED ? lazy(() => import('./BPhoneSettings')) : null",
    );
    expect(src('./calls/CallsList.tsx')).toContain("PAID_CALLS_ENABLED ? lazy(() => import('./Directory')) : null");
    expect(src('./calls/CallsList.tsx')).toContain('phoneTabsFor(PAID_CALLS_ENABLED)');
    // The yellow bPhone card, the directory fetch and Services in search are bWalletX only.
    expect(src('./calls/CallsList.tsx')).toContain('{PAID_CALLS_ENABLED && <BPhoneCard');
    expect(src('./calls/CallsList.tsx')).toContain('if (!PAID_CALLS_ENABLED) return;');
    expect(src('./calls/CallsList.tsx')).toContain('services: PAID_CALLS_ENABLED ? (services ?? []) : []');
    expect(src('./calls/store.ts')).toContain('if (PAID_CALLS_ENABLED) {');
    expect(src('./calls/store.ts')).toMatch(/PAID_CALLS_ENABLED\) await meterTick/);
    expect(src('./calls/CallScreen.tsx')).toContain("PAID_CALLS_ENABLED && call.phase === 'quote' && <QuoteSheet");
  });
});

describe('Free Spaces in the store edition (owner, 10 Oct 2026)', () => {
  test('open rooms and the Lounge allow a Space in a store build; token rooms do not', async () => {
    const { roomSpacesAllowed, isOpenRoom, FREE_SPACES_ENABLED } = await import('./storeBuild');
    expect(FREE_SPACES_ENABLED).toBe(true);
    const lounge = { ticker: 'LOUNGE', metadata: null };
    const open = { ticker: 'CHAT1', metadata: { kind: 'open', open: { visibility: 'public' } } };
    const token = { ticker: 'SATOSHI', metadata: { tokenGate: { key: 'bsv21:x_0', symbol: 'SATOSHI' } } };
    const openButGated = { ticker: 'ODD', metadata: { kind: 'open', tokenGate: { key: 'k' } } };
    expect(isOpenRoom(lounge)).toBe(true);
    expect(isOpenRoom(open)).toBe(true);
    expect(isOpenRoom(token)).toBe(false);
    expect(isOpenRoom(openButGated)).toBe(false);
    expect(isOpenRoom(null)).toBe(false);
    for (const r of [lounge, open]) expect(roomSpacesAllowed(r, true)).toBe(true);
    for (const r of [token, openButGated]) expect(roomSpacesAllowed(r, true)).toBe(false);
    for (const r of [lounge, open, token]) expect(roomSpacesAllowed(r, false)).toBe(true);
  });
  test('token rooms say only "Not available in this edition" in a store build, naming no app or site (S9)', async () => {
    const { storeTokenSpaceNote, STORE_ROOM_NOTE } = await import('./storeBuild');
    expect(storeTokenSpaceNote('SATOSHI')).toBe('Not available in this edition');
    expect(storeTokenSpaceNote()).toBe('Not available in this edition');
    expect(STORE_ROOM_NOTE).toBe('Not available in this edition');
  });
});

describe('PAY_STREAM_ENABLED: pay-per-second streaming is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env; the album and the sweeper are behind it', async () => {
    const { PAY_STREAM_ENABLED } = await import('./storeBuild');
    expect(PAY_STREAM_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'PAY_STREAM_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
    expect(src('./media/MediaPage.tsx')).toContain(
      "PAY_STREAM_ENABLED ? lazy(() => import('./stream/StreamAlbum')) : null",
    );
    expect(src('./notify/NotifyEngine.tsx')).toContain('if (!PAY_STREAM_ENABLED || isLocked || !wallet) return;');
  });
});

describe('BMINT_NOTES_ENABLED: the bMint banknote designer is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { BMINT_NOTES_ENABLED } = await import('./storeBuild');
    expect(BMINT_NOTES_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'BMINT_NOTES_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  // Evaluate the flag's own expression against each env, so both values are tested.
  const flagFor = (env: Record<string, string>) => {
    const expr = /export const BMINT_NOTES_ENABLED: boolean = ([^;]*);/s
      .exec(src('./storeBuild.ts'))![1]
      .replace(/import\.meta\.env/g, 'env');
    return new Function('env', `return ${expr};`)(env) as boolean;
  };
  test.each([
    [{ VITE_STORE_BUILD: '1' }, false],
    [{ VITE_CHANNEL: 'ios-store' }, false],
    [{ VITE_CHANNEL: 'android-play' }, false],
    [{ VITE_CHANNEL: 'direct' }, true],
    [{}, true],
  ])('%o → %p', (env, enabled) => {
    expect(flagFor(env)).toBe(enabled);
  });
  test('the Notes chunk is a lazy import behind the flag', () => {
    expect(src('./bmint/BmintPage.tsx')).toMatch(
      /BMINT_NOTES_ENABLED\s*\?\s*lazy\(\(\) => import\('\.\/notes\/NotesPage'\)\)/,
    );
  });
});

describe('USER_NOTES_ENABLED: Make your own note is off by default and never in a store build', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const flagFor = (env: Record<string, string>) => {
    const expr = /export const USER_NOTES_ENABLED: boolean =([^;]*);/s
      .exec(src('./storeBuild.ts'))![1]
      .replace(/import\.meta\.env/g, 'env');
    return new Function('env', `return (${expr});`)(env) as boolean;
  };
  test.each([
    [{}, false],
    [{ VITE_CHANNEL: 'direct' }, false],
    [{ VITE_BMINT_USER_NOTES: '1' }, true],
    [{ VITE_BMINT_USER_NOTES: '1', VITE_STORE_BUILD: '1' }, false],
    [{ VITE_BMINT_USER_NOTES: '1', VITE_CHANNEL: 'ios-store' }, false],
    [{ VITE_BMINT_USER_NOTES: '1', VITE_CHANNEL: 'android-play' }, false],
  ])('%o → %p', (env, enabled) => {
    expect(flagFor(env)).toBe(enabled);
  });
  test('the studio is a lazy import behind the flag, and its hub tile is behind the literal flag', () => {
    const page = src('./bmint/BmintPage.tsx');
    expect(page).toMatch(/USER_NOTES_ENABLED\s*\?\s*lazy\(\(\) => import\('\.\/make\/MakeNotePage'\)\)/);
    expect(page).toMatch(/\.\.\.\(USER_NOTES_ENABLED\s*\?/);
  });
});

describe('PLACEMENT_ENABLED: bShares (securities) is bWalletX only', () => {
  test('off exactly when the store flag is on', async () => {
    const { PLACEMENT_ENABLED } = await import('./storeBuild');
    expect(PLACEMENT_ENABLED).toBe(!STORE_BUILD);
  });
});

/** Feed › bMovies (tokenised clip pitches) is bWalletX only: no reel, no feed entry in a store build. */
describe('BMOVIES_FEED_ENABLED: the bMovies feed is not in a store build', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const feedIds = (env: Record<string, string>) => {
    const r = Bun.spawnSync(
      [
        'bun',
        '-e',
        "const f = await import('./src/mobile/feed/feeds.ts'); console.log(JSON.stringify(f.FEEDS.map((x) => x.id)));",
      ],
      { env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env } },
    );
    return JSON.parse(r.stdout.toString()) as string[];
  };
  test('inverse of STORE_BUILD, from the same literal env', async () => {
    const { BMOVIES_FEED_ENABLED } = await import('./storeBuild');
    expect(BMOVIES_FEED_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'BMOVIES_FEED_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('store builds list no bMovies feed; bWalletX does', () => {
    expect(feedIds({ VITE_STORE_BUILD: '1' })).not.toContain('bmovies');
    expect(feedIds({ VITE_CHANNEL: 'ios-store' })).not.toContain('bmovies');
    expect(feedIds({ VITE_CHANNEL: 'android-play' })).not.toContain('bmovies');
    expect(feedIds({})).toContain('bmovies');
  });
  test('adult-leaning brands (cherryx, aigf) are in no build; the store keeps the other bApp feeds', () => {
    for (const env of [{ VITE_STORE_BUILD: '1' }, { VITE_CHANNEL: 'ios-store' }, {}]) {
      const ids = feedIds(env);
      expect(ids).not.toContain('cherryx');
      expect(ids).not.toContain('aigf');
      expect(ids).toContain('bnews');
      expect(ids).toContain('bmusic');
    }
  });
  test('the reel is a lazy chunk behind the flag and the feed entry is data behind it', () => {
    const page = src('./feed/FeedPage.tsx');
    expect(page).toMatch(
      /const BmoviesReel = BMOVIES_FEED_ENABLED \? lazy\(\(\) => import\('\.\/bmovies\/BmoviesReel'\)\) : null;/,
    );
    expect(page).not.toMatch(/^import (?!type )[^;]*from '\.\/bmovies\//m);
    expect(src('./feed/feeds.ts')).toContain("BMOVIES_FEED_ENABLED ? [['bmovies', 'bMovies'");
    expect(src('./feed/FeedPicker.tsx')).not.toMatch(/from '\.\/bmovies\//);
  });
  test('the store audit lists the bMovies grep strings', () => {
    expect(readFileSync(new URL('../../docs/STORE-AUDIT.md', import.meta.url), 'utf8')).toContain(
      'api/feed?cursor|tweet-video|tweet-result|Open bmovies.app|bitsign/bmovies',
    );
  });
});

/** Feed › bExchange (the token reel) is bWalletX only; Feed › bApps is in every build without Tokenise in a store build. */
describe('BEX_REEL_ENABLED: the bExchange reel is not in a store build', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const feedIds = (env: Record<string, string>) => {
    const r = Bun.spawnSync(
      [
        'bun',
        '-e',
        "const f = await import('./src/mobile/feed/feeds.ts'); console.log(JSON.stringify(f.FEEDS.map((x) => x.id)));",
      ],
      { env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env } },
    );
    return JSON.parse(r.stdout.toString()) as string[];
  };
  test('inverse of STORE_BUILD, from the same literal env', async () => {
    const { BEX_REEL_ENABLED } = await import('./storeBuild');
    expect(BEX_REEL_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'BEX_REEL_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('store builds list bApps but no bExchange feed; bWalletX lists both, bApps right after Home', () => {
    for (const env of [{ VITE_STORE_BUILD: '1' }, { VITE_CHANNEL: 'ios-store' }, { VITE_CHANNEL: 'android-play' }]) {
      const ids = feedIds(env);
      expect(ids).not.toContain('bexchange');
      expect(ids.slice(0, 2)).toEqual(['home', 'bapps']);
    }
    const x = feedIds({});
    expect(x).toContain('bexchange');
    expect(x.slice(0, 2)).toEqual(['home', 'bapps']);
  });
  test('the reel is a lazy chunk behind the flag; Tokenise is behind MARKET_ENABLED', () => {
    const page = src('./feed/FeedPage.tsx');
    expect(page).toMatch(/const BexReel = BEX_REEL_ENABLED \? lazy\(\(\) => import\('\.\/reels\/BexReel'\)\) : null;/);
    expect(page).not.toMatch(/^import (?!type )[^;]*from '\.\/reels\//m);
    expect(src('./feed/feeds.ts')).toContain("BEX_REEL_ENABLED ? [['bexchange', 'bExchange'");
    const bapps = src('./feed/reels/BappsReel.tsx');
    expect(bapps).toContain("const LAUNCH_ROUTE = MARKET_ENABLED ? '/m/exchange/launchpad/new' : '';");
    expect(bapps).not.toMatch(/from '\.\.\/\.\.\/exchange\//);
  });
  test('the store audit lists the bExchange reel grep strings', () => {
    expect(readFileSync(new URL('../../docs/STORE-AUDIT.md', import.meta.url), 'utf8')).toContain(
      'Advert made by the creator|Tokens can lose all their value|Every token, one card each',
    );
  });
});

describe('BALANCE_CARDS_ENABLED: balance cards are bWalletX only', () => {
  test('off exactly when the store flag is on', async () => {
    const { BALANCE_CARDS_ENABLED } = await import('./storeBuild');
    expect(BALANCE_CARDS_ENABLED).toBe(!STORE_BUILD);
  });
});

describe('THEME_ORDERS_ENABLED: Get your own theme ($99 a year to bCorp) is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { THEME_ORDERS_ENABLED } = await import('./storeBuild');
    expect(THEME_ORDERS_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'THEME_ORDERS_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the sheet is only a lazy import behind the flag', () => {
    const lazyLine = "THEME_ORDERS_ENABLED ? lazy(() => import('../themeOrder/ThemeOrderSheet')) : null";
    expect(src('./theme/ThemeSheet.tsx')).toContain(lazyLine);
    expect(src('../pages/Settings.tsx')).toContain(lazyLine.replace('../themeOrder', '../mobile/themeOrder'));
    expect(src('../pages/Settings.tsx')).not.toMatch(/^import .*themeOrder/m);
  });
});

describe('THEME_STORE_PAID_ENABLED: store builds show Free themes only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { THEME_STORE_PAID_ENABLED } = await import('./storeBuild');
    expect(THEME_STORE_PAID_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'THEME_STORE_PAID_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('bStore is only a lazy chunk behind the flag; store builds go home', () => {
    const page = src('./themeStore/ThemeStorePage.tsx');
    expect(page).toContain("THEME_STORE_PAID_ENABLED ? lazy(() => import('./StoreFront')) : null");
    expect(page).not.toMatch(/^import .*StoreFront/m);
    expect(page).not.toMatch(/Sell|Be the first|Selling opens soon|\$99/);
  });
});

describe('App Review 3.1.5(iii): no exchange surfaces in a store build', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('Swap is only a link card, loaded lazily behind SWAP_ENABLED everywhere it shows', () => {
    // No in-app swap (8 Dec 2026): no flow, no swap API, no watcher, no prefilled links.
    for (const gone of [
      'SwapFlow.tsx',
      'SwapPromo.tsx',
      'SwapLinkHost.tsx',
      'swapApi.ts',
      'swapLink.ts',
      'useSwapWatcher.ts',
    ])
      expect(existsSync(new URL(`./swap/${gone}`, import.meta.url))).toBe(false);
    for (const f of ['./wallet/BuyBsv.tsx', './exchange/ExchangePage.tsx'])
      expect(src(f)).toMatch(
        /const SwapLinkCard = SWAP_ENABLED \? lazy\(\(\) => import\('\.\.\/swap\/SwapLinkCard'\)\) : null;/,
      );
    expect(src('./onboarding/funnel/FunnelSheets.tsx')).toMatch(
      /const SwapLinkCard = SWAP_ENABLED \? lazy\(\(\) => import\('\.\.\/\.\.\/swap\/SwapLinkCard'\)\) : null;/,
    );
    // The old-link host is in every bundle: it reads nothing and does nothing unless SWAP_ENABLED.
    const host = src('./swap/OldSwapLinkHost.tsx');
    expect(host).toContain('if (!SWAP_ENABLED || !isOldSwapLink(link)) return;');
    expect(host).toContain('if (SWAP_ENABLED && Capacitor.isNativePlatform())');
  });
  test('the bApps reel has no "Trade tokens" text outside MARKET_ENABLED', () => {
    expect(src('./feed/reels/bappsCards.ts')).toMatch(/MARKET_ENABLED \? \{ bExchange: 'Trade tokens/);
  });
  test('selling names, agent buying and trading strategies are gated by MARKET_ENABLED', () => {
    expect(src('./names/store/NameStorePage.tsx')).toContain('MARKET_ENABLED && o.listedSats ?');
    expect(src('./agents/agentTrade.ts')).toContain("if (!MARKET_ENABLED && a.kind !== 'send')");
    expect(src('./agents/AgentsScreen.tsx')).toContain('{MARKET_ENABLED && <StrategySection id={id} />}');
    expect(src('./agent/AgentConversation.tsx')).toContain('!MARKET_ENABLED || baseSystem === BWALLET_GUIDE');
    expect(src('./agent/guide.ts')).toContain('STORE_BUILD ? STORE_MARKET_LINE : MARKET_LINE');
  });
});

describe('TWETCH_POST_ENABLED: Post to Twetch is bWalletX only', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const cond = (text: string, name: string) =>
    (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(text)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  test('inverse of STORE_BUILD, from the same env', async () => {
    const { TWETCH_POST_ENABLED } = await import('./storeBuild');
    expect(TWETCH_POST_ENABLED).toBe(!STORE_BUILD);
    const s = src('./storeBuild.ts');
    expect(cond(s, 'TWETCH_POST_ENABLED')).toBe(cond(s, 'STORE_BUILD'));
  });
  test('the calls, the sheet and the Settings row all sit behind it', () => {
    expect(src('./twetch/twetchCalls.ts')).toContain('deps.enabled ?? TWETCH_POST_ENABLED');
    expect(src('./phone/PhoneShell.tsx')).toContain('TWETCH_POST_ENABLED && <TwetchHost />');
    expect(src('./settings/FeedSettings.tsx')).toContain("TWETCH_POST_ENABLED && screen === 'twetch'");
  });
});

// ── Store gates of 16 Nov 2026 (CEO rulings): market targets, catalogue wording, the PNEEs row, games ──────────
/** The catalogues as a build of the given env sees them (a fresh process, so the literal env checks apply). */
const readCatalogues = (env: Record<string, string>) => {
  const code = `
    const b = await import('./src/mobile/bapps.ts'); const r = await import('./src/mobile/radarApps.ts');
    const s = await import('./src/mobile/storeBuild.ts'); const st = await import('./src/mobile/bappStandard.ts');
    const g = await import('./src/mobile/games/gamesCatalog.ts'); const o = await import('./src/mobile/ownerApps.ts');
    const cards = await import('./src/mobile/feed/reels/bappsCards.ts');
    const bapps = b.BAPP_GROUPS.flatMap((x) => b.bappsIn(x.id)).filter((a) => s.appsTileShown(a.name));
    const std = st.visibleApps([...st.BX_APPS, ...st.COMMERCIAL_APPS], s.STORE_BUILD);
    const groups = r.RADAR_GROUPS.filter((x) => s.radarGroupShown(x.id));
    const radar = r.RADAR_APPS.filter((a) => s.radarGroupShown(a.group));
    console.log(JSON.stringify({
      store: s.STORE_BUILD, gamesOn: s.GAMES_ENABLED,
      bapps: bapps.map((a) => [a.name, a.verb, a.url]), coming: b.COMING_BAPPS.map((a) => [a.name, a.verb]),
      std: std.map((a) => [a.name, a.verb, a.category, a.url]),
      groups: groups.map((x) => x.label), radar: radar.map((a) => [a.name, a.desc, a.url]),
      owner: o.OWNER_APPS.map((a) => a.name), allRadar: r.RADAR_APPS.map((a) => a.name),
      games: g.GAMES.map((a) => [a.name, a.desc, a.url, a.source]), shownGames: g.gamesFor().map((a) => a.name),
      gameSources: g.GAME_SOURCES.map((x) => x.label), about: cards.BAPP_ABOUT,
    }));`;
  const r = Bun.spawnSync(['bun', '-e', code], {
    env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
  });
  return JSON.parse(r.stdout.toString()) as {
    store: boolean;
    gamesOn: boolean;
    bapps: string[][];
    coming: string[][];
    std: string[][];
    groups: string[];
    radar: string[][];
    owner: string[];
    allRadar: string[];
    games: string[][];
    shownGames: string[];
    gameSources: string[];
    about: Record<string, string>;
  };
};
const STORE_ENVS = [{ VITE_STORE_BUILD: '1' }, { VITE_CHANNEL: 'ios-store' }, { VITE_CHANNEL: 'android-play' }];
/**
 * Each edition's catalogues, read once as this file loads. Every read starts a bun of its own, and four of those inside
 * one test ran past its time limit on a busy machine.
 */
const CATALOGUES = new Map([{}, ...STORE_ENVS].map((env) => [JSON.stringify(env), readCatalogues(env)]));
const catalogues = (env: Record<string, string>) => CATALOGUES.get(JSON.stringify(env))!;
const srcOf = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('gate (a): no market, exchange or token-sale target in a store build', () => {
  const X_ONLY_OWNER = [
    'BUDZ',
    'BUDGIRLS',
    'Zanaadu',
    'GZONE.ROCKS',
    'GMEHL.ROCKS',
    'UWUTV',
    'TWETCH.ROCKS',
    'AIGF',
    '1satsocial',
    'Zero Dice',
    'Ninja Punk Girls',
  ];
  const X_ONLY_RADAR = ['ZedVibe', 'ToDo', 'DXS'];
  const X_ONLY_BAPPS = [
    'bMoviesX',
    'bMusicX',
    'bGamesX',
    'bExchange',
    'bSearchX',
    'bMarketX',
    'bPhotosX',
    'bModelX',
    'bPositiveX',
  ];
  const X_ONLY_STD = [
    'bMoviesX',
    'bMusicX',
    'bDojoX',
    'Ninja Punk Girls',
    'bSignX',
    'bMessageX',
    'bComputeX',
    'bVoucherX',
    'bAdvertisingX',
    'bWebX',
    'bGitX',
  ];
  test('store build: the token sites, trading platforms and exchange-like bApps are not in the data', () => {
    for (const env of STORE_ENVS) {
      const c = catalogues(env);
      expect(c.store).toBe(true);
      for (const n of [...X_ONLY_OWNER, ...X_ONLY_RADAR]) expect(c.allRadar).not.toContain(n);
      expect(c.owner).toEqual(['TankScope', 'VexVoid']);
      for (const n of X_ONLY_BAPPS) expect(c.bapps.map((a) => a[0])).not.toContain(n);
      for (const n of X_ONLY_STD) expect(c.std.map((a) => a[0])).not.toContain(n);
      // What stays.
      for (const n of ['bChatX', 'bMintX', 'bWriterX', 'bMailX', 'bSheets', 'bDriveX', 'bIDX', 'bMaps'])
        expect(c.bapps.map((a) => a[0])).toContain(n);
      expect(c.std.map((a) => a[0])).toContain('bRecordX');
      // Not open yet: a store build lists none, and the names aren't anywhere in what it can show.
      expect(c.coming).toEqual([]);
      expect(JSON.stringify(c)).not.toMatch(
        /bCreditsX|bGoldX|bTicketsX|bStoreX|bDNSX|bitcoin-(gaming|photos|3d|search)/,
      );
      for (const n of ['HandCash', 'WhatsOnChain', 'Tempo']) expect(c.allRadar).toContain(n);
    }
  });
  test('bWalletX build: every one of them is still listed', () => {
    const c = catalogues({});
    expect(c.store).toBe(false);
    for (const n of [...X_ONLY_OWNER, ...X_ONLY_RADAR]) expect(c.allRadar).toContain(n);
    expect(c.owner.slice(0, 11)).toEqual(X_ONLY_OWNER);
    for (const n of X_ONLY_BAPPS) expect(c.bapps.map((a) => a[0])).toContain(n);
    for (const n of X_ONLY_STD) expect(c.std.map((a) => a[0])).toContain(n);
    expect(c.bapps.slice(0, 4).map((a) => a[0])).toEqual(['bChatX', 'bMoviesX', 'bMusicX', 'bMintX']);
  });
  test('Apps › More apps: 1Sat Market and 1satsocial are data only behind MARKET_ENABLED', () => {
    const p = srcOf('./BrowserPage.tsx');
    expect(p).toMatch(
      /\.\.\.\(MARKET_ENABLED\s*\? \[\{ name: '1Sat Market', link: 'https:\/\/1sat\.market\/'[^\]]*\]\s*: \[\]\)/,
    );
    expect(p).toMatch(/\.\.\.\(MARKET_ENABLED \? \[\{ name: '1satsocial', [^\]]*\] : \[\]\)/);
    // Nowhere else in the file as a tile, and the address-bar hint names it only in bWalletX.
    expect(p.match(/name: '1Sat Market'/g)).toHaveLength(1);
    expect(p).toContain(
      "MARKET_ENABLED ? 'Enter a web address, like 1sat.market' : 'Enter a web address, like whatsonchain.com'",
    );
    expect(p).toContain('.filter((a) => storeLinkShown(a.link))');
    // The token panel's "Token page" (the token in our Exchange) too; it links to no outside market at all.
    const panel = srcOf('./tokens/TokenIdPanel.tsx');
    expect(panel).toContain('const page = MARKET_ENABLED && market ? tokenPageLinks(tokenId) : null;');
    expect(panel).not.toMatch(/https:\/\/1sat\.market|links\.market/);
  });
  test('inherited featured apps: the marketplace and the prize arcade are hidden by address in a store build only', async () => {
    const { storeLinkShown, STORE_HIDDEN_LINK_HOSTS } = await import('./storeBuild');
    const { featuredApps } = await import('../utils/constants');
    const links = featuredApps.map((a: { link: string }) => a.link);
    expect(links.some((l: string) => /takeitnft\.com/.test(l))).toBe(true);
    for (const l of links) expect(storeLinkShown(l, false)).toBe(true);
    const store = links.filter((l: string) => storeLinkShown(l, true));
    expect(store.join(' ')).not.toMatch(/takeitnft|hastearcade|market/i);
    expect(storeLinkShown('https://www.takeitnft.com/marketplace/global', true)).toBe(false);
    expect(storeLinkShown('https://hastearcade.com', true)).toBe(false);
    expect(storeLinkShown('https://whatsonchain.com', true)).toBe(true);
    expect(storeLinkShown('not a url', true)).toBe(false);
    expect(STORE_HIDDEN_LINK_HOSTS).toEqual(['hastearcade.com', 'takeitnft.com']);
  });
});

describe('gate (b): store catalogue wording names no trading, stakes, backing or tokenising', () => {
  const X_VERBS: [string, string][] = [
    ['bChatX', 'Chat rooms, Spaces and feeds for every token'],
    ['bMoviesX', 'Watch and back tokenised films'],
    ['bMusicX', 'Tokenise your music; fans who hold it make the video with you'],
    ['bMintX', 'Design, stamp and mint tokens, currency and media on-chain'],
    ['bMarketX', 'Buy and sell things, paid in Bitcoin'],
  ];
  test('the word list catches the wording it is for, and leaves ordinary wording alone', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    for (const [, verb] of X_VERBS)
      expect(storeBannedWord(verb) ?? (verb.includes('currency') ? 'ok' : null)).not.toBeNull();
    for (const t of [
      'Earn Bitcoins on Brokerless Trading Platform',
      'Buy and sell coins',
      'Swap into BSV',
      'A launchpad for coins',
      'gamified rev share',
      'hold her ticker',
      'back her token',
      'Token rooms for holders',
      'An exchange',
      'Markets & collectibles',
      'Win prizes',
      'with a reward',
    ])
      expect(storeBannedWord(t)).not.toBeNull();
    for (const t of [
      'Store and share files on-chain',
      'Email that pays and gets paid',
      'Mint tokens and media on-chain',
      'Find places that take Bitcoin',
      'Turn photos into NFTs',
      'A marketing tool',
      'Go back to the wallet',
      'Traditional payments',
    ])
      expect(storeBannedWord(t)).toBeNull();
  });
  test('store build: every string the catalogue can show passes the word list, and none names bWalletX', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    for (const env of STORE_ENVS) {
      const c = catalogues(env);
      const strings = [
        ...c.bapps.map((a) => `${a[0]}: ${a[1]}`),
        ...c.coming.map((a) => `${a[0]}: ${a[1]}`),
        ...c.std.map((a) => `${a[0]}: ${a[1]} [${a[2]}]`),
        ...c.groups,
        ...c.radar.map((a) => `${a[0]}: ${a[1]}`),
        ...c.games.map((a) => `${a[0]}: ${a[1]}`),
        ...c.gameSources,
        // Feed › bApps: one card per catalogue app, with this line on it.
        ...Object.entries(c.about).map(([k, v]) => `${k}: ${v}`),
      ];
      for (const a of c.bapps) expect(c.about[a[0]]?.length ?? 0).toBeGreaterThan(10);
      for (const n of ['bMoviesX', 'bMusicX', 'bGamesX', 'bExchange', 'bMarketX', 'bPhotosX', 'bModelX', 'bSearchX'])
        expect(c.about[n]).toBeUndefined();
      expect(c.about.bChatX).toBe('Group chats, open rooms and feeds.');
      expect(strings.length).toBeGreaterThan(120);
      const bad = strings.map((t) => [t, storeBannedWord(t)]).filter((x) => x[1]);
      expect(bad).toEqual([]);
      expect(strings.filter((t) => /bWalletX/.test(t))).toEqual([]);
      // Addresses too: no tile opens a market, exchange, swap or launchpad address.
      const urls = [...c.bapps.map((a) => a[2]), ...c.std.map((a) => a[3]), ...c.radar.map((a) => a[2])];
      expect(urls.filter((u) => /exchang|market|swap|launchpad/i.test(u))).toEqual([]);
      const verbs = Object.fromEntries(c.bapps.map((a) => [a[0], a[1]]));
      expect(verbs.bChatX).toBe('Chat with friends, groups and open rooms');
      expect(verbs.bMintX).toBe('Mint tokens and media on-chain');
      expect(verbs.bIDX).toBe('Prove your age, keep your name');
      const std = Object.fromEntries(c.std.map((a) => [a[0], `${a[1]} [${a[2]}]`]));
      expect(std.bChatX).toBe('Chat with friends, groups and open rooms [Talk]');
      expect(std.bMintX).toBe('Mint your art, media and archives on-chain [Make & own]');
      expect(std.bCalX).toBe('Shared calendars and bookings [Work]');
      expect(std.bSocialX).toBe('Public Spaces and posts [Talk]');
    }
  });
  test('bWalletX build: the wording is what it was', () => {
    const c = catalogues({});
    const verbs = Object.fromEntries(c.bapps.map((a) => [a[0], a[1]]));
    for (const [name, verb] of X_VERBS) expect(verbs[name]).toBe(verb);
    const std = Object.fromEntries(c.std.map((a) => [a[0], `${a[1]} [${a[2]}]`]));
    expect(std.bChatX).toBe('Rooms, Spaces and feeds for every token [Talk]');
    expect(std.bSocialX).toBe('Spaces for every brand and token, in public [Talk]');
    expect(std.bMintX).toBe('Mint anything: art, media, coins and archives [Own & trade]');
    expect(std.bCalX).toBe('Paid bookings and shared calendars [Work]');
    expect(std.bMoviesX).toBe('Watch and back tokenised films [Watch & make]');
    expect(std.bDojoX).toBe('Train, compete and earn your belts [Watch & make]');
    expect(c.about.bChatX).toBe('Group chats, live audio Spaces and feeds.');
    expect(c.about.bMoviesX).toBe('A feed of films and trailers you can watch, and back by buying their tokens.');
    expect(c.about.bMintX).toBe('Design and mint your own tokens, notes and media on Bitcoin.');
    expect(Object.keys(c.about)).toHaveLength(30);
  });
  test('the store wording and the gated entries are behind literal env checks, so a store bundle has neither', () => {
    for (const f of ['./bapps.ts', './bappStandard.ts', './ownerApps.ts', './radarApps.ts']) {
      const t = srcOf(f);
      // Each banned line of data sits inside a literal-env conditional (a spread or a ternary), never a plain entry.
      expect(t).toMatch(/import\.meta\.env\.VITE_STORE_BUILD === '1'/);
    }
    expect(srcOf('./bapps.ts')).toMatch(
      /android-play'\s*\? 'Mint tokens and media on-chain'\s*: 'Design, stamp and mint tokens, currency and media on-chain'/,
    );
  });
});

describe('gate (c): the PNEEs default row is not in a store build; a held balance always shows', () => {
  test('pneeRowShown, both editions', async () => {
    const { pneeRowShown } = await import('./storeBuild');
    // bWalletX: always, at zero too.
    expect(pneeRowShown(0, false)).toBe(true);
    expect(pneeRowShown(12.5, false)).toBe(true);
    // Store build: only someone who holds PNEEs (indexed or still indexing).
    expect(pneeRowShown(0, true)).toBe(false);
    expect(pneeRowShown(0.01, true)).toBe(true);
    expect(pneeRowShown(500, true)).toBe(true);
  });
  test('the Wallet uses it for the PNEEs row only; the balance is still published and MNEE has no such gate', () => {
    const t = srcOf('./wallet/DefaultTokenCards.tsx');
    expect(t).toMatch(/\{pneeRowShown\(pnee\) && \(\s*<CoinRow id="pnee">/);
    expect(t.match(/pneeRowShown\(/g)).toHaveLength(1);
    // `pnee` is the indexed balance, else what is still indexing: both count as held.
    expect(t).toContain('const pnee = indexed > 0 ? indexed : pending;');
    expect(t).toContain("useEffect(() => publishBalance('pnee', pnee, 'PNEEs'), [pnee]);");
    const w = readFileSync(new URL('../pages/BsvWallet.tsx', import.meta.url), 'utf8');
    expect(w).toContain('ticker="MNEE USD"');
    expect(w).not.toMatch(/pneeRowShown|mneeRowShown/);
    expect(w).toContain('onGetMneeClick={BUY_CRYPTO_ENABLED ?');
  });
});

describe('gate (d): no games in a store build (third-party games out entirely; none of ours is marked storeSafe)', () => {
  test('GAMES_ENABLED is the inverse of STORE_BUILD, from the same literal env', () => {
    for (const env of STORE_ENVS) expect(catalogues(env).gamesOn).toBe(false);
    expect(catalogues({}).gamesOn).toBe(true);
    expect(srcOf('./storeBuild.ts')).toMatch(
      /export const GAMES_ENABLED: boolean = !\(\s*import\.meta\.env\.VITE_STORE_BUILD === '1' \|\|/,
    );
  });
  test('store build: no game data, no Games group, screen, page, route or tile', async () => {
    const { STORE_HIDDEN_SCREENS, STORE_HIDDEN_RADAR_GROUPS, screenShown, radarGroupShown } =
      await import('./storeBuild');
    for (const env of STORE_ENVS) {
      const c = catalogues(env);
      expect(c.games).toEqual([]);
      expect(c.shownGames).toEqual([]);
      expect(c.groups).not.toContain('Games');
      expect(c.bapps.map((a) => a[0])).not.toContain('bGamesX');
      expect(JSON.stringify(c)).not.toMatch(/real stakes|Paiybit arcade|PixelWar|Midnight Pass/);
    }
    expect(STORE_HIDDEN_SCREENS).toContain('games');
    expect(STORE_HIDDEN_RADAR_GROUPS).toContain('games');
    expect(screenShown('games', true)).toBe(false);
    expect(radarGroupShown('games', true)).toBe(false);
    const p = srcOf('./BrowserPage.tsx');
    expect(p).toMatch(
      /const PAGES: readonly string\[\] = GAMES_ENABLED\s*\? \['Home', 'bApps', 'Other apps', 'Games'\]\s*: \['Home', 'bApps', 'Other apps'\];/,
    );
    expect(p).toContain('if (GAMES_ENABLED && i === 3) {');
    expect(p).toContain("GAMES_ENABLED && only === 'games' ? (");
    expect(p).toContain('{GAMES_ENABLED && /^games$/i.test(screenTitle(x, i).trim()) && <BGamesHero top={false} />}');
    expect(srcOf('./tabs/MobileRoutes.tsx')).toMatch(
      /path="games"\s*element=\{GAMES_ENABLED \? <BrowserPage only="games" \/> : <Navigate to="\/m\/apps" replace \/>\}/,
    );
    expect(srcOf('./wide/WideShell.tsx')).toContain("to: '/m/games', hidden: !GAMES_ENABLED }");
    expect(srcOf('./games/gamesCatalog.ts')).toMatch(/export const GAMES: Game\[\] = !GAMES_ENABLED\s*\? \[\]/);
  });
  test('bWalletX build: the games, the Games group and screen, and the bGames tile are all still there', async () => {
    const { screenShown, radarGroupShown } = await import('./storeBuild');
    const c = catalogues({});
    const names = c.games.map((a) => a[0]);
    for (const n of [
      'Snake',
      '2048',
      'Ninja Punk Girls',
      'Satoshi Pong',
      'Haste Arcade',
      'Midnight Pass',
      'PixelWar',
      'PeerJump',
    ])
      expect(names).toContain(n);
    expect(c.shownGames).toEqual(names);
    expect(c.games.filter((a) => a[3] === 'tokenblaster')).toHaveLength(18);
    expect(c.groups).toContain('Games');
    expect(c.gameSources).toEqual(['bGames', 'TokenBlaster arcade', 'More BSV games']);
    expect(c.bapps.find((a) => a[0] === 'bGamesX')?.[1]).toBe('Pick a game and play');
    expect(screenShown('games', false)).toBe(true);
    expect(radarGroupShown('games', false)).toBe(true);
  });
});

// ── Store gates, second round (16 Nov 2026): priced names, the domain mint step, the marketplace address ───────
describe('priced names are bWalletX only: a store build offers free handles and never pays for a name', () => {
  test('paidNameBlocked / paidNamesEnabled, both editions', async () => {
    const { paidNameBlocked, paidNamesEnabled, STORE_NAME_NOTE } = await import('./storeBuild');
    const fee = { address: '1FeeAddress', usd: 10 };
    expect(paidNamesEnabled(true)).toBe(false);
    expect(paidNamesEnabled(false)).toBe(true);
    // Store build: a name with a price is off; a free one (no fee) is fine.
    expect(paidNameBlocked(fee, true)).toBe(true);
    expect(paidNameBlocked(null, true)).toBe(false);
    expect(paidNameBlocked(undefined, true)).toBe(false);
    // bWalletX: nothing is blocked.
    expect(paidNameBlocked(fee, false)).toBe(false);
    expect(paidNameBlocked(null, false)).toBe(false);
    expect(STORE_NAME_NOTE).toBe('Not available in this edition');
  });
  test('which names carry a fee is the server price list: 5+ characters free, shorter ones priced', async () => {
    const { nameFeeFor } = await import('./names/paymail');
    const { paidNameBlocked } = await import('./storeBuild');
    const prices = { address: '1FeeAddress', tiers: { '1': 1000, '2': 1000, '3': 100, '4': 10 } };
    for (const n of ['a', 'ab', 'abc', 'abcd']) {
      expect(paidNameBlocked(nameFeeFor(prices, n), true)).toBe(true);
      expect(paidNameBlocked(nameFeeFor(prices, n), false)).toBe(false);
    }
    for (const n of ['alice', 'richard', 'a-long-name'])
      expect(paidNameBlocked(nameFeeFor(prices, n), true)).toBe(false);
  });
  test('payNameFee and addExtraName refuse in a store build before anything is priced or sent', async () => {
    const { payNameFee } = await import('./names/nameFee');
    const { addExtraName } = await import('./names/extraNames');
    let touched = 0;
    const trap = new Proxy({}, { get: () => ((touched += 1), () => Promise.reject(new Error('reached the wallet'))) });
    const ctx = { wallet: trap } as never;
    const f = (() => ((touched += 1), Promise.reject(new Error('reached the network')))) as never;
    const fee = { address: '1FeeAddress', usd: 10 };
    await expect(payNameFee(ctx, fee, 'abcd', true)).rejects.toThrow('Not available in this edition');
    await expect(
      addExtraName(ctx, f, 'abcd', { pence: 0, sats: 5000, to: '1FeeAddress', usd: 10, direct: true }, true),
    ).rejects.toThrow('Not available in this edition');
    await expect(addExtraName(ctx, f, 'abcd', { sats: 5000, to: '1FeeAddress' }, true)).rejects.toThrow(
      'Not available in this edition',
    );
    expect(touched).toBe(0);
    // bWalletX: the same calls go on to the wallet / the network (and fail there, in this test).
    await expect(payNameFee(ctx, fee, 'abcd', false)).rejects.not.toThrow('Not available in this edition');
    await expect(
      addExtraName(ctx, f, 'abcd', { pence: 0, sats: 5000, to: '1FeeAddress', usd: 10, direct: true }, false),
    ).rejects.not.toThrow('Not available in this edition');
  });
  test('every claim screen checks it before the fee sheet, and shows no price for a blocked name', () => {
    const g = srcOf('./names/GetYourName.tsx');
    expect(g).toMatch(
      /if \(!ownPaymail && paidNameBlocked\(nameFee\)\) return setMsg\(STORE_NAME_NOTE\);\s*const priced = nameFee && !ownPaymail \? nameFee : null;/,
    );
    const h = srcOf('./names/HandleFlow.tsx');
    expect(h).toContain('const feeOff = (n: string) => paidNameBlocked(feeFor(n));');
    expect(h).toMatch(
      /if \(feeOff\(order\[0\]\)\) setMsg\(STORE_NAME_NOTE\);\s*else if \(feeFor\(order\[0\]\)\) void askFee\(order\[0\]\);/,
    );
    expect(h).toMatch(
      /if \(!fee\) return claim\(\{\}, name\);\s*if \(feeOff\(name\)\) return setMsg\(STORE_NAME_NOTE\);/,
    );
    expect(h).toContain(
      "feeOff(alias) ? STORE_NAME_NOTE : nameFee ? `${usdText(nameFee.usd)} · instant` : 'Free · instant'",
    );
    expect(h).toContain('feeOff(alias) ? setMsg(STORE_NAME_NOTE) : nameFee ? void askFee(alias) : void claim()');
    // No price in a label for a blocked name: every usdText(nameFee.usd) is behind feeOff.
    expect(h.match(/usdText\(nameFee\.usd\)/g)).toHaveLength(3);
    expect(h.match(/nameFee && !feeOff\(alias\) \? ` · \$\{usdText\(nameFee\.usd\)\}` : ''/g)).toHaveLength(2);
    const w = srcOf('./settings/WalletNames.tsx');
    expect(w).toMatch(
      /if \(paidNameBlocked\(fee\)\) return setError\(STORE_NAME_NOTE\);\s*setNameFee\(fee\);[^;]*\n\s*if \(fee && [^;]*\) return setFeeConfirm\(true\);/,
    );
    // The only callers of payNameFee are those two screens.
    expect(g.match(/payNameFee\(/g)).toHaveLength(1);
    expect(h.match(/payNameFee\(/g)).toHaveLength(1);
  });
});

describe('store wording and data, second round', () => {
  const textsOf = (env: Record<string, string>) => {
    const code = `
      const s = await import('./src/mobile/storeBuild.ts'); const r = await import('./src/mobile/chat/bappRooms.ts');
      const st = await import('./src/mobile/bappStandard.ts'); const c = await import('./src/utils/constants.ts');
      const i = await import('./src/mobile/brand/bappIcons/registry.ts'); const h = await import('./src/mobile/wallet/historyEvents.ts');
      const m = await import('./src/mobile/mint/mintCatalog.ts');
      console.log(JSON.stringify({
        domain: s.DOMAIN_MINT_ENABLED, marketApp: s.MARKET_APP_NAME, venues: s.LISTING_VENUES, url: c.ONE_SAT_MARKET_URL,
        purposes: r.BAPPS.map((b) => b.name + ': ' + b.purpose),
        std: [...st.BX_APPS, ...st.COMMERCIAL_APPS].map((a) => [a.name, a.verb, a.category]),
        icons: Object.values(i.BAPP_ICONS).map((d) => d.label ?? d.name ?? ''),
        history: h.inWalletAppOf({ description: 'Purchase 5 tokens for 100 sats' }),
        mint: JSON.stringify(m),
      }));`;
    const r = Bun.spawnSync(['bun', '-e', code], {
      env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
    });
    return JSON.parse(r.stdout.toString()) as {
      domain: boolean;
      marketApp: string;
      venues: string;
      url: string;
      purposes: string[];
      std: string[][];
      icons: string[];
      history: string;
      mint: string;
    };
  };
  test('store build: no marketplace address, no bExchange label, no dice, no "tokenise", safe room purposes', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    for (const env of STORE_ENVS) {
      const t = textsOf(env);
      expect(t.domain).toBe(false);
      expect(t.marketApp).toBe('Marketplace');
      expect(t.history).toBe('Marketplace');
      expect(t.venues).toBe('the Market');
      expect(t.url).toBe('');
      expect(JSON.stringify(t)).not.toMatch(/1sat\.market|bExchange|Provably fair|Zero Dice|Tokenise|tokenise it/);
      // bApp room purposes are shown only where rooms are (BSPACES_ENABLED); the store bundle's copies are plain.
      expect(t.purposes.map((p) => [p, storeBannedWord(p)]).filter((x) => x[1])).toEqual([]);
      expect(t.purposes.filter((p) => /bWalletX/.test(p))).toEqual([]);
      expect(t.std.find((a) => a[0] === 'VexVoid')?.[2]).toBe('Music & art');
      expect(t.std.map((a) => a[2]).filter((c) => /game/i.test(c))).toEqual([]);
    }
  });
  test('bWalletX build: all of it is as it was', () => {
    const t = textsOf({});
    expect(t.domain).toBe(true);
    expect(t.marketApp).toBe('1sat.market');
    expect(t.history).toBe('1sat.market');
    expect(t.venues).toBe('the Market and 1sat.market');
    expect(t.url).toBe('https://1sat.market/market');
    expect(t.icons).toContain('bExchange');
    expect(t.purposes).toContain('bMail: Tokenised mail, price-to-reach and inbox tips.');
    expect(t.purposes).toContain('bStore: Themes, icons and packs for bWalletX, and their makers.');
    const zero = t.std.find((a) => a[0] === 'Zero Dice');
    expect(zero?.[1]).toBe('Provably fair dice with a zero house edge');
    expect(t.std.find((a) => a[0] === 'VexVoid')?.[2]).toBe('Games & collectibles');
    expect(t.mint).toContain('Prove it, then tokenise it');
    expect(t.mint).toContain('or prove you own a web domain and tokenise it.');
    expect(t.mint).toContain('A name or a domain');
  });
  test('Mint › A domain: the step, its title and both chooser rows are behind DOMAIN_MINT_ENABLED', () => {
    const m = srcOf('./mint/MintButton.tsx');
    expect(m).toMatch(/DOMAIN_MINT_ENABLED && step === 'domain'\s*\? 'Tokenise a domain'/);
    expect(m).toContain("{DOMAIN_MINT_ENABLED && step === 'domain' && CHOICES.has('token') && (");
    expect(m).toMatch(/\.\.\.\(DOMAIN_MINT_ENABLED\s*\? \[\s*\{\s*id: 'domain',/);
    expect(m.match(/Tokenise|tokenise/g)).toHaveLength(2);
    expect(srcOf('./mint/mintCatalog.ts')).toMatch(/\.\.\.\(DOMAIN_MINT_ENABLED\s*\? \[\s*\{\s*id: 'domain',/);
    expect(srcOf('./storeBuild.ts')).toMatch(
      /export const DOMAIN_MINT_ENABLED: boolean = !\(\s*import\.meta\.env\.VITE_STORE_BUILD === '1'/,
    );
  });
  test('the bApp room cards and menu are bWalletX only, so a store user never sees a room purpose', () => {
    expect(srcOf('./tabs/ChatPage.tsx')).toContain(
      "const bappsView = BSPACES_ENABLED && roomFilter === 'bapps' && !searching;",
    );
    expect(srcOf('./wide/WideShell.tsx')).toMatch(
      /items: BAPP_ROOMS\.map\(\(b\) => \(\{.{0,400}?hidden: !BSPACES_ENABLED,/s,
    );
  });
  test('Home: every module a store build can show has plain wording; the Store showcase is not one of them', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    const h = srcOf('./home/HomeModules.tsx');
    const mods = [
      ...h.matchAll(/id: '(\w+)',\s*title: '([^']*)',\s*blurb: ("[^"]*"|'[^']*'),[^}]*?store: (true|false),/g),
    ];
    expect(mods.length).toBe(10);
    const store = mods.filter((m) => m[4] === 'true');
    expect(store.map((m) => m[1])).toEqual([
      'card',
      'askB',
      'history',
      'priceChart',
      'pots',
      'notifications',
      'holdings',
      'vouchers',
      'music',
    ]);
    for (const m of store) expect(storeBannedWord(`${m[2]} ${m[3]}`)).toBeNull();
    expect(mods.find((m) => m[1] === 'showcase')?.[4]).toBe('false');
  });
});

describe('every fee to bCorp goes through bcorpFeeAddress, so a store build charges none', () => {
  test('the OpNS per-name service fee: no address in a store build, whatever the env says', async () => {
    const { opnsFeeAddress, serviceFeeUsd } = await import('./names/opnsBatch');
    expect(opnsFeeAddress('1FeeAddress', true)).toBe('');
    expect(opnsFeeAddress('1FeeAddress', false)).toBe('1FeeAddress');
    expect(opnsFeeAddress('', false)).toBe('');
    expect(serviceFeeUsd(3, opnsFeeAddress('1FeeAddress', true))).toBe(0);
    expect(serviceFeeUsd(3, opnsFeeAddress('1FeeAddress', false))).toBe(3);
    expect(srcOf('./names/opnsBatch.ts')).toContain(
      "export const OPNS_FEE_ADDRESS: string = opnsFeeAddress(import.meta.env?.VITE_OPNS_FEE_ADDRESS ?? '');",
    );
  });
  test('the build-time fee addresses (mint, room setup) are all read through bcorpFeeAddress', () => {
    expect(srcOf('./mint/mint.ts')).toMatch(/const configured = bcorpFeeAddress\(typeof __MINT_FEE_ADDRESS__/);
    // No bCorp cut of trades (8 Dec 2026): the Market fee module is gone and selling reads no fee define.
    expect(existsSync(new URL('./market/fee.ts', import.meta.url))).toBe(false);
    expect(srcOf('./sell/sell.ts')).not.toMatch(/__[A-Z_]+_FEE_(ADDRESS|RATE)__/);
    expect(srcOf('./tokens/roomSetup.ts')).toContain('const a = bcorpFeeAddress(address, store);');
    // The only other reader of a fee define: our own service payees, data only behind SUBSCRIPTIONS_ENABLED.
    expect(srcOf('./pots/pots.ts')).toMatch(
      /ownServicePayees = \(\): readonly ServicePayee\[\] =>\s*SUBSCRIPTIONS_ENABLED\s*\?/,
    );
    // No other file reads a *_FEE_ADDRESS define.
    const readers = ['./mint/mint.ts', './tokens/roomSetup.ts', './pots/pots.ts'];
    for (const f of readers) expect(srcOf(f)).toMatch(/__[A-Z_]+_FEE_ADDRESS__/);
  });
  test('a room charges per message only where token rooms are (not in a store build)', () => {
    const c = srcOf('./tabs/ChatPage.tsx');
    expect(c).toContain('const ROOMS = tokenRoomsEnabled();');
    expect(c).toMatch(/const loadCharge = useCallback\(\(\) => \{\s*if \(!ROOMS \|\| !entryKey\) return;/);
  });
});

// ── Third round (16 Nov 2026): launch curves and example strategies are not in a store bundle ──────────────────
describe('launch curves and example trading strategies are bWalletX only', () => {
  const read = (env: Record<string, string>) => {
    const code = `
      const c = await import('./src/lib/curves/curves.ts'); const t = await import('./src/mobile/tokens/token.ts');
      const s = await import('./src/mobile/storeBuild.ts');
      console.log(JSON.stringify({ curves: s.CURVE_COINS_ENABLED, blurbs: Object.values(c.PRESETS).map((p) => p.blurb),
        labels: Object.values(c.PRESETS).map((p) => p.label), copy: t.TOKEN_COPY }));`;
    const r = Bun.spawnSync(['bun', '-e', code], {
      env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
    });
    return JSON.parse(r.stdout.toString()) as { curves: boolean; blurbs: string[]; labels: string[]; copy: string };
  };
  test('store build: no curve coins, no preset wording, no promise of a room', () => {
    for (const env of STORE_ENVS) {
      const t = read(env);
      expect(t.curves).toBe(false);
      expect(t.blurbs).toEqual(['', '', '']);
      expect(t.copy).toBe('Create a BSV-21 token.');
    }
  });
  test('bWalletX build: the presets and the token line are what they were', () => {
    const t = read({});
    expect(t.curves).toBe(true);
    expect(t.blurbs).toEqual([
      '1¢ to 19¢. $100M if all sell.',
      '1¢ to $1.99. $1B if all sell.',
      '1¢ to $19.99. $10B if all sell.',
    ]);
    expect(t.labels).toEqual(['Standard', 'Big', 'Huge']);
    expect(t.copy).toBe('Create a BSV-21 token. Make a room for its holders whenever you like: free.');
  });
  test('Mint a token: a plain mint in every edition, with no curve picker, check or curve output (owner, 5 Dec 2026)', () => {
    const m = srcOf('./tokens/TokenMint.tsx');
    expect(m).not.toMatch(/<CurvePicker|curveProblem|curveForDeploy|Curve \(fixed\)/);
    expect(m).toContain('curve: null,');
    expect(m).not.toMatch(/curve=\{/);
    expect(m).toContain("{STORE_BUILD ? '' : ' You can list it on 1Sat later (Settings › My tokens).'}");
  });
  test('the picker and the example strategies are swapped for empty stand-ins in store builds', async () => {
    const v = readFileSync(new URL('../../vite.config.mobile.ts', import.meta.url), 'utf8');
    expect(v).toMatch(
      /MOBILE_SWAPS\[resolve\(__dirname, 'src\/mobile\/curves\/CurvePicker\.tsx'\)\] = resolve\(\s*__dirname,\s*'src\/mobile\/curves\/CurvePicker\.store\.tsx'/,
    );
    expect(v).toMatch(
      /MOBILE_SWAPS\[resolve\(__dirname, 'src\/mobile\/strategies\/examples\/index\.ts'\)\] = resolve\(\s*__dirname,\s*'src\/mobile\/strategies\/examples\/index\.store\.ts'/,
    );
    const picker = srcOf('./curves/CurvePicker.store.tsx');
    expect(picker).not.toMatch(/Fair launch|if all sell|\$\d|permanent/i);
    expect(picker).toContain('export const CurvePicker = (');
    expect(picker.match(/\}\) => null;/g)).toHaveLength(2);
    expect(picker).toContain('export const CurveChart = (');
    const st = await import('./strategies/examples/index.store');
    expect(st.EXAMPLE_STRATEGIES).toEqual([]);
    expect(st.EXAMPLE_FILES).toEqual({});
    expect(srcOf('./strategies/examples/index.store.ts')).not.toMatch(/\.json|Buy|MNEE/);
    // bWalletX keeps the real ones: the full picker and all eight examples.
    expect(srcOf('./curves/CurvePicker.tsx')).toContain('Fair launch: max');
    const real = await import('./strategies/examples');
    expect(real.EXAMPLE_STRATEGIES).toHaveLength(8);
    expect(JSON.stringify(real.EXAMPLE_FILES)).toContain('Buy MNEE in $5 steps');
    // Same exports, so the stand-ins type-check wherever the real files are imported.
    expect(Object.keys(st).sort()).toEqual(Object.keys(real).sort());
  });
});

// ── Fourth round (16 Nov 2026): the last store-bundle leftovers ───────────────────────────────────────────────
describe('store leftovers: sell-price wording, the room after a token mint, launch curve wording', () => {
  const read = (env: Record<string, string>) => {
    const code = `
      const s = await import('./src/mobile/storeBuild.ts'); const c = await import('./src/mobile/curves/curveChoice.ts');
      const l = await import('./src/lib/curves/curves.ts'); const curve = l.standardCurve();
      console.log(JSON.stringify({ rooms: s.TOKEN_ROOMS_ENABLED, roomsFn: s.tokenRoomsEnabled(), note: c.PERMANENT_NOTE,
        wrongSupply: c.curveProblem(curve, true, 5), notAccepted: c.curveProblem(curve, false, curve.supply),
        fine: c.curveProblem(curve, true, curve.supply) }));`;
    const r = Bun.spawnSync(['bun', '-e', code], {
      env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
    });
    return JSON.parse(r.stdout.toString()) as {
      rooms: boolean;
      roomsFn: boolean;
      note: string;
      wrongSupply: string | null;
      notAccepted: string | null;
      fine: string | null;
    };
  };
  test('store build: no token rooms flag, no curve wording, no curve problem ever', () => {
    for (const env of STORE_ENVS) {
      const t = read(env);
      expect(t.rooms).toBe(false);
      expect(t.roomsFn).toBe(false);
      expect(t.note).toBe('');
      expect([t.wrongSupply, t.notAccepted, t.fine]).toEqual([null, null, null]);
    }
  });
  test('bWalletX build: the flag is on and the curve wording and checks are what they were', () => {
    const t = read({});
    expect(t.rooms).toBe(true);
    expect(t.roomsFn).toBe(true);
    expect(t.note).toBe('This curve is permanent once you launch. Nobody, you included, can change it later.');
    expect(t.wrongSupply).toBe('Every launch is 1,000,000,000 tokens, all on the curve. Set the supply to that.');
    expect(t.notAccepted).toBe('Tick "permanent" under the launch curve to go on.');
    expect(t.fine).toBeNull();
  });
  test('Mint a token, done screen: a store build opens no room, offers no room button and names no Market', () => {
    const m = srcOf('./tokens/TokenMint.tsx');
    expect(m).toContain('void openRoomAfterMint(apiContext, token);');
    expect(m).toContain('if (!TOKEN_ROOMS_ENABLED) return setDone({ token, room: null });');
    expect(m).toMatch(
      /\{TOKEN_ROOMS_ENABLED && \(\s*<button\s+type="button"\s+onClick=\{\(\) => go\('chat', token\)\}/,
    );
    expect(m).toMatch(/\{!TOKEN_ROOMS_ENABLED\s*\? ''\s*: done\.room/);
    // Every call that opens a room is behind the flag; "View in wallet" stays for both editions.
    // No direct call to open a room is left in the screen: both go through openRoomAfterMint.
    expect(m).not.toMatch(/openTokenRoom\(/);
    expect(m.match(/openRoomAfterMint\(apiContext, token\)/g)).toHaveLength(2);
    expect(m).toContain("onClick={() => go('bsv')}");
    // Listing after a mint renders nothing where there is no trading.
    expect(srcOf('./sell/ListAfterMint.tsx')).toContain('if (!SELL_ENABLED || !marketTradingEnabled()) return null;');
    expect(marketTradingEnabled(true)).toBe(false);
    expect(marketTradingEnabled(false)).toBe(true);
  });
  test('the asking-price message for selling a name is worded only where names can be sold', () => {
    const n = srcOf('./names/store/NameStorePage.tsx');
    expect(n).toContain("return setMsg(MARKET_ENABLED ? 'Choose a price between $0.01 and $100,000.' : '');");
    expect(n.match(/Choose a price between/g)).toHaveLength(1);
  });
});

// ── Fifth round (16 Nov 2026): the independent review's findings F1 to F5 ─────────────────────────────────────
describe('Mint a token: the store decisions, called for real (review: not source regexes)', () => {
  const token = {
    tokenId: 'a'.repeat(64) + '_0',
    ticker: 'TEST',
    name: 'Test',
    supply: '10',
    decimals: 0,
    description: '',
    min: '1',
  };
  test('curveForDeploy: the chosen curve in bWalletX, none in a store build', async () => {
    const { curveForDeploy } = await import('./tokens/mintToken');
    const { standardCurve } = await import('../lib/curves');
    const curve = standardCurve();
    expect(curveForDeploy(curve, true)).toBe(curve);
    expect(curveForDeploy(curve, false)).toBeNull();
  });
  test('openRoomAfterMint: a store build opens no room and touches neither the wallet nor the server', async () => {
    const { openRoomAfterMint } = await import('./tokens/mintToken');
    let touched = 0;
    const trap = new Proxy(
      {},
      { get: () => ((touched += 1), () => Promise.reject(new Error('reached the wallet'))) },
    ) as never;
    let opened = 0;
    const open = async () => ((opened += 1), 'TEST');
    // Store build.
    expect(await openRoomAfterMint(trap, token, false, open)).toBeNull();
    expect(opened).toBe(0);
    expect(touched).toBe(0);
    // bWalletX: the room is opened and its ticker returned; a failed open is null, as before.
    expect(await openRoomAfterMint(trap, token, true, open)).toBe('TEST');
    expect(opened).toBe(1);
    expect(await openRoomAfterMint(trap, token, true, async () => Promise.reject(new Error('down')))).toBeNull();
  });
  test('deployToken hands deployBsv21 exactly the curve it was given (null in a store build)', () => {
    // deployToken itself needs a wallet; what it forwards is one line, pinned here.
    expect(srcOf('./tokens/mintToken.ts')).toContain('curve: opts.curve ?? null,');
  });
});

describe('F1: token indexing in a store build is worded as indexing only (no room, no Market)', () => {
  const read = (env: Record<string, string>) => {
    const code = `
      const s = await import('./src/mobile/storeBuild.ts'); const r = await import('./src/mobile/tokens/roomSetup.ts');
      const u = await import('./src/mobile/tokens/useRoomSetup.tsx');
      const free = { reason: 'free-first-1000', freeRemaining: 900, feeUsd: 0 };
      console.log(JSON.stringify({ rooms: s.TOKEN_ROOMS_ENABLED, label: u.setupLabel(150000, 50), free: r.freeRoomNote(free),
        fee: r.setupFeeSats(1, 50), desc: s.MY_TOKENS_DESC, note: s.MY_TOKENS_NOTE, indexing: s.indexingEnabled() }));`;
    const r = Bun.spawnSync(['bun', '-e', code], {
      env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
    });
    return JSON.parse(r.stdout.toString()) as Record<string, string | number | boolean>;
  };
  // Round A6 (owner, 16 Nov 2026, A8): no paid indexing at all in a store build, so no indexing wording either.
  test('store build: indexing off, no free-room note, no fee to us, no My tokens wording', () => {
    for (const env of STORE_ENVS) {
      const t = read(env);
      expect(t.rooms).toBe(false);
      expect(t.indexing).toBe(false);
      expect(t.free).toBe('');
      expect(t.fee).toBe(0);
      expect(t.desc).toBe('');
      expect(t.note).toBe('');
    }
  });
  // Rooms are free (RB, 6 Dec 2026): what is paid is listing the token on 1Sat, so it is worded as that.
  test('bWalletX build: the paid step is worded as listing on 1Sat, never as setting up a room', () => {
    const t = read({});
    expect(String(t.label)).toMatch(/^List on 1Sat · /);
    expect(t.free).toBe('No bCorp fee: one of the first 1,000 tokens listed (900 left)');
    expect(String(t.note)).toContain('Listing a token on 1Sat lets other wallets and the Market see it');
    expect(String(t.note)).toContain('Rooms are free');
    expect(`${t.label} ${t.free} ${t.note} ${t.desc}`).not.toMatch(/set up|room for \$|chat room/i);
  });
  test('every set-up string on the Wallet card, snackbar, notification and Settings has a store wording', () => {
    const w = srcOf('./tokens/WalletIndexing.tsx');
    expect(w).toMatch(
      /const text = !TOKEN_ROOMS_ENABLED\s*\? list\.length === 1\s*\? `Index \$\$\{list\[0\]\.ticker\} so other wallets can see it\.`/,
    );
    expect(w).toContain(
      "notifyIfPermitted(TOKEN_ROOMS_ENABLED ? 'List your token on 1Sat' : 'Index your token', text)",
    );
    const f = srcOf('./tokens/FinishIndexing.tsx');
    expect(f).toContain('{TOKEN_ROOMS_ENABLED ? `List $${ticker} on 1Sat` : `Index $${ticker}`}');
    expect(f).toContain(': `Indexing lets other wallets see $${ticker}.`}');
    expect(srcOf('./settings/FeedSettings.tsx')).toMatch(/: !TOKEN_ROOMS_ENABLED\s*\? s\.open\s*\? 'Indexed'/);
  });
});

describe('F2: a store build never shows or buys a listed name', () => {
  const taken = (listed: boolean) =>
    (async (url: string) => {
      // A listing is read from the 1Sat order book, searched by name (queue item 31): the registered name's coin.
      const row = {
        outpoint: 'cd'.repeat(32) + '_0',
        data: {
          ordlock: { name: 'alice', origin: 'ab'.repeat(32) + '_0', price: 5000, content_type: 'application/op-ns' },
        },
      };
      const body = /market\/listings/.test(url)
        ? listed
          ? [row]
          : []
        : /opns\/origin|origin/i.test(url) && !/latest/.test(url)
          ? { outpoint: 'ab'.repeat(32) + '_0' }
          : /latest/.test(url)
            ? { outpoint: 'cd'.repeat(32) + '_0', owner: '1Owner' }
            : { owner: '1Owner' };
      return { ok: true, status: 200, json: async () => body } as never;
    }) as never;
  test('checkOpnsAvailability: the listing is reported in bWalletX and left out in a store build', async () => {
    const { checkOpnsAvailability } = await import('./names/names');
    const x = await checkOpnsAvailability(taken(true), 'alice', false);
    expect(x.status).toBe('taken');
    expect((x as { listing?: { price: number } }).listing?.price).toBe(5000);
    const s = await checkOpnsAvailability(taken(true), 'alice', true);
    expect(s.status).toBe('taken');
    expect((s as { listing?: unknown }).listing).toBeUndefined();
    expect(
      ((await checkOpnsAvailability(taken(false), 'alice', false)) as { listing?: unknown }).listing,
    ).toBeUndefined();
  });
  test('buyOpnsListing refuses in a store build before any network or wallet call', async () => {
    const { buyOpnsListing } = await import('./names/opnsBuy');
    let touched = 0;
    const trap = new Proxy({}, { get: () => ((touched += 1), () => Promise.reject(new Error('reached'))) }) as never;
    await expect(buyOpnsListing(trap, 'ab'.repeat(32) + '.0', 'alice', 5000, true)).rejects.toThrow(
      'Not available in this edition',
    );
    expect(touched).toBe(0);
    await expect(buyOpnsListing(trap, 'ab'.repeat(32) + '.0', 'alice', 5000, false)).rejects.not.toThrow(
      'Not available in this edition',
    );
  });
  test('Settings › Identity: the price, the Buy button and the buy branch are behind MARKET_ENABLED', () => {
    const g = srcOf('./names/GetYourName.tsx');
    expect(g).toContain("{MARKET_ENABLED && result.listing ? ` For sale: ${moneyNow(result.listing.price)}.` : ''}");
    expect(g).toContain('{MARKET_ENABLED && result.listing && !owned.some((o) => o.name === result.name) && (');
    expect(g).toMatch(/else if \(MARKET_ENABLED\) \{\s*await buyOpnsListing\(/);
  });
});

describe('F3, F5: Mint catalogue wording and bWalletX-only pages', () => {
  test('store build: every Mint catalogue string passes the word list; names are claimed, not bought', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    const code = `const m = await import('./src/mobile/mint/mintCatalog.ts'); console.log(JSON.stringify(m));`;
    for (const env of STORE_ENVS) {
      const r = Bun.spawnSync(['bun', '-e', code], {
        env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
      });
      const strings: string[] = [];
      const walk = (v: unknown) => {
        if (typeof v === 'string') strings.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') Object.values(v).forEach(walk);
      };
      walk(JSON.parse(r.stdout.toString()));
      expect(strings.length).toBeGreaterThan(40);
      expect(strings).toContain('Search for one and claim it');
      expect(strings.map((s) => [s, storeBannedWord(s)]).filter((x) => x[1])).toEqual([]);
      expect(strings.filter((s) => /From \$|\bbuy\b/i.test(s))).toEqual([]);
    }
  });
  test('bWalletX build: the Mint catalogue line is what it was', () => {
    const code = `const m = await import('./src/mobile/mint/mintCatalog.ts'); console.log(JSON.stringify(m));`;
    const r = Bun.spawnSync(['bun', '-e', code], { env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '' } });
    expect(r.stdout.toString()).toContain('Search, buy or claim one. From $1');
  });
  test('/m/tickets lands on the wallet in a store build; the names page does not say "sell it" there', () => {
    expect(srcOf('./tabs/MobileRoutes.tsx')).toMatch(
      /path="tickets"\s*element=\{TOKEN_ROOMS_ENABLED \? <TicketsPage \/> : <Navigate to="\/bsv-wallet" replace \/>\}/,
    );
    const k = srcOf('./wide/WalletKindPages.tsx');
    expect(k).toMatch(
      /\{MARKET_ENABLED\s*\? 'Names this wallet holds:[^']*sell it or give it away\.'\s*: 'Names this wallet holds:[^']*Bind a name to your identity or give it away\.'\}/,
    );
    expect(k).toMatch(/\{TOKEN_ROOMS_ENABLED\s*\? 'Tickets are tokens that get you into a room/);
  });
});

describe('F4: shared modules load where import.meta.env is undefined (plain tsx / node)', () => {
  test('src/utils/constants.ts and src/lib/curves/curves.ts import under tsx, with the bWalletX values', () => {
    const tsx = new URL('../../node_modules/.bin/tsx', import.meta.url).pathname;
    const code =
      "Promise.all([import('./src/utils/constants.ts'), import('./src/lib/curves/curves.ts')]).then(([c, l]) => " +
      'console.log(JSON.stringify({ url: c.ONE_SAT_MARKET_URL, blurb: l.PRESETS.standard.blurb })))';
    const r = Bun.spawnSync([tsx, '-e', code], { cwd: new URL('../..', import.meta.url).pathname });
    expect(r.stderr.toString()).not.toMatch(/TypeError|Cannot read properties/);
    const out = JSON.parse(r.stdout.toString().trim().split('\n').pop() ?? '{}');
    expect(out).toEqual({ url: 'https://1sat.market/market', blurb: '1¢ to 19¢. $100M if all sell.' });
  }, 60_000);
  test('neither file reads import.meta.env without the optional chain', () => {
    for (const f of ['../utils/constants.ts', '../lib/curves/curves.ts']) {
      const t = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(t).toMatch(/import\.meta\.env\?\.VITE_STORE_BUILD === '1'/);
      expect(t).not.toMatch(/import\.meta\.env\.VITE_/);
    }
  });
});

// ── Sixth round (16 Nov 2026): the review of round five, findings A1 to A7 ────────────────────────────────────
describe('A1: Settings › Identity mints no personal token and opens no room in a store build', () => {
  const link = {
    name: 'alice',
    ticker: 'ALICE',
    tokenId: 'b'.repeat(64) + '_0',
    supply: '1000000',
    roomTicker: null,
  } as never;
  const trap = () => {
    const hit = { n: 0 };
    const p = new Proxy({}, { get: () => ((hit.n += 1), () => Promise.reject(new Error('reached'))) }) as never;
    return { hit, p };
  };
  test('bindMintsToken: never in a store build; in bWalletX exactly the old tick / token-only rule', async () => {
    const { bindMintsToken } = await import('./names/claimPersonal');
    for (const tokenOnly of [undefined, false, true])
      for (const withToken of [false, true])
        for (const linked of [false, true])
          for (const name of ['alice', ''])
            expect(bindMintsToken({ tokenOnly, withToken, linked, name }, false)).toBe(false);
    // bWalletX: the tick (no link yet, a name that makes a ticker) or the token-only button.
    expect(bindMintsToken({ withToken: true, linked: false, name: 'alice' }, true)).toBe(true);
    expect(bindMintsToken({ withToken: true, linked: true, name: 'alice' }, true)).toBe(false);
    expect(bindMintsToken({ withToken: false, linked: false, name: 'alice' }, true)).toBe(false);
    expect(bindMintsToken({ withToken: true, linked: false, name: '' }, true)).toBe(false);
    expect(bindMintsToken({ tokenOnly: true, withToken: false, linked: true, name: '' }, true)).toBe(true);
  });
  test('openPersonalRoom / retryPersonalRoom: a store build returns null before the wallet or the server', async () => {
    const { openPersonalRoom, retryPersonalRoom } = await import('./names/claimPersonal');
    const ctx = trap();
    const client = trap();
    expect(await openPersonalRoom(ctx.p, '1Id', link, client.p, false)).toBeNull();
    expect(await retryPersonalRoom(ctx.p, '1Id', client.p, false)).toBeNull();
    expect(ctx.hit.n + client.hit.n).toBe(0);
    // bWalletX: the room is opened on the server (startTokenRoom) and its ticker returned, as before.
    const asked: unknown[] = [];
    const fake = { handle: undefined, startTokenRoom: async (...a: unknown[]) => (asked.push(a), 'ALICE') } as never;
    expect(await openPersonalRoom(ctx.p, '1IdX', link, fake, true)).toBe('ALICE');
    expect(asked).toHaveLength(1);
    expect((asked[0] as unknown[])[0]).toBe(`bsv21:${'b'.repeat(64)}_0`);
  });
  test('the defaults follow the build: off in every store env, on in bWalletX', () => {
    const code = `
      const c = await import('./src/mobile/names/claimPersonal.ts');
      const trap = new Proxy({}, { get: () => { throw new Error('reached'); } });
      const room = await c.openPersonalRoom(trap, '1Id', { name: 'alice', ticker: 'ALICE', tokenId: 'x_0' }, trap)
        .catch((e) => 'threw:' + e.message);
      console.log(JSON.stringify({ mint: c.bindMintsToken({ withToken: true, linked: false, name: 'alice' }), room }));`;
    const run = (env: Record<string, string>) =>
      JSON.parse(
        Bun.spawnSync(['bun', '-e', code], {
          env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
        }).stdout.toString(),
      ) as { mint: boolean; room: unknown };
    for (const env of STORE_ENVS) expect(run(env)).toEqual({ mint: false, room: null });
    const x = run({});
    expect(x.mint).toBe(true);
    expect(String(x.room)).toMatch(/^threw:/); // bWalletX goes on to the server (the trap)
  }, 60_000);
  test('the tick, the approval line, the room messages and Chat’s retry sit behind literal flags', () => {
    const g = srcOf('./names/GetYourName.tsx');
    expect(g).toContain('{PAID_FEATURES_ENABLED && !link && !NRT_ENABLED && (');
    expect(g).toContain('if (PAID_FEATURES_ENABLED && t && mintsToken(p.name, p.tokenOnly)) {');
    expect(g).toContain('if (mintsToken(n.name, n.tokenOnly)) await mintPersonal(n.name);');
    expect(g).toContain('bindMintsToken({ tokenOnly, withToken, linked: !!link, name })');
    expect(g).toMatch(
      /if \(TOKEN_ROOMS_ENABLED\) \{\s*setMsg\(`\$\$\{l\.ticker\} minted — [^`]*Opening your room…`\);/,
    );
    expect(g).toContain('{PAID_FEATURES_ENABLED && handleName && personalTicker(handleName) && (');
    // Every other mint-and-open path: no bare check left.
    expect(g).not.toMatch(/withToken && !link && !!personalTicker/);
    const c = srcOf('./tabs/ChatPage.tsx');
    expect(c).toMatch(/if \(TOKEN_ROOMS_ENABLED && identityAddress\)\s*void retryPersonalRoom\(/);
    // The other call was the paid set-up row's, gone with it (RB, 6 Dec 2026: rooms are free).
    expect(c.match(/retryPersonalRoom\(/g)).toHaveLength(1);
    // The Wallet home "Launch your tokens" card (PersonalTokenLauncher) only opens behind PAID_FEATURES_ENABLED.
    expect(srcOf('./names/HandleOnboarding.tsx')).toMatch(/PAID_FEATURES_ENABLED && !hasRoom \? \(/);
  });
});

describe('A2: Ask b describes the store edition as it is', () => {
  const read = (env: Record<string, string>) => {
    const code = `
      const g = await import('./src/mobile/agent/guide.ts'); const t = await import('./src/mobile/tabs/tabs.ts');
      const d = await import('./src/mobile/phone/dockModel.ts'); const sc = await import('./src/mobile/phone/screens.ts');
      const label = (id) => sc.SCREENS.find((s) => s.id === id).label;
      const dock = d.DEFAULT_DOCK.map((i) => label(i.id)); dock.splice(d.DOCK_LEFT, 0, 'b');
      const classic = { bsv: 'Wallet', market: 'Market', media: 'Media', askb: 'b', browser: 'Apps', feed: 'Feed', chat: 'Chat' };
      console.log(JSON.stringify({ guide: g.BWALLET_GUIDE, dock: dock.join(' · '), strip: sc.STRIP.map((s) => s.label).join(' · '),
        classic: t.TAB_ORDER.map((id) => classic[id]).join(' · ') }));`;
    const r = Bun.spawnSync(['bun', '-e', code], {
      env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
    });
    return JSON.parse(r.stdout.toString()) as { guide: string; dock: string; strip: string; classic: string };
  };
  test('store build: the bar, pages and classic bar b names are the ones the build shows', () => {
    for (const env of STORE_ENVS) {
      const t = read(env);
      // One app (RB, 9 Dec 2026): the same Market tab as bWalletX.
      expect(t.dock).toBe('Wallet · Market · b · Feed · Chat');
      expect(t.strip).toBe('Wallet · Market · Home · bApps · People · Feed · Chat');
      expect(t.classic).toBe('Wallet · Market · b · Feed · Chat');
      expect(t.guide).toContain(`Bottom bar, left to right: ${t.dock}.`);
      expect(t.guide).toContain(`Swipe sideways between the pages ${t.strip}.`);
      expect(t.guide).toContain(`the bottom bar is ${t.classic} and`);
    }
  }, 60_000);
  test('store build: a browse-only Market; no tickets, token or personal rooms, or "send the room’s token"', () => {
    for (const env of STORE_ENVS) {
      const g = read(env).guide;
      for (const bad of [
        /\bbuy NFTs\b|A purchase shows/,
        /ticket/i,
        /token rooms?/i,
        /personal (?:token|room)/i,
        /room's token|send (?:them|someone) (?:one|1|the)/i,
        /Start a room/,
        /for sale|\bsell tickets\b/i,
        /bWallet's own b|b agent messages/,
        /Launch your own coin|Exchange ›/,
      ])
        expect(g).not.toMatch(bad);
      expect(g).toContain('This edition shows the listings only: it does not buy, sell or trade.');
      expect(g).toContain('Chat: Chatrooms, DMs and Calls.');
      // S8: NFTs only in a store build.
      expect(g).toContain(
        '- Mint: the Mint button creates an NFT from a photo, video, song or document. The cost is shown before you confirm.',
      );
      expect(g).not.toMatch(/fixed supply/);
      expect(g).toContain('b agent: use your own AI provider key');
      expect(g).toContain("say there's no charge to talk to b");
    }
  }, 60_000);
  test('bWalletX build: every line the store edition swaps is word for word what it was', () => {
    const g = read({}).guide;
    for (const line of [
      "Bottom bar, left to right: Wallet · Market · b · Feed · Chat. Wallet is the home tab; the gold b in the middle opens this assistant. Apps is the button at the top right. The top bar's account picture opens the account drawer (switch or add accounts, Settings).\n",
      '- NFTs: your 1Sat ordinals shown as a media library (music, video, images).\n- Tickets: tokens that get you into a room. Send one ticket to invite someone. Sell tickets you hold',
      '- Mint: the Mint button creates an NFT from a photo, video, song or document, or "Start a room" mints a ticket token (name, supply, optional event date and price). The cost (network fee, plus any clearly labelled mint fee) is shown before confirming.\n\nNames and handles:',
      'and a personal token $NAME that opens your personal room in Chat. Hold the $NAME token to enter that room; send someone one $NAME token to invite them.',
      "Chat: token rooms. You get a room for each token or ticket you hold at or above the room minimum; it goes away if you no longer hold enough. To invite someone, send them the room's token. Rooms can have bounties and calls.\n",
      '- Never give investment, tax or legal advice. Tickets and personal tokens are access/utility, not investments.\n',
      'small paying actions (tips, locks, b agent messages) under',
      "- b agent: bWallet's own b, or use your own AI provider key (Anthropic, OpenAI, OpenRouter) stored only on this device. Bug reports",
    ])
      expect(g).toContain(line);
    expect(g).not.toContain('Wallet · bApps · b · Feed · Chat');
  }, 60_000);
});

describe('A5, A6: no selling words or listing on the names screens in a store build', () => {
  test('listOpnsName refuses in a store build before the wallet is asked; bWalletX lists as before', async () => {
    const { listOpnsName } = await import('./names/opnsBuy');
    let touched = 0;
    const trap = new Proxy({}, { get: () => ((touched += 1), () => Promise.reject(new Error('reached'))) }) as never;
    await expect(listOpnsName(trap, 'id1', 5000, true)).rejects.toThrow('Not available in this edition');
    expect(touched).toBe(0);
    // bWalletX goes on to sellOpns (which this trap context cannot finish): not the store refusal.
    await expect(listOpnsName(trap, 'id1', 5000, false)).rejects.not.toThrow('Not available in this edition');
  });
  test('the default follows the build: refused in every store env, attempted in bWalletX', () => {
    const code = `
      const o = await import('./src/mobile/names/opnsBuy.ts');
      const r = await o.listOpnsName({}, 'id1', 5000).then(() => 'listed', (e) => String(e?.message ?? e));
      console.log(JSON.stringify(r));`;
    const run = (env: Record<string, string>) =>
      JSON.parse(
        Bun.spawnSync(['bun', '-e', code], {
          env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
        }).stdout.toString(),
      ) as string;
    for (const env of STORE_ENVS) expect(run(env)).toBe('Not available in this edition');
    expect(run({})).not.toBe('Not available in this edition');
  }, 60_000);
  test('"Give it away" row, "For sale" badge, the rail sub and "On sale" pick their words with MARKET_ENABLED', () => {
    const a = srcOf('./names/OpnsNameActions.tsx');
    expect(a).toMatch(
      /sub=\{\s*MARKET_ENABLED\s*\? canAdopt\s*\? 'Selling works for names in your Names list\. Use Add to my Names above, then sell it from Wallet › Names\.'\s*: 'Selling works for names in your Names list\. A name received/,
    );
    expect(a).toContain(
      ": canAdopt\n                    ? 'Giving works for names in your Names list. Use Add to my Names above, then give it from Wallet › Names.'",
    );
    expect(a.match(/Selling works for names/g)).toHaveLength(2); // both inside the MARKET_ENABLED branch
    expect(srcOf('./wallet/NamesSection.tsx')).toContain('{MARKET_ENABLED && n.listedSats != null && (');
    const n = srcOf('./names/store/NameStorePage.tsx');
    expect(n).toContain(`sub={MARKET_ENABLED ? 'tap to sell or give' : 'tap to give'}`);
    expect(n).toContain('{MARKET_ENABLED && owned.get(n)?.listedSats');
    expect(srcOf('./names/opnsBuy.ts')).toMatch(
      /export const listOpnsName = async \([^)]*store: boolean = STORE_BUILD,\s*\): Promise<string> => \{[^}]*if \(store\) throw new Error\(STORE_NAME_NOTE\);/,
    );
  });
});

describe('A7: a launch curve never reaches a store deploy', () => {
  test('curveMapScript refuses without curves; with them it is the same MAP script as before', async () => {
    const { curveMapScript, curveMapFields } = await import('./curves/curveMap');
    const { standardCurve } = await import('../lib/curves');
    const curve = standardCurve();
    expect(() => curveMapScript(curve, false)).toThrow('Not available in this edition');
    const s = curveMapScript(curve, true);
    expect(s.toASM().startsWith('OP_0 OP_RETURN')).toBe(true);
    expect(s.chunks).toHaveLength(2 + 2 + curveMapFields(curve).length);
    expect(curveMapScript(curve).toHex()).toBe(s.toHex()); // the default in this (bWalletX) test env
  });
  test('the default follows the build: refused in every store env, built in bWalletX', () => {
    const code = `
      const m = await import('./src/mobile/curves/curveMap.ts'); const l = await import('./src/lib/curves/curves.ts');
      let r; try { r = m.curveMapScript(l.standardCurve()).toHex().slice(0, 4); } catch (e) { r = e.message; }
      console.log(JSON.stringify(r));`;
    const run = (env: Record<string, string>) =>
      JSON.parse(
        Bun.spawnSync(['bun', '-e', code], {
          env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
        }).stdout.toString(),
      ) as string;
    for (const env of STORE_ENVS) expect(run(env)).toBe('Not available in this edition');
    expect(run({})).toBe('006a');
  }, 60_000);
  test('both deploy paths build the curve output through curveMapScript, before the wallet call', () => {
    expect(srcOf('./tickets/mintTicket.ts')).toContain(
      'const withCurve = opts.curve ? withMapOutput(withFee, curveMapScript(opts.curve), CURVE_MAP_DESCRIPTION) : withFee;',
    );
    expect(srcOf('./names/claimPersonal.ts')).toContain(
      'input.curve ? withMapOutput(ctx, curveMapScript(input.curve), CURVE_MAP_DESCRIPTION) : ctx',
    );
  });
});

describe('A1, A5 leftovers the strengthened bundle check found', () => {
  test('"Launch your tokens" mints nothing and opens no room in a store build (room text behind a literal flag)', () => {
    const l = srcOf('./names/PersonalTokenLauncher.tsx');
    expect(l).toMatch(
      /const mintToken = async \(name = tokenName\) => \{\s*\/\/[^\n]*\n\s*if \(!PAID_FEATURES_ENABLED\) return;/,
    );
    expect(l).toMatch(
      /if \(!TOKEN_ROOMS_ENABLED\) \{\s*setTokenMsg\(`\$\$\{l\.ticker\} minted\.`\);\s*return;\s*\}\s*setTokenMsg\(`\$\$\{l\.ticker\} minted\. Opening your room…`\);/,
    );
    expect(paidFeaturesEnabled(true)).toBe(false);
    expect(tokenRoomsEnabled(true)).toBe(false);
    expect(paidFeaturesEnabled(false)).toBe(true);
    expect(tokenRoomsEnabled(false)).toBe(true);
  });
  test('the "not in Wallet › NFTs yet" note says selling only where names can be sold', () => {
    const a = srcOf('./names/OpnsNameActions.tsx');
    expect(a).toMatch(
      /\{MARKET_ENABLED\s*\? 'It’s at your address\. Linking, selling and sending unlock once it shows in Wallet › NFTs\.'\s*: 'It’s at your address\. Linking and sending unlock once it shows in Wallet › NFTs\.'\}/,
    );
  });
});

describe('A8 (owner, 16 Nov 2026): no paid indexing anywhere in a store build', () => {
  const trap = () => {
    const hit = { n: 0 };
    const p = new Proxy({}, { get: () => ((hit.n += 1), () => Promise.reject(new Error('reached'))) }) as never;
    return { hit, p };
  };
  const tokenId = 'c'.repeat(64) + '_0';
  const status = {
    feeAddress: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
    feePerOutput: 1000,
    isActive: false,
    balance: 0,
    minFunding: 0,
  };
  test('indexingEnabled: off in a store build, on in bWalletX', async () => {
    const { indexingEnabled } = await import('./storeBuild');
    expect(indexingEnabled(true)).toBe(false);
    expect(indexingEnabled(false)).toBe(true);
  });
  test('fundIndexing and payRoomSetup refuse in a store build before the indexer or the wallet is asked', async () => {
    const { fundIndexing } = await import('./tokens/indexFund');
    const { payRoomSetup } = await import('./tokens/roomSetup');
    const ctx = trap();
    await expect(fundIndexing(ctx.p, tokenId, 'TEST', { status, sats: 2000 }, true)).rejects.toThrow(
      'Not available in this edition',
    );
    await expect(payRoomSetup(ctx.p, tokenId, 'TEST', status, 0, '', true)).rejects.toThrow(
      'Not available in this edition',
    );
    expect(ctx.hit.n).toBe(0);
    // bWalletX: both go on to the wallet (which this trap context cannot finish), not the store refusal.
    const x = trap();
    await expect(fundIndexing(x.p, tokenId, 'TEST', { status, sats: 2000 }, false)).rejects.not.toThrow(
      'Not available in this edition',
    );
    await expect(payRoomSetup(x.p, tokenId, 'TEST', status, 0, '', false)).rejects.not.toThrow(
      'Not available in this edition',
    );
    expect(x.hit.n).toBeGreaterThan(0);
  });
  test('the defaults follow the build: refused in every store env, attempted in bWalletX', () => {
    const code = `
      const s = await import('./src/mobile/storeBuild.ts'); const f = await import('./src/mobile/tokens/indexFund.ts');
      const status = { feeAddress: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', feePerOutput: 1000, isActive: false, balance: 0, minFunding: 0 };
      const r = await f.fundIndexing({}, 'c'.repeat(64) + '_0', 'TEST', { status, sats: 2000 }).then(() => 'paid', (e) => String(e?.message ?? e));
      console.log(JSON.stringify({ flag: s.INDEXING_ENABLED, fn: s.indexingEnabled(), r }));`;
    const run = (env: Record<string, string>) =>
      JSON.parse(
        Bun.spawnSync(['bun', '-e', code], {
          env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
        }).stdout.toString(),
      ) as { flag: boolean; fn: boolean; r: string };
    for (const env of STORE_ENVS)
      expect(run(env)).toEqual({ flag: false, fn: false, r: 'Not available in this edition' });
    const x = run({});
    expect([x.flag, x.fn]).toEqual([true, true]);
    expect(x.r).not.toBe('Not available in this edition');
  }, 60_000);
  test('INDEXING_ENABLED is the inverse of STORE_BUILD, from the same literal env', async () => {
    const { INDEXING_ENABLED } = await import('./storeBuild');
    expect(INDEXING_ENABLED).toBe(!STORE_BUILD);
    const s = srcOf('./storeBuild.ts');
    const cond = (name: string) =>
      (new RegExp(`export const ${name}: boolean =\\s*!?\\(?([^;]*?)\\)?;`, 's').exec(s)?.[1] ?? '')
        .replace(/\s+/g, ' ')
        .trim();
    expect(cond('INDEXING_ENABLED')).toBe(cond('STORE_BUILD'));
  });
  test('every place that offers or starts a paid index sits behind the literal flag', () => {
    expect(srcOf('./tokens/FinishIndexing.tsx')).toContain(
      'export const FinishIndexing = (props: Props) => (INDEXING_ENABLED ? <FinishIndexingInner {...props} /> : null);',
    );
    expect(srcOf('./tokens/WalletIndexing.tsx')).toContain(
      'INDEXING_ENABLED ? <WalletIndexingInner {...props} /> : null;',
    );
    expect(srcOf('./tokens/TokenIndexButton.tsx')).toContain('INDEXING_ENABLED ? <Inner {...props} /> : null;');
    // The token-row "Not indexed · Index" chip (RB, 5 Dec 2026): same literal gate, on both token-row kinds.
    expect(srcOf('./tokens/IndexChip.tsx')).toContain('INDEXING_ENABLED ? <Inner {...props} /> : null;');
    const rows = srcOf('../components/Bsv21TokensList.tsx');
    expect(rows).toContain("import { IndexChip } from '../mobile/tokens/IndexChip';");
    expect(rows.match(/<IndexChip tokenId=\{(t|b)\.id\} ticker=\{\1\.sym \|\| getTokenName\(\1\)\} \/>/g)).toHaveLength(
      3,
    );
    // The open room's indexing card (RB, 5 Dec 2026): both literal flags in the component, and again where it mounts.
    expect(srcOf('./chat/RoomIndexCard.tsx')).toContain(
      'export const RoomIndexCard = (props: Props) => (INDEXING_ENABLED && TOKEN_ROOMS_ENABLED ? <Inner {...props} /> : null);',
    );
    expect(srcOf('./tabs/ChatPage.tsx')).toMatch(
      /\{INDEXING_ENABLED && ROOMS && !peer && indexToken && \(\s*<RoomIndexCard\s/,
    );
    // Rooms are free (RB, 6 Dec 2026): no paid "Set up your room" rows in the chat list; listing lives in the room.
    expect(srcOf('./tabs/ChatPage.tsx')).not.toContain('SetupRoomRow');
    expect(srcOf('./tabs/ChatPage.tsx')).not.toContain('Set up your room');
    const f = srcOf('./settings/FeedSettings.tsx');
    expect(f).toContain('{INDEXING_ENABLED && acct && (');
    expect(f).toContain("{INDEXING_ENABLED && screen === 'indexing' && (");
    expect(f).toContain(
      "{INDEXING_ENABLED && screen === 'tokens' && <MyTokensScreen onBack={() => setScreen(null)} />}",
    );
    expect(f).toMatch(
      /\{INDEXING_ENABLED && \(\s*<>\s*<Divider \/>\s*<Row\s+icon=\{<Coins size=\{16\} \/>\}\s+label="Token indexing"/,
    );
    expect(f.match(/\.\.\.\(INDEXING_ENABLED\s*\?/g)).toHaveLength(2); // the two search entries
    // The Wallet tab badges count pending indexing only where it is offered.
    expect(srcOf('./tabs/BottomMenu.tsx')).toContain("t.id === 'bsv' && pending && indexingEnabled()");
    expect(srcOf('./phone/PhoneShell.tsx')).toContain(
      "'screen:wallet': pending && indexingEnabled() ? String(pending) : undefined",
    );
    // The Wallet card sits right under the Send / Receive / Mint row and above the home modules (RB, 5 Dec 2026).
    const v = srcOf('../../vite.config.mobile.ts');
    expect(v).toContain(
      `'<WalletLockButton /></SectionBoundary>\\n        </motion.div>\\n<SectionBoundary name="Indexing"><WalletIndexing exchangeRate={exchangeRate} /></SectionBoundary>'`,
    );
    expect(v).toContain(
      `'<SectionBoundary name="Indexing"><WalletIndexing exchangeRate={exchangeRate} /></SectionBoundary>\\n<SectionBoundary name="Home"><HomeRest /></SectionBoundary>'`,
    );
    // "Not now" hides a Wallet card, never the badge (RB, 5 Dec 2026).
    for (const f of ['./tabs/BottomMenu.tsx', './phone/PhoneShell.tsx'])
      expect(srcOf(f)).toMatch(
        /usePendingIndexing\(\s*apiContext,\s*chromeStorageService[^\n]*\n\s*\{ includeDismissed: true \},?\s*\)\.length/,
      );
    // The other fundIndexing callers are Exchange-only (no Exchange in a store build) and refused by fundIndexing too.
    expect(srcOf('./exchange/TradeView.tsx')).toContain('<IndexerFundPanel tokenId={id} ticker={sym} />');
  });
  test('Ask b: no Token indexing line in a store build; bWalletX keeps it word for word', () => {
    const code = `const g = await import('./src/mobile/agent/guide.ts'); console.log(JSON.stringify(g.BWALLET_GUIDE));`;
    const run = (env: Record<string, string>) =>
      JSON.parse(
        Bun.spawnSync(['bun', '-e', code], {
          env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
        }).stdout.toString(),
      ) as string;
    for (const env of STORE_ENVS) expect(run(env)).not.toMatch(/index/i);
    expect(run({})).toContain(
      "Anything above the limit always asks.\n- Token indexing: one-tap limit for your own tokens' indexing fee.\n- Privacy:",
    );
  }, 60_000);
});

/**
 * Round A7 (CTO decisions, 16 Nov 2026): the store build's wording for the A6 follow-ups. bWalletX keeps its words and
 * behaviour; each test runs the store envs and bWalletX in child processes (the literal flags are read at import).
 */
const runA7 = <T>(code: string, env: Record<string, string>): T => {
  const r = Bun.spawnSync(['bun', '-e', code], {
    env: { ...process.env, VITE_STORE_BUILD: '', VITE_CHANNEL: '', ...env },
  });
  const out = r.stdout.toString().trim().split('\n').pop() ?? '';
  if (!out) throw new Error(r.stderr.toString());
  return JSON.parse(out) as T;
};

describe('A7.1: chat commissions say "payment" in a store build, and the form is not there', () => {
  const code = `
    const React = await import('react'); const { renderToStaticMarkup } = await import('react-dom/server');
    const c = await import('./src/mobile/chat/CommissionCard.tsx'); const m = await import('./src/mobile/chat/commissions.ts');
    const html = renderToStaticMarkup(React.createElement(c.CommissionComposer, { ticker: 'T', client: {}, initial: { assignee: null, draft: 'x' }, onClose() {}, onPosted() {}, createEnabled: true }));
    const d = { commission: { status: 'draft', created_by: 'alice', assignee: null }, escrow: null, proposals: [], entries: [] };
    console.log(JSON.stringify({ html, wait: m.cardAction(d, 'bob', 0, new Date(), true) }));`;
  test('store: /commission shows only the pause line even when creating is on; the card waits for a "payment"', () => {
    for (const env of STORE_ENVS) {
      const r = runA7<{ html: string; wait: { label?: string } }>(code, env);
      expect(r.html).toContain('data-commissions-paused');
      expect(r.html).not.toMatch(/reward/i);
      expect(r.wait).toEqual({ kind: 'wait', label: 'Waiting for the poster to lock the payment' });
    }
  }, 60_000);
  test('bWalletX: the form and its words are unchanged', () => {
    const r = runA7<{ html: string; wait: { label?: string } }>(code, {});
    expect(r.html).toContain('placeholder="Reward, e.g. 10M"');
    expect(r.html).not.toContain('data-commissions-paused');
    expect(r.wait).toEqual({ kind: 'wait', label: 'Waiting for the poster to lock the reward' });
  }, 60_000);
  test('the form sits behind the literal TOKEN_ROOMS_ENABLED, so Rollup drops it from a store bundle', () => {
    const s = srcOf('./chat/CommissionCard.tsx');
    expect(s).toContain(
      'if (TOKEN_ROOMS_ENABLED && (props.createEnabled ?? COMMISSIONS_CREATE_ENABLED))\n    return <CommissionForm {...props} createEnabled />;',
    );
    expect(s.match(/<CommissionForm\b/g)).toHaveLength(1);
    expect(s).not.toMatch(/export function CommissionForm/);
  });
});

describe('A7.2: Feed lock is "Lock BSV on this post" in a store build, with no backing words', () => {
  const f = () => srcOf('./feed/FeedPage.tsx');
  test('the title, button label, intro and note pick their words with the literal MARKET_ENABLED', () => {
    const s = f();
    expect(s).toContain("const LOCK_TITLE = MARKET_ENABLED ? 'Lock BSV to back this post' : 'Lock BSV on this post';");
    expect(s).toContain('aria-label={LOCK_TITLE}');
    expect(s).toContain('<Sheet title={LOCK_TITLE} onClose={onClose}>');
    expect(s.match(/Lock BSV to back this post/g)).toHaveLength(1); // only in the bWalletX branch
    // The note: bWalletX's sentence unchanged; the store says the coins stay yours and locking shows support.
    expect(s).toMatch(
      /\{MARKET_ENABLED\s*\? 'Locking backs a post; it earns nothing\.'\s*: 'Locking shows support for the post\. The coins stay yours\.'\}/,
    );
    // The intro: bWalletX "Back <name>'s post with your own coins", the store "Lock your own coins on <name>'s post".
    const intro =
      /\{MARKET_ENABLED \? \(\s*<p[^>]*>\s*Back <AuthorName[\s\S]*?<\/p>\s*\) : \(\s*<p[^>]*>([\s\S]*?)<\/p>\s*\)\}/.exec(
        s,
      );
    expect(intro).not.toBeNull();
    const store = intro![1].replace(/\s+/g, ' ');
    expect(store).toContain('Lock your own coins on <AuthorName name={post.author.name} className="" /> \'s post.');
    expect(store).not.toMatch(/\bback/i);
  });
  test('the store words pass the store word list; the bWalletX words are the ones the A6 check flagged', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    for (const t of [
      'Lock BSV on this post',
      'Locking shows support for the post. The coins stay yours.',
      "Lock your own coins on … 's post. Nothing is sent to anyone: the BSV is locked in your wallet, and the post shows how much is locked on it.",
    ])
      expect(storeBannedWord(t)).toBeNull();
    expect(storeBannedWord('Lock BSV to back this post')).toBe('back this');
    expect(storeBannedWord('Locking backs a post; it earns nothing.')).toBe('earns');
  });
});

describe('A7.3, A7.4: bMint says "keep it or send it" and Media "mint or receive" in a store build', () => {
  test('both lines pick their words with the literal MARKET_ENABLED; bWalletX keeps its words', () => {
    expect(srcOf('./bmint/Studio.tsx')).toMatch(
      /\{MARKET_ENABLED\s*\? 'It sits in your vault as yours: keep it, send it or sell it\.'\s*: 'It sits in your vault as yours: keep it or send it\.'\}/,
    );
    expect(srcOf('./media/MediaSection.tsx')).toMatch(
      /\{MARKET_ENABLED\s*\? 'Music, video and pictures you buy or mint live here and play from here\.'\s*: 'Music, video and pictures you mint or receive live here and play from here\.'\}/,
    );
  });
  test('the store lines pass the store word list; the bWalletX lines are the ones the A6 check flagged', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    expect(storeBannedWord('It sits in your vault as yours: keep it or send it.')).toBeNull();
    expect(storeBannedWord('Music, video and pictures you mint or receive live here and play from here.')).toBeNull();
    expect(storeBannedWord('It sits in your vault as yours: keep it, send it or sell it.')).toBe('sell');
    expect(storeBannedWord('Music, video and pictures you buy or mint live here and play from here.')).toBe('buy');
  });
  test('the literal flag gives the store line in every store env and the bWalletX line otherwise', () => {
    const code = `const s = await import('./src/mobile/storeBuild.ts');
      console.log(JSON.stringify(s.MARKET_ENABLED ? 'keep it, send it or sell it' : 'keep it or send it'));`;
    for (const env of STORE_ENVS) expect(runA7<string>(code, env)).toBe('keep it or send it');
    expect(runA7<string>(code, {})).toBe('keep it, send it or sell it');
  }, 60_000);
});

describe('A7.5: listings made elsewhere on the same seed read as state in a store build', () => {
  test('RelayX recovery: the listed group is "Listed on RelayX" in a store build, word for word in bWalletX', () => {
    const code = `const r = await import('./src/sweep/relayxRecover.ts');
      console.log(JSON.stringify(r.groupFound([{ title: 'NPG #1', collection: '', listed: { price: 1 } }]).map((g) => g.title)));`;
    for (const env of STORE_ENVS) expect(runA7<string[]>(code, env)).toEqual(['Listed on RelayX']);
    expect(runA7<string[]>(code, {})).toEqual(['Listed for sale on RelayX']);
  }, 60_000);
  test('RelayX card, RelayX empty note, NFT library chip and OrdLock v1 note pick their words with MARKET_ENABLED', () => {
    const r = srcOf('./sweep/RelayxRecoverScreen.tsx');
    expect(r).toContain(
      "{MARKET_ENABLED ? 'Listed for sale on RelayX' : 'Listed on RelayX'} at {bsv(f.listed.price)} BSV",
    );
    expect(r).toMatch(
      /\{MARKET_ENABLED\s*\? "Check these are your RelayX words, not another wallet's\. NFTs listed for sale on RelayX show here while their listing's cancel output is still at these words\."\s*: "Check these are your RelayX words, not another wallet's\. NFTs listed on RelayX show here while their listing's cancel output is still at these words\."\}/,
    );
    expect(r.match(/for sale/g)).toHaveLength(2); // both in bWalletX branches
    const n = srcOf('./nfts/NftLibraryPage.tsx');
    expect(n).toContain("{MARKET_ENABLED ? 'Listed for sale' : 'Listed elsewhere'} {listedCount}");
    expect(n).toMatch(
      /\{MARKET_ENABLED\s*\? 'This NFT sits in an old OrdLock v1 listing\. 1Sat withdrew that contract, so it isn’t for sale and can’t be sent from here\.'\s*: 'This NFT sits in an old OrdLock v1 listing\. 1Sat withdrew that contract, so it can’t be sent from here\.'\}/,
    );
    expect(n.match(/for sale/g)).toHaveLength(2);
  });
  test('History: a listing of ours that ended reads "listing ended" in a store build; bWalletX says sold / cancelled', () => {
    const code = `
      const { default: fixtures } = await import('./src/mobile/wallet/fixtures/marketTxs.json');
      const h = await import('./src/mobile/wallet/historyEvents.ts');
      const t = await import('./src/mobile/wallet/txHistory.ts'); const f = await import('./src/mobile/wallet/txHistoryFetch.ts');
      const tx = (p) => f.toRawTx(Object.values(fixtures).find((x) => x.txid.startsWith(p)));
      const LIST = tx('f49e09fa'), BUY = tx('7cac90cb'); const seller = LIST.vout[3].addresses[0];
      const fund = [...new Set(LIST.vin.map((i) => i.txid))].map((txid) => ({ txid, time: 1700000000, confirmations: 100,
        vin: [{ txid: '0'.repeat(64), vout: 0 }],
        vout: Array.from({ length: Math.max(...LIST.vin.filter((i) => i.txid === txid).map((i) => i.vout)) + 1 }, (_, n) => ({ n,
          sats: LIST.vin.some((i) => i.txid === txid && i.vout === n) ? 33000000 : 0,
          addresses: LIST.vin.some((i) => i.txid === txid && i.vout === n) ? [seller] : [] })) }));
      const txs = [LIST, BUY, ...fund]; const own = new Set([seller]); const local = new Map();
      const rows = t.buildRows(txs, own, local, 0); const byId = new Map(txs.map((x) => [x.txid, x]));
      const prev = t.ownOutputs([...byId.values()], own);
      const ctx = { own, prev, listings: h.findListings([...byId.values()], prev) };
      const sale = rows.map((r) => h.classifyEvent(r, byId.get(r.txid), undefined, ctx)).find((r) => r.txid === BUY.txid);
      console.log(JSON.stringify({ type: sale.type, label: sale.label, amountSats: sale.amountSats }));`;
    for (const env of STORE_ENVS)
      expect(runA7(code, env)).toEqual({ type: 'sell', label: 'token listing ended', amountSats: 20_400_000 });
    expect(runA7(code, {})).toEqual({ type: 'sell', label: 'token sold', amountSats: 20_400_000 });
    expect(srcOf('./wallet/historyEvents.ts')).toMatch(
      /label: MARKET_ENABLED\s*\? `\$\{asset\.kind === 'nft' \? 'NFT' : 'token'\} \$\{back \? 'listing cancelled' : 'sold'\}`\s*: `\$\{asset\.kind === 'nft' \? 'NFT' : 'token'\} listing ended`,/,
    );
  }, 60_000);
  test('Notifications: no Sales row in a store build; a taken listing still notifies, under Incoming payments', () => {
    const code = `const n = await import('./src/mobile/notify/notify.ts');
      const fmt = (s) => s + ' sats'; const item = { id: 'sale:x', kind: 'sale', title: '', body: '', at: 0, read: false };
      const on = Object.fromEntries(n.CATEGORIES.map((c) => [c, true]));
      console.log(JSON.stringify({ cats: n.CATEGORIES, cat: n.KIND_CATEGORY.sale, labels: n.CATEGORIES.map((c) => n.CATEGORY_LABELS[c].label),
        priced: n.saleNotice(5000, fmt), unpriced: n.saleNotice(0, fmt),
        shown: n.allowed([item], on).length, offWithPayments: n.allowed([item], { ...on, payments: false }).length }));`;
    for (const env of STORE_ENVS) {
      const r = runA7<Record<string, unknown>>(code, env);
      expect(r.cats).not.toContain('sales');
      expect(r.labels).not.toContain('Sales');
      expect(r.cat).toBe('payments');
      expect(r.priced).toEqual({
        title: 'An item you listed elsewhere has left your wallet',
        body: 'It was listed at 5000 sats',
      });
      expect(r.unpriced).toEqual({
        title: 'An item you listed elsewhere has left your wallet',
        body: 'It left through a listing made elsewhere',
      });
      expect([r.shown, r.offWithPayments]).toEqual([1, 0]);
    }
    const x = runA7<Record<string, unknown>>(code, {});
    expect(x.cats).toEqual(['bmail', 'social', 'mentions', 'chat', 'calls', 'payments', 'sales']);
    expect(x.cat).toBe('sales');
    expect(x.priced).toEqual({ title: 'Your listing sold', body: 'Sold for 5000 sats' });
    expect(x.unpriced).toEqual({ title: 'Your listing sold', body: 'A buyer took your listing' });
    expect(x.shown).toBe(1);
    expect(srcOf('./notify/engine.ts')).toContain("kind: 'sale',\n          ...saleNotice(price, formatSatsShort),");
  }, 60_000);
  test('every store line passes the store word list', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    for (const t of [
      'Listed on RelayX',
      'Listed elsewhere',
      "Check these are your RelayX words, not another wallet's. NFTs listed on RelayX show here while their listing's cancel output is still at these words.",
      'This NFT sits in an old OrdLock v1 listing. 1Sat withdrew that contract, so it can’t be sent from here.',
      'NFT listing ended',
      'An item you listed elsewhere has left your wallet',
      'It was listed at 1,000 sats',
      'It left through a listing made elsewhere',
    ])
      expect(storeBannedWord(t)).toBeNull();
  });
});

describe('A7.6: the Ask b "Exchange search" add-on is not offered in a store build, and a stored "on" is ignored', () => {
  const code = `const b = await import('./src/mobile/bweb/bweb.ts');
    const s = b.parseBWeb({ addOns: { names: true, exchange: true, bmail: false, feed: false } });
    console.log(JSON.stringify({ ids: b.ADD_ON_IDS, labels: b.ADD_ONS.map((a) => a.label), on: b.enabledAddOns(s), ctx: b.bwebContext(s) }));`;
  type R = { ids: string[]; labels: string[]; on: string[]; ctx: string };
  test('store: not listed, not enabled, not in b instructions', () => {
    for (const env of STORE_ENVS) {
      const r = runA7<R>(code, env);
      expect(r.ids).toEqual(['names', 'bmail', 'feed']);
      expect(r.labels.join(' ')).not.toMatch(/exchange/i);
      expect(r.on).toEqual(['names']);
      expect(r.ctx).toContain('- Names:');
      expect(r.ctx).not.toMatch(/exchange/i);
    }
  }, 60_000);
  test('bWalletX: the add-on, its words and its place in the list are unchanged', () => {
    const r = runA7<R>(code, {});
    expect(r.ids).toEqual(['names', 'exchange', 'bmail', 'feed']);
    expect(r.labels).toEqual(['Names', 'Exchange search', 'bMail drafting', 'Feed summaries']);
    expect(r.on).toEqual(['names', 'exchange']);
    expect(r.ctx).toContain(
      '- Exchange search: help the user find tokens, apps and strategies on the Exchange (/m/exchange).',
    );
  }, 60_000);
});

describe('A7.8, A7.9, A7.11: pairing, site token balance and prove-holdings sheets in a store build', () => {
  test('site token balance sheet: reading the balance only in a store build; bWalletX word for word', () => {
    const code = `const t = await import('./src/services/siteTokens.ts'); console.log(JSON.stringify(t.balanceAccessText('example.com', '$TEST')));`;
    for (const env of STORE_ENVS)
      expect(runA7<string>(code, env)).toBe(
        'example.com wants to see your $TEST balance. It sees how many you hold and where, nothing else. It cannot move them without asking you.',
      );
    expect(runA7<string>(code, {})).toBe(
      'example.com wants to see your $TEST balance, so it can offer to sell them for you. It sees how many you hold and where, nothing else. It cannot move them without asking you.',
    );
    expect(srcOf('../services/siteTokens.ts')).toContain('description: balanceAccessText(site, name),');
  }, 60_000);
  test('prove holdings: "so the site can check what you hold" in a store build; bWalletX keeps rooms and swaps', () => {
    const code = `const React = await import('react'); const { renderToStaticMarkup } = await import('react-dom/server');
      const p = await import('./src/pages/requests/ProveHoldingsRequest.tsx');
      const { ThemeProvider } = await import('./src/contexts/providers/ThemeProvider.tsx');
      const page = React.createElement(p.ProveHoldingsRequestPage, { request: { originator: 'bchatx.com', requestID: 'r1' }, onResponse() {} });
      console.log(JSON.stringify(renderToStaticMarkup(React.createElement(ThemeProvider, null, page))));`;
    for (const env of STORE_ENVS) {
      const html = runA7<string>(code, env);
      expect(html).toContain(
        'bchatx.com can then see which wallet addresses hold your tokens, so the site can check what you hold. Your wallet signs a message for each one. Nothing is spent.',
      );
      expect(html).not.toMatch(/swap|rooms/i);
    }
    expect(runA7<string>(code, {})).toContain(
      'bchatx.com can then see which wallet addresses hold your tokens, so your rooms and swaps work. Your wallet signs a message for each one. Nothing is spent.',
    );
  }, 60_000);
  test('CLI pairing: "Sending needs an agent account" in a store build, by the literal MARKET_ENABLED', () => {
    expect(srcOf('./pair/CliPairConfirm.tsx')).toMatch(
      /\{MARKET_ENABLED\s*\? 'Trading and sending need an agent account \(Settings › Agents\)\. Turn on Mint NFTs to pair this account for minting only\.'\s*: 'Sending needs an agent account \(Settings › Agents\)\. Turn on Mint NFTs to pair this account for minting only\.'\}/,
    );
  });
  test('the store lines pass the store word list', async () => {
    const { storeBannedWord } = await import('./storeBuild');
    for (const t of [
      'Sending needs an agent account (Settings › Agents). Turn on Mint NFTs to pair this account for minting only.',
      'x wants to see your $T balance. It sees how many you hold and where, nothing else. It cannot move them without asking you.',
      'x can then see which wallet addresses hold your tokens, so the site can check what you hold.',
    ])
      expect(storeBannedWord(t)).toBeNull();
  });
});

describe('A7.10: p2p swaps (and prove holdings) cannot reach the wallet in a store build', () => {
  // A store build is only the phone app (channel-build.sh: STORE=1 for ios-store / android-play, both `build:mobile`).
  // On the phone a site reaches the wallet only through handleSiteCall (dApp browser, bApp frames, paired sessions),
  // which admits BRC-100 calls, mintPrivate and the read-only balance summary only in a store build. bWalletX also
  // admits private offers (window.CWI.swap) from bChatX (PRIVATE_OFFERS_ENABLED, owner 5 Dec 2026); a store build
  // folds that branch away, so the refusal below is exactly the one it always was.
  const code = `const d = await import('./src/mobile/dappBrowser.ts'); const reached = [];
    d.__setSiteGateForTests({ check: async () => null, lastVerification: () => null });
    d.initDappBrowser(() => ({ runtime: { sendMessage: (m) => (reached.push(m.action), Promise.resolve({ success: true })) } }));
    const out = {};
    for (const a of ['bwxSwapOffer', 'bwxSwapAccept', 'bwxSwapRelease', 'bwxProveHoldings'])
      out[a] = await d.handleSiteCall('https://www.bchatx.com', 'https://www.bchatx.com/room/X', a, {}).then(() => 'reached', (e) => String(e?.message ?? e));
    console.log(JSON.stringify({ out, reached }));`;
  type R = { out: Record<string, string>; reached: string[] };
  test('a store build: handleSiteCall refuses every swap and prove-holdings call from bChatX before the wallet is asked', () => {
    for (const env of STORE_ENVS) {
      const r = runA7<R>(code, env);
      expect(r.reached).toEqual([]);
      for (const [a, msg] of Object.entries(r.out)) expect(msg).toBe(`Unsupported request: ${a}`);
    }
  }, 60_000);
  test('bWalletX: private offers from bChatX reach the wallet; prove holdings is still refused', () => {
    const r = runA7<R>(code, {});
    expect(r.reached).toEqual(['bwxSwapOffer', 'bwxSwapAccept', 'bwxSwapRelease']);
    expect(r.out).toEqual({
      bwxSwapOffer: 'reached',
      bwxSwapAccept: 'reached',
      bwxSwapRelease: 'reached',
      bwxProveHoldings: 'Unsupported request: bwxProveHoldings',
    });
  }, 60_000);
  test('the phone branch is behind the literal PRIVATE_OFFERS_ENABLED flag', () => {
    expect(srcOf('./dappBrowser.ts')).toContain(
      'if (PRIVATE_OFFERS_ENABLED && !paired && isSwapAction(type)) return siteSwap(o, url, type, params, key.originator);',
    );
    expect(srcOf('./storeBuild.ts')).toMatch(
      /export const PRIVATE_OFFERS_ENABLED: boolean = !\(\s*import\.meta\.env\.VITE_STORE_BUILD === '1' \|\|\s*import\.meta\.env\.VITE_CHANNEL === 'ios-store' \|\|\s*import\.meta\.env\.VITE_CHANNEL === 'android-play'\s*\);/,
    );
    expect(srcOf('../background.ts')).toContain(
      'if (PRIVATE_OFFERS_ENABLED && (message?.action === PRIVATE_OFFER_HELD || message?.action === PRIVATE_OFFER_WITHDRAW)) {',
    );
    expect(srcOf('./chat/PendingDocBanner.tsx')).toMatch(/const withdrawable =\s*PRIVATE_OFFERS_ENABLED &&/);
    // The background's site-swap calls too: since #702 the release path reaches the withdraw code (5.2.75 store grep).
    expect(srcOf('../background.ts')).toMatch(
      /if \(isSwapAction\(message\?\.action\)\) \{[\s\S]{0,400}?if \(!PRIVATE_OFFERS_ENABLED\) \{\s*sendResponse\(\{ type: message\.action, success: false, error: 'Unsupported request' \}\);\s*return true;\s*\}\s*void runSiteSwap\(/,
    );
  });
  test('the gate, the call sites and the store channels are as the allowlist reason says', () => {
    expect(srcOf('./dappBrowser.ts')).toContain(
      // getBalanceSummary and getCollectiblesSummary (services/balanceSummary.ts, services/collectiblesSummary.ts) are the
      // read-only calls added: totals, or NFTs by origin, each behind its own per-site grant. proveCollectible
      // (services/collectibleProof.ts) signs a fixed text that one NFT is held: it moves nothing.
      '  if (\n    !isCWIEventName(type) &&\n    !isMintPrivateAction(type) &&\n    !isBalanceSummaryAction(type) &&\n    !isCollectiblesSummaryAction(type) &&\n    !isProveCollectibleAction(type)\n  )\n    throw refused(`Unsupported request: ${type}`, UNSUPPORTED_CODE);',
    );
    const callers = ['./dappBrowser.ts', './bappFrame/BappFrameHost.tsx', './pair/sessions.ts'];
    for (const f of callers) expect(srcOf(f)).toContain('handleSiteCall(');
    expect(srcOf('../content.ts')).toContain('isSwapAction(type)');
    const ch = readFileSync(new URL('../../scripts/channel-build.sh', import.meta.url), 'utf8');
    expect(ch).toContain('ios-store | android-play) STORE=1 ;;');
    expect(ch).toContain('VITE_CHANNEL=$CH VITE_STORE_BUILD=${STORE:+1} pnpm build:mobile');
  });
  test('the allowlist keeps the two swap descriptions with that gate as the reason', () => {
    const allow = JSON.parse(readFileSync(new URL('../../scripts/store-bundle-allow.json', import.meta.url), 'utf8'))
      .allow as { chunk: string; match?: string; reason: string }[];
    for (const m of ['Swap offer closed', 'Swap ${']) {
      const e = allow.find((a) => a.chunk === 'background' && a.match === m);
      expect(e?.reason).toContain('Unreachable in a store build');
      expect(e?.reason).toContain('handleSiteCall');
    }
  });
});

describe('A7.7: Portfolio "vs market" is price data, kept in both editions (CTO, 16 Nov)', () => {
  test('the screen reads BSV / BTC prices only and links to no marketplace', () => {
    const m = srcOf('./portfolio/market.ts');
    expect(m).toContain("const CG = 'https://api.coingecko.com/api/v3/coins';");
    expect(m).toContain("const WOC = 'https://api.whatsonchain.com/v1/bsv/main/exchangerate/historical';");
    expect(m.match(/https:\/\/[^'"`\s]+/g)?.every((u) => /coingecko\.com|whatsonchain\.com/.test(u))).toBe(true);
    const p = srcOf('./portfolio/PortfolioScreen.tsx');
    expect(p).not.toMatch(/\/m\/(exchange|market)|MarketPage|marketTradingEnabled/);
    for (const t of [
      'Portfolio vs market',
      "'vs market'",
      "Market prices aren't reachable",
      'with no market price here',
    ])
      expect(p).toContain(t);
  });
  test('its three allowlist entries say why', () => {
    const allow = JSON.parse(readFileSync(new URL('../../scripts/store-bundle-allow.json', import.meta.url), 'utf8'))
      .allow as { chunk: string; match?: string; reason: string }[];
    for (const m of ['vs market', 'Market prices', 'with no market price here'])
      expect(allow.find((a) => a.chunk === 'PortfolioScreen' && a.match === m)?.reason).toContain(
        'price data, not a marketplace (CTO, 16 Nov)',
      );
  });
});

describe('SCAMCITY_DROPS_ENABLED: Scam City drops are off by default and never in a store build', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const expr = (name: string) =>
    new RegExp(`export const ${name}: boolean =([^;]*);`, 's')
      .exec(src('./storeBuild.ts'))![1]
      .replace(/import\.meta\.env/g, 'env');
  const enabled = (env: Record<string, string>) =>
    new Function('env', `return (${expr('SCAMCITY_DROPS_ENABLED')});`)(env) as boolean;
  const live = (env: Record<string, string>) =>
    new Function('env', 'SCAMCITY_DROPS_ENABLED', `return (${expr('SCAMCITY_DROPS_LIVE')});`)(
      env,
      enabled(env),
    ) as boolean;
  test.each([
    [{}, false, false],
    [{ VITE_SCAMCITY_DROPS: '0' }, false, false],
    [{ VITE_SCAMCITY_DROPS: 'test' }, true, false],
    [{ VITE_SCAMCITY_DROPS: '1' }, true, true],
    [{ VITE_SCAMCITY_DROPS: '1', VITE_STORE_BUILD: '1' }, false, false],
    [{ VITE_SCAMCITY_DROPS: '1', VITE_CHANNEL: 'ios-store' }, false, false],
    [{ VITE_SCAMCITY_DROPS: 'test', VITE_CHANNEL: 'android-play' }, false, false],
  ])('%o → enabled %p, live %p', (env, on, isLive) => {
    expect(enabled(env)).toBe(on);
    expect(live(env)).toBe(isLive);
  });
  test('the drops code is reached only through lazy imports behind the literal flag', () => {
    expect(src('./notify/NotifyEngine.tsx')).toMatch(
      /SCAMCITY_DROPS_ENABLED\s*\?\s*lazy\(\(\) => import\('\.\.\/drops\/DropsHost'\)\)/,
    );
    expect(src('./pots/PotsScreen.tsx')).toMatch(
      /SCAMCITY_DROPS_ENABLED\s*\?\s*lazy\(\(\) => import\('\.\.\/drops\/DropsScreen'\)\)/,
    );
  });
});

describe('A7: no allowlist entry is left as a FOLLOW-UP', () => {
  test('every reason is a checked fact', () => {
    const raw = readFileSync(new URL('../../scripts/store-bundle-allow.json', import.meta.url), 'utf8');
    expect(raw).not.toMatch(/follow-up/i);
  });
});
