import { describe, expect, test } from 'bun:test';
import type { Transaction } from '@bsv/sdk';
import { mineName, MintSettlingError, ourMintIsLive, type MineChar } from './opnsRegister';
import { OpnsTree } from './opnsTree';
import { waitOnNetwork } from './opnsTxStatus';
import type { Fetch } from './names';

/**
 * RB, 13 Dec 2026: claiming "mebaby" charged the tier price, but no name was made. The local tree cache said the
 * name was ours (an earlier try had broadcast a mint the network never kept), so mineName returned at once and the
 * store paid. These tests pin the fix: the cache's word is checked against the network before anything counts.
 */

const MINT = 'd'.repeat(64);
const NODE = `${'a'.repeat(64)}.1`;
const TEN_MIN = 10 * 60_000;

const memKv = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

/** A tree that holds our earlier mint of "ab" (from node "a"), broadcast `ageMs` ago. */
const treeWithMint = (ageMs: number) => {
  const tree = new OpnsTree(memKv(), 'k', () => Date.now() - ageMs);
  tree.record(NODE, 'a', { txid: MINT, newDomain: 'ab', childOutpoint: `${MINT}.1` });
  return tree;
};

/** WhatsOnChain answers `woc` for our txid; the OpNS indexer says "ab" is free and node "a" is the tip. */
const net =
  (woc: number | (() => number), calls: string[] = []): Fetch =>
  async (url) => {
    calls.push(url);
    if (url.endsWith(`/tx/hash/${MINT}`)) {
      const status = typeof woc === 'function' ? woc() : woc;
      return new Response(status === 200 ? JSON.stringify({ confirmations: 0 }) : 'Not found', { status });
    }
    if (url.endsWith('/mine/ab')) return new Response(JSON.stringify({ outpoint: NODE, domain: 'a' }), { status: 200 });
    return new Response('{}', { status: 404 });
  };

const instantMiner: MineChar = async () => ({ nonce: new Array(32).fill(0), hash: new Array(32).fill(0) });
const fakeNode = (outpoint: string, domain: string) => ({
  outpoint,
  beef: [],
  tx: {} as Transaction,
  vout: 1,
  state: { claimed: [0], domain, pow: new Array(32).fill(1) },
});

const run = (tree: OpnsTree, f: Fetch, minted: string[]) =>
  mineName(
    {
      ctx: {} as never,
      fetch: f,
      tree,
      mineChar: instantMiner,
      load: async (_c, op) => fakeNode(op, op === NODE ? 'a' : 'ab'),
      mint: async (_c, n, ch) => {
        const d = n.state.domain + String.fromCharCode(ch);
        minted.push(d);
        const txid = 'e'.repeat(64);
        return { txid, newDomain: d, childOutpoint: `${txid}.1` };
      },
    },
    'ab',
    new AbortController().signal,
    () => undefined,
  );

describe('claim safety: the cache says ours, the network decides', () => {
  test('cache says ours, network never saw the mint (older than the grace period): forgotten and mined afresh', async () => {
    const tree = treeWithMint(TEN_MIN);
    expect(tree.isOurs('ab')).toBe(true);
    const minted: string[] = [];
    const steps = await run(tree, net(404), minted);
    expect(minted).toEqual(['ab']);
    expect(steps.map((s) => s.txid)).toEqual(['e'.repeat(64)]);
    expect(tree.mintFor('ab')?.txid).toBe('e'.repeat(64));
  });

  test('cache says ours, network has it (mempool): nothing mined, remembered as seen', async () => {
    const tree = treeWithMint(TEN_MIN);
    const minted: string[] = [];
    expect(await run(tree, net(200), minted)).toEqual([]);
    expect(minted).toEqual([]);
    expect(tree.mintFor('ab')?.seen).toBeGreaterThan(0);
  });

  test('a seen mint is not looked up again', async () => {
    const tree = treeWithMint(TEN_MIN);
    tree.markSeen(MINT);
    const calls: string[] = [];
    expect(await ourMintIsLive(tree, net(404, calls), 'ab')).toBe(true);
    expect(calls).toEqual([]);
  });

  test('a young mint the network has not shown yet: MintSettlingError, nothing mined', async () => {
    const tree = treeWithMint(10_000);
    const minted: string[] = [];
    await expect(run(tree, net(404), minted)).rejects.toBeInstanceOf(MintSettlingError);
    expect(minted).toEqual([]);
    expect(tree.isOurs('ab')).toBe(true);
  });

  test('WhatsOnChain rate-limited (429): MintSettlingError, never treated as made', async () => {
    const tree = treeWithMint(TEN_MIN);
    await expect(run(tree, net(429), [])).rejects.toBeInstanceOf(MintSettlingError);
    expect(tree.isOurs('ab')).toBe(true);
  });

  test('a name the cache calls ours with no mint record behind it is dropped and mined afresh', async () => {
    const kv = memKv();
    kv.setItem('k', JSON.stringify({ v: 1, nodes: {}, spent: {}, names: { ab: Date.now() }, mints: {} }));
    const tree = new OpnsTree(kv, 'k');
    expect(tree.isOurs('ab')).toBe(true);
    const minted: string[] = [];
    await run(tree, net(404), minted);
    expect(minted).toEqual(['ab']);
  });

  test('a payment is remembered against the mint, so a retry never pays twice', () => {
    const tree = treeWithMint(0);
    expect(tree.mintFor('ab')?.paid).toBeUndefined();
    tree.markPaid('ab', 'f'.repeat(64));
    expect(tree.mintFor('ab')?.paid).toBe('f'.repeat(64));
  });
});

describe('waitOnNetwork', () => {
  const noSleep = async () => undefined;

  test('a just-broadcast tx that shows up on the third look', async () => {
    let n = 0;
    const f = net(() => (++n < 3 ? 404 : 200));
    expect(await waitOnNetwork(f, MINT, { sleep: noSleep })).toBe('mempool');
    expect(n).toBe(3);
  });

  test('never shows up: not seen after every try', async () => {
    const calls: string[] = [];
    expect(await waitOnNetwork(net(404, calls), MINT, { tries: 4, sleep: noSleep })).toBe('missing');
    expect(calls.length).toBe(4);
  });
});
