import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CARD_SUPPLY,
  STALE_MS,
  _resetCardLocks,
  autoAnswers,
  claimCard,
  isStale,
  loadCardStates,
  mintForm,
  mintValues,
  mintedOf,
  offerBody,
  offerGate,
  offerPriceSats,
  openAsks,
  parseCards,
  parseOfferReply,
  pctOf,
  releaseCard,
  restoreCards,
  reviewAnswers,
  saveCardState,
  type KV,
  type MintTokenCard,
  type PrivateOfferCard,
} from './askCards';
import { bitsignPaidBackend, parseTurnReply } from './paid';
import { transcript, type AgentMessage } from './agent';
import { tokenCost, validateToken } from '../tokens/token';
import { MAX_ICON_BYTES } from '../tickets/tickets';
import { tokenIconSvg } from '../tokens/tokenIconArt';
import { cardIcon } from './cardIcon';

/** bit-sign PR #870's answer to RB's "minty fresh" request, as /agent/turn sends it. */
const MINTY = {
  text: '"minty fresh" ($MINTY, 1,000,000,000 supply) is ready to mint, then your private offer of 100,000,000 $MINTY (10%) to $scammers for $1.',
  cards: [
    {
      kind: 'mint_token',
      name: 'minty fresh',
      ticker: 'MINTY',
      supply: '1000000000',
      decimals: 0,
      icon: null,
      ask: ['ticker', 'icon'],
    },
    {
      kind: 'private_offer',
      ticker: 'MINTY',
      qty: '100000000',
      pct: '10',
      price: { usd: 1 },
      priceText: '$1',
      to: 'scammers@bwalletx.com',
      toLabel: '$scammers',
      afterMint: true,
    },
  ],
};

let n = 0;
const ids = () => `card-${++n}-xyz`;
const mem = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};
const TOKEN = `${'ab'.repeat(32)}_0`;

beforeEach(() => _resetCardLocks());

describe('card parsing', () => {
  test('reads both cards from bit-sign #870, with device ids', () => {
    const [mint, offer] = parseCards(MINTY, ids) as [MintTokenCard, PrivateOfferCard];
    expect(mint).toMatchObject({ kind: 'mint_token', name: 'minty fresh', ticker: 'MINTY', supply: '1000000000' });
    expect(mint.decimals).toBe(0);
    expect(mint.ask).toEqual(['ticker', 'icon']);
    expect(offer).toMatchObject({ kind: 'private_offer', qty: '100000000', pct: '10', price: { usd: 1 } });
    expect(offer.afterMint).toBe(true);
    expect(mint.id).not.toBe(offer.id);
  });
  test('an old server (no cards) and junk give no cards; the text still reads', () => {
    expect(parseCards({ text: 'hi' })).toEqual([]);
    expect(parseCards(null)).toEqual([]);
    expect(parseCards({ cards: 'nope' })).toEqual([]);
    expect(parseTurnReply({ text: ' hi ' })).toEqual({ text: 'hi', cards: [] });
  });
  test('unknown kinds and malformed cards are dropped, the rest kept', () => {
    const cards = parseCards(
      {
        cards: [
          { kind: 'launch_coin', name: 'x' },
          { kind: 'mint_token', name: '', ticker: 'A', supply: '1' },
          { kind: 'mint_token', name: 'ok', ticker: 'bad ticker!', supply: '1' },
          { kind: 'mint_token', name: 'ok', ticker: 'OK', supply: '-5' },
          { kind: 'mint_token', name: 'ok', ticker: 'OK', supply: '10', decimals: 99 },
          { ...MINTY.cards[1], price: { usd: 1, sats: 5 } },
          { ...MINTY.cards[1], price: { usd: -1 } },
          { ...MINTY.cards[1], qty: null, pct: null },
          { ...MINTY.cards[1], to: 'javascript:alert(1)' },
          'string',
          MINTY.cards[0],
        ],
      },
      ids,
    );
    expect(cards.map((c) => c.kind)).toEqual(['mint_token']);
  });
  test('at most four cards', () => {
    expect(parseCards({ cards: Array(9).fill(MINTY.cards[0]) }, ids)).toHaveLength(4);
  });
  test('an afterMint offer with no mint card beside it is for a token already held', () => {
    const [offer] = parseCards({ cards: [MINTY.cards[1]] }, ids) as [PrivateOfferCard];
    expect(offer.afterMint).toBe(false);
  });
  test('the backend hands cards through with the text', async () => {
    const be = bitsignPaidBackend(async () => MINTY);
    const r = await be.free([{ role: 'user', text: 'mint' }], 'G');
    expect(r.text).toBe(MINTY.text);
    expect(r.cards.map((c) => c.kind)).toEqual(['mint_token', 'private_offer']);
  });
});

