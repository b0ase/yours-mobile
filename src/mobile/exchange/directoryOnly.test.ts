import { beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OneSatContext } from '@1sat/actions';
import {
  DIRECTORY_ONLY_IDS,
  DIRECTORY_ONLY_REFUSAL,
  SCAMMERS_ID,
  assertNotDirectoryOnly,
  directoryEntry,
  isDirectoryOnly,
  isDirectoryOnlyTicker,
  normDirectoryId,
} from './directoryOnly';
import { DirectoryCard } from './DirectoryCard';
import { TradeView } from './TradeView';
import { tokenActionIds } from './rowActions';
import { exchangeView, tradeRoute } from './exchangeData';
import { tokenPageLinks } from '../tokens/tokenIdentity';
import { SCAMMERS_TOKEN_ID } from '../deals/royaltyGrant';
import { buildListingScript, sellTargetFor } from '../sell/sell';
import { checkedPurchaseContext } from '../p2p/checkedPurchase';
import { parseThen, bsvexUrl } from '../swap/swapLink';
import { mergeTokens } from '../feed/reels/bexCards';
import { prepareTrade, type Wallet } from '../market/launchpad/client';
import { storeBannedWord } from '../storeBuild';
import { markAgentAccount } from '../agents/agentAccounts';
import { runAgentAction } from '../agents/agentTrade';
import { AgentCallError, handleAgentCall, makeGrant, type AgentDeps } from '../pair/agentPairing';
import { keepGlobals } from '../../testing/stubGlobals';

// bun runs every test file in one process: put back the globals this file swaps so they can't leak into the next.
keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

// Real $SCAM deploy (tokenIdentity.test.ts): an ordinary token whose behaviour must not change.
const OTHER = '8353949b27e8e16025702ce2b5d9b1ac2dad56d725eb2a38761974a857d98804_0';
const ADDR = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';

// Anything that would put a price, a market or a payout on screen. The card says "Not sold or priced by the issuer" and nothing else.
const MARKET_WORDS =
  /\bbuy\b|\bsell\b|\blist\b|listing|swap|price|order book|chart|\bsats?\b|\bBSV\b|\$\d|usd|contact|message|my listings|profit|holder|royalt|\block|payout|dividend|return/i;

// A wallet that throws if anything reads it: a refusal must come before the wallet is touched.
const untouchable = new Proxy({} as OneSatContext, {
  get: () => {
    throw new Error('wallet touched');
  },
});

describe('isDirectoryOnly: one source of truth', () => {
  test('$SCAMMERS is the royalty grant token id', () => {
    expect(SCAMMERS_ID).toBe(SCAMMERS_TOKEN_ID);
    expect([...DIRECTORY_ONLY_IDS]).toEqual([SCAMMERS_ID]);
  });
  test('normalises txid.vout, case, spaces and a room key prefix, as tokenIdentity does', () => {
    expect(isDirectoryOnly(SCAMMERS_ID)).toBe(true);
    expect(isDirectoryOnly(SCAMMERS_ID.toUpperCase())).toBe(true);
    expect(isDirectoryOnly(` ${SCAMMERS_ID.replace('_', '.')} `)).toBe(true);
    expect(isDirectoryOnly(`bsv21:${SCAMMERS_ID}`)).toBe(true);
    expect(normDirectoryId(SCAMMERS_ID.toUpperCase().replace('_', '.'))).toBe(SCAMMERS_ID);
  });
  test('every other token, and anything that is not an id, is not', () => {
    expect(isDirectoryOnly(OTHER)).toBe(false);
    // Same txid, another vout: a different token.
    expect(isDirectoryOnly(SCAMMERS_ID.replace(/_0$/, '_1'))).toBe(false);
    // tokenIdentity.test.ts's look-alike id.
    expect(isDirectoryOnly('1d468d38' + 'ab'.repeat(26) + 'c479_0')).toBe(false);
    for (const bad of ['SCAMMERS', '$SCAMMERS', '', null, undefined, 42, SCAMMERS_ID.slice(1), `${SCAMMERS_ID}x`])
      expect(isDirectoryOnly(bad)).toBe(false);
  });
  test('the entry: ticker, issuer and an https room link', () => {
    const e = directoryEntry(SCAMMERS_ID.toUpperCase())!;
    expect(e).toMatchObject({ id: SCAMMERS_ID, ticker: 'SCAMMERS', issuer: 'The Bitcoin Corporation Ltd' });
    expect(new URL(e.roomUrl).protocol).toBe('https:');
    expect(directoryEntry(OTHER)).toBeNull();
  });
  test('tickers: only for links that name one', () => {
    expect(isDirectoryOnlyTicker('$scammers')).toBe(true);
    expect(isDirectoryOnlyTicker('SCAM')).toBe(false);
    expect(isDirectoryOnlyTicker('')).toBe(false);
  });
  test('the refusal is plain and store-safe (sell.ts and checkedPurchase.ts ship in every edition)', () => {
    expect(storeBannedWord(DIRECTORY_ONLY_REFUSAL)).toBeNull();
    expect(DIRECTORY_ONLY_REFUSAL).not.toMatch(MARKET_WORDS);
    expect(() => assertNotDirectoryOnly(SCAMMERS_ID)).toThrow(DIRECTORY_ONLY_REFUSAL);
    expect(() => assertNotDirectoryOnly(OTHER)).not.toThrow();
  });
});

