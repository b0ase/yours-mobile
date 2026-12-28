import { describe, expect, test } from 'bun:test';
import type { IndexedOutput } from '@1sat/types';
import type { EnrichedOrdinal, TokenBalance } from '../../sweep/scanner';
import {
  buildPlan,
  classifyOrdinal,
  defaultSelection,
  selectedWork,
  sweepButtonLabel,
  tokenFeeNote,
  visibleResults,
  type OrdinalKind,
} from './plan';

const out = (outpoint: string, satoshis = 1000): IndexedOutput => ({ outpoint, satoshis }) as IndexedOutput;
const ord = (outpoint: string, origin?: string): EnrichedOrdinal =>
  ({ outpoint, satoshis: 1, origin }) as EnrichedOrdinal;
const tok = (tokenId: string, amount: bigint, unknown: string[] = []): TokenBalance => ({
  tokenId,
  symbol: tokenId.toUpperCase(),
  decimals: 0,
  totalAmount: amount,
  outputs: amount ? [out(`${tokenId}_0`, 1)] : [],
  amounts: amount ? new Map([[`${tokenId}_0`, amount]]) : new Map(),
  unknown: unknown.map((o) => out(o, 1)),
  isActive: true,
});
const label = { bsv: 'BSV', token: (t: TokenBalance) => t.symbol ?? t.tokenId };

describe('classifyOrdinal', () => {
  test('origin tracing to a BSV-20 / BSV-21 deploy is a token', () => {
    expect(classifyOrdinal([], { events: ['bsv21:abc_0'] })).toBe('token');
    expect(classifyOrdinal([], { data: { insc: { file: { type: 'application/bsv-20' } } } })).toBe('token');
    expect(classifyOrdinal(['type:application/bsv-20'], null)).toBe('token');
  });
  test('failed lookup is unknown, an image inscription is an NFT', () => {
    expect(classifyOrdinal(['type:image/png'], null)).toBe('unknown');
    expect(classifyOrdinal(['type:image/png'], { outpoint: 'x' })).toBe('nft');
    expect(classifyOrdinal([], { outpoint: 'x' })).toBe('unknown');
  });
});

describe('sweep plan', () => {
  const kinds = new Map<string, OrdinalKind>([
    ['n1', 'nft'],
    ['t1', 'token'],
    ['u1', 'unknown'],
  ]);
  const assets = {
    funding: [out('f1')],
    ordinals: [ord('n1'), ord('t1'), ord('u1')],
    bsv21Tokens: [tok('aaa', 5n), tok('zero', 0n)],
  };
  const plan = buildPlan(assets, kinds, label);

  test('origin-uncertain and token-like ordinals are possible tokens, never a class, never ticked', () => {
    expect(plan.possibleTokens.map((o) => o.outpoint)).toEqual(['t1', 'u1']);
    const nft = plan.classes.find((c) => c.key === 'nft');
    expect(nft && 'outputs' in nft ? nft.outputs.map((o) => o.outpoint) : []).toEqual(['n1']);
    const all = selectedWork(plan, new Set(plan.classes.map((c) => c.key)));
    expect(all.nfts.map((o) => o.outpoint)).toEqual(['n1']);
  });

  test('token classes with nothing in them are not offered', () => {
    expect(plan.classes.map((c) => c.key)).toEqual(['bsv', 'nft', 'token:aaa']);
  });

  test('never sweeps an unticked class', () => {
    const w = selectedWork(plan, new Set(['token:aaa']));
    expect(w.bsv).toBe(false);
    expect(w.nfts).toEqual([]);
    expect(w.tokens.map((t) => t.tokenId)).toEqual(['aaa']);
    expect(selectedWork(plan, new Set()).tokens).toEqual([]);
  });

  test('"Sweep all" only when everything is known-safe and ticked', () => {
    expect(sweepButtonLabel(plan, defaultSelection(plan))).toBe('Sweep selected to this account');
    const safe = buildPlan({ ...assets, ordinals: [ord('n1')] }, kinds, label);
    expect(sweepButtonLabel(safe, defaultSelection(safe))).toBe('Sweep all to this account');
    expect(sweepButtonLabel(safe, new Set(['bsv']))).toBe('Sweep selected to this account');
  });
});

describe('tokens with an unreadable amount', () => {
  const kinds = new Map<string, OrdinalKind>();
  test('listed as "amount unknown", never a class, never swept', () => {
    const p = buildPlan(
      { funding: [], ordinals: [], bsv21Tokens: [tok('nope', 0n, ['nope.0']), tok('part', 9n, ['part.1'])] },
      kinds,
      label,
    );
    expect(p.unknownAmountTokens.map((t) => [t.tokenId, t.outputs.map((o) => o.outpoint)])).toEqual([
      ['nope', ['nope.0']],
      ['part', ['part.1']],
    ]);
    expect(p.classes.map((c) => c.key)).toEqual(['token:part']);
    const w = selectedWork(p, defaultSelection(p));
    expect(w.tokens.flatMap((t) => t.outputs.map((o) => o.outpoint))).toEqual(['part_0']);
    expect(sweepButtonLabel(p, defaultSelection(p))).toBe('Sweep selected to this account');
  });
  test('a readable token is offered with its amount', () => {
    const p = buildPlan({ funding: [], ordinals: [], bsv21Tokens: [tok('scam', 100000000n)] }, kinds, label);
    expect(p.classes.map((c) => c.key)).toEqual(['token:scam']);
    expect(p.unknownAmountTokens).toEqual([]);
    expect(sweepButtonLabel(p, defaultSelection(p))).toBe('Sweep all to this account');
  });
});

describe('token fee note', () => {
  const kinds = new Map<string, OrdinalKind>();
  const p = buildPlan({ funding: [out('f1')], ordinals: [], bsv21Tokens: [tok('scam', 5n)] }, kinds, label);
  test('none unless a token is ticked', () => {
    expect(tokenFeeNote(p, new Set(['bsv']))).toBeUndefined();
    expect(tokenFeeNote(p, new Set())).toBeUndefined();
  });
  test('tokens alone: the fee comes from this account, said before the sweep', () => {
    expect(tokenFeeNote(p, new Set(['token:scam']))).toContain('paid from this account, not from the old address');
  });
  test('with BSV ticked too: the BSV arriving first covers it', () => {
    expect(tokenFeeNote(p, new Set(['bsv', 'token:scam']))).toContain('including the BSV this sweep brings in');
  });
  test("the most the token's own fee can be is said before the sweep", () => {
    for (const s of [['token:scam'], ['bsv', 'token:scam']])
      expect(tokenFeeNote(p, new Set(s))).toContain('never more than 10,000 sats');
  });
});

describe('result lines', () => {
  test('classes that had nothing are dropped, real failures stay', () => {
    const shown = visibleResults([
      { label: 'BSV', txid: 'abc' },
      { label: 'X', error: 'no-token-amount' },
      { label: 'Y', error: 'overlay-validation-failed', amount: 0n },
      { label: 'Z', error: 'overlay-validation-failed', amount: 5n },
    ]);
    expect(shown.map((r) => r.label)).toEqual(['BSV', 'Z']);
  });
});