describe('mint card', () => {
  const card = parseCards(MINTY, ids)[0] as MintTokenCard;
  test('defaults: the name, ticker from it, 1,000,000,000, 0 decimals, no icon', () => {
    const form = mintForm(card, autoAnswers(card, {}));
    expect(form).toEqual({
      name: 'minty fresh',
      ticker: 'MINTY',
      supply: DEFAULT_CARD_SUPPLY,
      decimals: '0',
      description: '',
    });
    expect(validateToken(form)).toBeNull();
  });
  test('each missing field is asked once; skipped or answered, it never comes back', () => {
    expect(openAsks(card, {})).toEqual(['ticker', 'icon']);
    expect(openAsks(card, { ticker: null })).toEqual(['icon']);
    expect(openAsks(card, { ticker: 'MF', icon: null })).toEqual([]);
    expect(mintValues(card, { ticker: '$mf' }).ticker).toBe('MF');
    expect(mintValues(card, { ticker: null }).ticker).toBe('MINTY');
  });
  test('Mint on auto skips everything still open', () => {
    const a = autoAnswers(card, { ticker: 'MF' });
    expect(a).toEqual({ ticker: 'MF', icon: null });
    expect(openAsks(card, a)).toEqual([]);
    expect(mintValues(card, a)).toEqual({ ticker: 'MF', supply: '1000000000' });
  });
  test('a typed supply is used, grouped or not', () => {
    const c = { ...card, ask: ['supply' as const] };
    expect(mintValues(c, { supply: '21,000,000' }).supply).toBe('21000000');
    expect(mintValues(c, { supply: null }).supply).toBe('1000000000');
  });
});

describe('mint card icon: Make one for me (8 Dec 2026)', () => {
  const card = parseCards(MINTY, ids)[0] as MintTokenCard;
  test('a made icon is the gold icon for the ticker it mints with, and reaches the mint', async () => {
    const ans = reviewAnswers(card, { icon: 'made', iconDesign: 2 }, { ticker: 'MF' }, false);
    expect(ans).toEqual({ icon: 'made', iconDesign: 2, ticker: 'MF' });
    const file = cardIcon(card, ans, null)!;
    expect(file.type).toBe('image/svg+xml');
    expect(await file.text()).toBe(tokenIconSvg('MF', 2));
    expect(file.size).toBeLessThanOrEqual(MAX_ICON_BYTES);
    // The price counts it like an upload: one more inscription on the network fee.
    expect(tokenCost(file.size, 100).networkSats).toBeGreaterThan(tokenCost(0, 100).networkSats);
    expect(tokenCost(file.size, 100).txCount).toBe(2);
  });
  test('an uploaded icon is used as picked; a skipped one is none', () => {
    const picked = new File([new Uint8Array([1, 2, 3])], 'icon.png', { type: 'image/png' });
    expect(cardIcon(card, { icon: 'picked' }, picked)).toBe(picked);
    expect(cardIcon(card, { icon: 'picked' }, null)).toBeNull();
    expect(cardIcon(card, { icon: null }, picked)).toBeNull();
    expect(cardIcon(card, {}, picked)).toBeNull();
  });
  test('Mint on auto has no icon, even one made or picked, and ignores what was typed', () => {
    for (const icon of ['made', 'picked'] as const) {
      const ans = reviewAnswers(card, { icon, iconDesign: 1 }, { ticker: 'TYPED' }, true);
      expect(ans.icon).toBeNull();
      expect(ans.ticker).toBeNull();
      expect(cardIcon(card, ans, new File(['x'], 'a.png', { type: 'image/png' }))).toBeNull();
    }
    expect(reviewAnswers(card, {}, {}, true)).toEqual({ ticker: null, icon: null });
  });
  test('a saved design that is not a small whole number draws design 0', async () => {
    const odd = cardIcon(card, { icon: 'made', iconDesign: -3 as number }, null)!;
    expect(await odd.text()).toBe(tokenIconSvg('MINTY', 0));
  });
});

