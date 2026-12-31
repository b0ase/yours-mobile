import { describe, expect, spyOn, test } from 'bun:test';
import type { WalletInterface } from '@bsv/sdk';
import { sdk as toolboxSdk } from '@bsv/wallet-toolbox-client';
import { readReveals, REVEAL_LABEL, revealTag } from './privateMint';

const id = (n: number) => `${n.toString(16).padStart(64, '0')}:0`;
type Rec = { status?: string; of: string };
const FAILED = toolboxSdk.specOpFailedActions;
/**
 * The wallet's list as its storage answers: oldest first, `limit` at a time. What is marked failed is left out, and
 * comes back only when asked for by the failed label. `breaks`: which list can't be read, and from which page.
 */
const wallet = (recs: Rec[], breaks: { list?: 'ordinary' | 'failed'; page?: number } = {}) => {
  const asked: string[][] = [];
  const pages = { ordinary: 0, failed: 0 };
  return {
    asked,
    listActions: async (a: Parameters<WalletInterface['listActions']>[0]) => {
      asked.push(a.labels);
      const list = a.labels.includes(FAILED) ? 'failed' : 'ordinary';
      if (breaks.list === list && pages[list]++ >= (breaks.page ?? 0)) throw new Error('storage said no');
      const rows = recs.filter((r) => (r.status === 'failed') === (list === 'failed'));
      const from = a.offset ?? 0;
      return {
        totalActions: rows.length,
        actions: rows
          .slice(from, from + (a.limit ?? 10))
          .map((r) => ({ txid: 'x', status: r.status ?? 'completed', outputs: [{ tags: [revealTag(r.of)] }] })),
      };
    },
  } as unknown as Pick<WalletInterface, 'listActions'> & { asked: string[][] };
};
const many = (n: number): Rec[] => Array.from({ length: n }, (_, i) => ({ of: id(i) }));

describe('which private items have been made public', () => {
  test('every record is read, however many there are', async () => {
    const at = await readReveals(wallet(many(1203)));
    expect([at(id(0)), at(id(499)), at(id(500)), at(id(1202)), at(id(1203))]).toEqual([true, true, true, true, false]);
    expect((await readReveals(wallet(many(500))))(id(499))).toBe(true);
    expect((await readReveals(wallet([])))(id(0))).toBe(false);
  });
  test('a lookup that fails says nothing is known, not that they are private', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    expect((await readReveals(wallet(many(3), { list: 'ordinary' })))(id(1))).toBeNull();
    // Part of it was read: what was found is public, the rest is not known.
    const at = await readReveals(wallet(many(900), { list: 'ordinary', page: 1 }));
    expect([at(id(10)), at(id(700))]).toEqual([true, null]);
    warn.mockRestore();
  });
  test('one marked failed may still have got out: found in the failed list, and not known', async () => {
    const recs = [...many(3), ...Array.from({ length: 700 }, (_, i) => ({ of: id(1000 + i), status: 'failed' }))];
    const w = wallet(recs);
    const at = await readReveals(w);
    expect([at(id(2)), at(id(1000)), at(id(1699)), at(id(5))]).toEqual([true, null, null, false]);
    // Read only: nothing but these two labels, never the one that rewrites a failed status.
    expect(w.asked).toEqual([[REVEAL_LABEL], [REVEAL_LABEL, FAILED], [REVEAL_LABEL, FAILED]]);
  });
  test('the failed list can’t be read, or only in part: the rest is not known', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const failed = Array.from({ length: 700 }, (_, i) => ({ of: id(1000 + i), status: 'failed' }));
    for (const page of [0, 1]) {
      const at = await readReveals(wallet([...many(3), ...failed], { list: 'failed', page }));
      expect([at(id(2)), at(id(5)), at(id(1699))]).toEqual([true, null, null]);
    }
    warn.mockRestore();
  });
  test('still going out counts as public; failed is not known; never sent changes nothing', async () => {
    const at = await readReveals(
      wallet([
        { of: id(1), status: 'sending' },
        { of: id(2), status: 'failed' },
        { of: id(3), status: 'nosend' },
        { of: id(4), status: 'failed' },
        { of: id(4) },
      ]),
    );
    expect([1, 2, 3, 4].map((n) => at(id(n)))).toEqual([true, null, false, true]);
  });
});