describe('TradeView: a directory card, no market', () => {
  const noop = () => undefined;
  const render = (id: string) =>
    renderToStaticMarkup(
      createElement(TradeView, { id, rate: 50, fav: false, onFav: noop, onBack: noop, onPick: noop }),
    );
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ');

  test('/exchange/<$SCAMMERS> renders only the directory card', () => {
    const html = render(SCAMMERS_ID);
    expect(html).toBe(
      renderToStaticMarkup(createElement(DirectoryCard, { entry: directoryEntry(SCAMMERS_ID)!, onBack: noop })),
    );
    expect(html).toContain('data-testid="directory-card"');
    expect(html).toContain('$SCAMMERS');
    expect(html).toContain('Issued by The Bitcoin Corporation Ltd');
    expect(html).toContain('Not sold or priced by the issuer.');
    expect(html).not.toContain('Not for sale');
    expect(html).toContain('href="https://scammerscartel.com"');
  });
  test('the card has no price, chart, order book, Buy, Sell, List, Swap, sellers or contact', () => {
    const t = text(render(SCAMMERS_ID.replace('_', '.').toUpperCase()));
    // the one fixed line names pricing only to say the issuer doesn't do it
    expect(t.replace('Not sold or priced by the issuer.', '')).not.toMatch(MARKET_WORDS);
    // No fiat or BSV amounts at all.
    expect(t).not.toMatch(/\$\s?\d|\d\s?BSV/);
  });
  test('the wallet deep link still routes to /exchange/<id>, which now renders the card', () => {
    const { route } = tokenPageLinks(SCAMMERS_ID)!;
    expect(route).toBe(tradeRoute(SCAMMERS_ID));
    expect(exchangeView(route.slice('/m/exchange'.length))).toEqual({ tab: 'trade', id: SCAMMERS_ID });
  });
});