describe('offer card', () => {
  const [mint, offer] = parseCards(MINTY, ids) as [MintTokenCard, PrivateOfferCard];
  test('locked until the mint card has a token id', () => {
    expect(offerGate(offer, null, [], 60)).toEqual({ kind: 'locked' });
    const g = offerGate(offer, { tokenId: TOKEN, supply: '1000000000' }, [], 60);
    expect(g).toMatchObject({ kind: 'ready', tokenId: TOKEN, qty: '100000000' });
  });
  test('the percentage follows the supply actually minted', () => {
    const g = offerGate(offer, { tokenId: TOKEN, supply: '21000000' }, [], 60);
    expect(g).toMatchObject({ kind: 'ready', qty: '2100000' });
    expect(pctOf('1000000000', '10')).toBe('100000000');
    expect(pctOf('1000', '0.05')).toBeNull();
    expect(pctOf('1000', '12.5')).toBe('125');
  });
  test('USD → sats at the wallet rate, rounded up; no rate, no offer', () => {
    expect(offerPriceSats({ usd: 1 }, 50)).toBe(2_000_000);
    expect(offerPriceSats({ usd: 1 }, 0)).toBeNull();
    expect(offerPriceSats({ sats: 1234 }, 0)).toBe(1234);
    expect(offerPriceSats({ bsv: 0.5 }, 0)).toBe(50_000_000);
    expect(offerGate(offer, { tokenId: TOKEN, supply: '1000000000' }, [], 0)).toEqual({ kind: 'no-rate' });
  });
  test('the private-offers body: recipient as said, token id, whole tokens, sats, utility', () => {
    const g = offerGate(offer, { tokenId: TOKEN, supply: '1000000000' }, [], 50);
    if (g.kind !== 'ready') throw new Error('not ready');
    expect(offerBody(offer, g)).toEqual({
      to: 'scammers@bwalletx.com',
      tokenId: TOKEN,
      qty: '100000000',
      priceSats: 2_000_000,
      class: 'UTILITY',
    });
  });
  test('an offer of a token already held is found by ticker; a bare percentage of it needs an amount', () => {
    const held = { ...offer, afterMint: false };
    expect(offerGate(held, null, [], 50)).toEqual({ kind: 'no-token' });
    expect(offerGate(held, null, [{ tokenId: TOKEN, ticker: 'MINTY' }], 50)).toMatchObject({
      kind: 'ready',
      qty: '100000000',
    });
    expect(offerGate({ ...held, qty: null }, null, [{ tokenId: TOKEN, ticker: '$minty' }], 50)).toEqual({
      kind: 'no-amount',
    });
  });
  test('mintedOf reads the message mint card state', () => {
    expect(mintedOf([mint, offer], {})).toBeNull();
    expect(
      mintedOf([mint, offer], {
        [mint.id]: { phase: 'minted', at: 1, answers: {}, tokenId: TOKEN, ticker: 'MINTY', supply: '5' },
      }),
    ).toEqual({ tokenId: TOKEN, supply: '5' });
  });
  test('the reply must name the room and the document, or nothing is marked sent', () => {
    expect(
      parseOfferReply({
        ticker: 'DM-AB',
        documentId: 'doc-1',
        roomUrl: 'https://bchatx.com/room/DM-AB?doc=doc-1',
        recipient: { handle: 'scammers' },
      }),
    ).toEqual({
      roomTicker: 'DM-AB',
      documentId: 'doc-1',
      roomUrl: 'https://bchatx.com/room/DM-AB?doc=doc-1',
      recipient: 'scammers',
    });
    expect(() => parseOfferReply({ ticker: 'X' })).toThrow();
    expect(parseOfferReply({ ticker: 'X', documentId: 'd1', roomUrl: 'javascript:x' }).roomUrl).toBe('');
  });
});

describe('no double mint or offer', () => {
  test('a second tap is refused while the first runs, and after it is done', () => {
    const kv = mem();
    expect(claimCard('acct', 'c1', 1000, kv)).toBe(true);
    expect(claimCard('acct', 'c1', 1000, kv)).toBe(false);
    saveCardState('acct', 'c1', { phase: 'minting', at: 1000, answers: {} }, kv);
    releaseCard('c1');
    expect(claimCard('acct', 'c1', 2000, kv)).toBe(false);
    saveCardState(
      'acct',
      'c1',
      { phase: 'minted', at: 3000, answers: {}, tokenId: TOKEN, ticker: 'M', supply: '1' },
      kv,
    );
    expect(claimCard('acct', 'c1', 10 * STALE_MS, kv)).toBe(false);
    saveCardState(
      'acct',
      'o1',
      { phase: 'sent', at: 1, roomTicker: 'R', documentId: 'd', roomUrl: '', recipient: '' },
      kv,
    );
    expect(claimCard('acct', 'o1', 2, kv)).toBe(false);
  });
  test('after a failure it can be tried again; a step cut off by a closed app is stale, then retryable', () => {
    const kv = mem();
    saveCardState('acct', 'c2', { phase: 'failed', at: 1, answers: {}, error: 'no' }, kv);
    expect(claimCard('acct', 'c2', 2, kv)).toBe(true);
    releaseCard('c2');
    const s = { phase: 'sending' as const, at: 0 };
    saveCardState('acct', 'c2', s, kv);
    expect(isStale(s, STALE_MS - 1)).toBe(false);
    expect(claimCard('acct', 'c2', STALE_MS - 1, kv)).toBe(false);
    expect(isStale(s, STALE_MS)).toBe(true);
    expect(claimCard('acct', 'c2', STALE_MS, kv)).toBe(true);
  });
  test('states are per account and survive a reload; blocked storage just remembers nothing', () => {
    const kv = mem();
    saveCardState('a', 'c3', { phase: 'asking', at: 5, answers: { ticker: null } }, kv);
    expect(loadCardStates('a', kv).c3).toEqual({ phase: 'asking', at: 5, answers: { ticker: null } });
    expect(loadCardStates('b', kv)).toEqual({});
    const broken: KV = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => saveCardState('a', 'c3', { phase: 'sending', at: 1 }, broken)).not.toThrow();
    expect(loadCardStates('a', broken)).toEqual({});
  });
});

describe('persistence with the chat', () => {
  test('cards ride on the message, are restored with their ids, and are never sent back to b', () => {
    const cards = parseCards(MINTY, ids);
    const msgs: AgentMessage[] = [
      { role: 'user', text: 'mint minty fresh' },
      { role: 'assistant', text: MINTY.text, cards },
    ];
    const stored = JSON.parse(JSON.stringify(msgs)) as AgentMessage[];
    expect(restoreCards(stored[1]!.cards)).toEqual(cards);
    expect(restoreCards([{ ...cards[0], id: 'x' }])).toEqual([]);
    expect(restoreCards('junk')).toEqual([]);
    expect(JSON.stringify(transcript(msgs))).not.toContain('mint_token');
  });
});

describe('store edition', () => {
  const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');
  test('the cards are a lazy chunk behind the literal mint flag, the offer card behind the offers flag', () => {
    expect(src('./AgentConversation.tsx')).toContain(
      "const AskCardsView = FUNGIBLE_MINT_ENABLED ? lazy(() => import('./ActionCards')) : null;",
    );
    expect(src('./ActionCards.tsx')).toMatch(/\) : PRIVATE_OFFERS_ENABLED \? \(\s*<OfferCard/);
    // The store bundle check knows the card wording.
    expect(src('../../../scripts/store-bundle-check.mjs')).toContain("'Mint on auto',");
    expect(src('../../../scripts/store-bundle-check.mjs')).toContain("'Make one for me',");
  });
});