describe('every other buy, sell, list and swap path refuses it', () => {
  beforeEach(() => mem.clear());

  test('Exchange rows: Chat only, no Buy or Sell (other tokens unchanged)', () => {
    expect(tokenActionIds(SCAMMERS_ID, new Set([SCAMMERS_ID]))).toEqual(['chat']);
    expect(tokenActionIds(OTHER, new Set([OTHER]))).toEqual(['buy', 'sell', 'chat']);
    expect(tokenActionIds(OTHER, null)).toEqual(['buy', 'chat']);
  });

  test('sell sheet target and the listing script', () => {
    const held = [{ id: SCAMMERS_ID, sym: 'SCAMMERS', dec: 0, all: { confirmed: 5n } }];
    expect(sellTargetFor(held, SCAMMERS_ID)).toBeNull();
    expect(sellTargetFor([{ ...held[0], id: OTHER }], OTHER)?.heldRaw).toBe(5n);
    expect(() => buildListingScript(SCAMMERS_ID, 1n, ADDR, ADDR, 100)).toThrow(DIRECTORY_ONLY_REFUSAL);
    expect(() => buildListingScript(SCAMMERS_ID.replace('_', '.'), 1n, ADDR, ADDR, 100)).toThrow(
      DIRECTORY_ONLY_REFUSAL,
    );
    expect(() => buildListingScript(OTHER, 1n, ADDR, ADDR, 100)).not.toThrow();
  });

  test('a checked purchase is refused before the wallet is read', async () => {
    const shown = { tokenId: SCAMMERS_ID, outpoint: `${'cd'.repeat(32)}.0`, amount: 1n, priceSats: 100 };
    await expect(checkedPurchaseContext(untouchable, shown)).rejects.toThrow(DIRECTORY_ONLY_REFUSAL);
  });

  test('Swap: never a hand-off hop, by id or ticker', () => {
    expect(parseThen(`bsvex:${SCAMMERS_ID}`)).toBeNull();
    expect(parseThen('bsvex:$SCAMMERS')).toBeNull();
    expect(bsvexUrl(`bsvex:${SCAMMERS_ID}`, 0.01, 'x')).toBeNull();
    expect(parseThen(`bsvex:${OTHER}`)).toBe(`bsvex:${OTHER}`);
    expect(parseThen('bsvex:scam')).toBe('bsvex:SCAM');
  });

  test('Feed › bExchange reel: no card', () => {
    const board = [
      { id: SCAMMERS_ID, title: '$SCAMMERS', icon: null, outputs: 3 },
      { id: OTHER, title: '$SCAM', icon: null, outputs: 49 },
    ];
    expect(mergeTokens(board, [], []).map((c) => c.id)).toEqual([OTHER]);
  });

  test('Launchpad: a curve trade is refused before any request', async () => {
    const w = { client: {}, address: ADDR, publicKey: '' } as unknown as Wallet;
    await expect(prepareTrade(w, { id: SCAMMERS_ID, sym: 'SCAMMERS' }, 'buy', 1000n, 0n, 100)).rejects.toThrow(
      DIRECTORY_ONLY_REFUSAL,
    );
  });

  test('agents: b and strategies are refused, live or paper', async () => {
    markAgentAccount('1A', []);
    const r = await runAgentAction(untouchable, '1A', { kind: 'buy', token: SCAMMERS_ID, usd: 1 }, 50);
    expect(r).toEqual({ ok: false, text: DIRECTORY_ONLY_REFUSAL });
  });

  test('paired CLI / MCP buy: refused with a plain message before the price or wallet is read', async () => {
    markAgentAccount('1A', []);
    const deps: AgentDeps = {
      ctx: untouchable,
      currentId: '1A',
      bsvUsd: async () => {
        throw new Error('price read');
      },
      feeRate: () => 100,
    };
    const g = makeGrant('1A', 'trader', ['trade'], 7, Date.now());
    const err = await handleAgentCall(g, 'buy', { tokenId: SCAMMERS_ID, usd: 1 }, deps, false).catch((e) => e);
    expect(err).toBeInstanceOf(AgentCallError);
    expect((err as AgentCallError).code).toBe('NOT_OFFERED');
    expect((err as AgentCallError).message).toBe(DIRECTORY_ONLY_REFUSAL);
    // Another token goes on to the spend path (here: the price read), as before.
    const other = await handleAgentCall(g, 'buy', { tokenId: OTHER, usd: 1 }, deps, false).catch((e) => e);
    expect((other as Error).message).not.toBe(DIRECTORY_ONLY_REFUSAL);
  });
});
